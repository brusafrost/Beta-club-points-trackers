import {
  collection,
  deleteDoc,
  doc,
  documentId,
  limit,
  orderBy,
  query,
  setDoc,
  startAfter,
  updateDoc
} from 'firebase/firestore';
import { db } from '../firebase';
import { getSupabaseClient, PROOF_BUCKET, USE_SUPABASE } from '../supabase';
import type { Submission } from '../types';
import { ProofImageStore } from './imageStore';
import {
  getSessionReadBudget,
  trackedGetDoc,
  trackedGetDocs
} from './firestoreReadBudget';

export const SUBMISSION_PROOFS_COLLECTION = 'submissionProofs';
export const MAX_PROOF_DATA_LENGTH = 250_000;

export function hasSubmissionProof(
  submission: Pick<Submission, 'proofUrl' | 'proofPath' | 'hasProof'> | null | undefined
): boolean {
  if (!submission) return false;
  return Boolean(
    submission.hasProof
    || (submission.proofPath && submission.proofPath.trim().length > 0)
    || (submission.proofUrl && submission.proofUrl.trim().length > 0)
  );
}

export async function saveSubmissionProof(submissionId: string, proofUrl: string): Promise<void> {
  const trimmed = proofUrl.trim();
  if (!submissionId || !trimmed) return;
  if (trimmed.length > MAX_PROOF_DATA_LENGTH) {
    throw new Error('The compressed verification image is still too large. Please choose a smaller photo.');
  }
  if (USE_SUPABASE) {
    await ProofImageStore.saveProofImage(submissionId, trimmed);
    return;
  }
  await setDoc(doc(db, SUBMISSION_PROOFS_COLLECTION, submissionId), {
    submissionId,
    proofUrl: trimmed,
    updatedAt: new Date().toISOString()
  });
  await ProofImageStore.saveProofImage(submissionId, trimmed);
}

export async function deleteSubmissionProof(submissionId: string): Promise<void> {
  if (!submissionId) return;
  if (!USE_SUPABASE) {
    try {
      await deleteDoc(doc(db, SUBMISSION_PROOFS_COLLECTION, submissionId));
    } catch (error) {
      console.warn('Could not delete detached submission proof:', error);
    }
  }
  await ProofImageStore.deleteProofImage(submissionId);
}

export async function loadSubmissionProof(submission: Submission): Promise<string> {
  if (!submission?.id) return '';

  // 1. Always check IndexedDB cache first (keyed by id + proofPath + updatedAt when present).
  const cached = await ProofImageStore.getProofImageForSubmission(submission);
  if (cached) return cached;

  // 2. Fallback to legacy inline proofUrl or external https URL already present on the record.
  const inlineProof = submission.proofUrl?.trim() || '';
  if (inlineProof) {
    await ProofImageStore.saveProofImageForSubmission(submission, inlineProof);
    return inlineProof;
  }

  // 3. Supabase mode: sign private Storage object URL on demand (no inline DB blobs).
  if (USE_SUPABASE) {
    const path = submission.proofPath?.trim() || '';
    if (!path) return '';
    if (/^https?:\/\//i.test(path)) {
      await ProofImageStore.saveProofImageForSubmission(submission, path);
      return path;
    }
    const client = getSupabaseClient();
    const { data, error } = await client.storage.from(PROOF_BUCKET).createSignedUrl(path, 300);
    if (error || !data?.signedUrl) {
      throw new Error(
        error?.message || 'Private proof image could not be signed. Check storage policies or signing Edge Function.'
      );
    }
    await ProofImageStore.saveProofImageForSubmission(submission, data.signedUrl);
    return data.signedUrl;
  }

  // 3. On-demand single-doc fetch from submissionProofs/{id}.
  if (!submission.hasProof) return '';

  const snapshot = await trackedGetDoc(doc(db, SUBMISSION_PROOFS_COLLECTION, submission.id), {
    file: 'submissionProofs.ts',
    functionName: 'loadSubmissionProof',
    collection: SUBMISSION_PROOFS_COLLECTION,
    maximum: 1
  });
  if (snapshot.exists()) {
    const data = snapshot.data() as { proofUrl?: string } | undefined;
    const fetchedProof = typeof data?.proofUrl === 'string' ? data.proofUrl.trim() : '';
    if (fetchedProof) {
      await ProofImageStore.saveProofImage(submission.id, fetchedProof);
      return fetchedProof;
    }
  }

  // 4. Safety fallback for legacy inline proofUrl stripped from browser cache
  // before the officer runs the optional legacy proof migration.
  const legacySnapshot = await trackedGetDoc(doc(db, 'submissions', submission.id), {
    file: 'submissionProofs.ts',
    functionName: 'loadSubmissionProof:legacyFallback',
    collection: 'submissions',
    maximum: 1
  });
  if (!legacySnapshot.exists()) return '';
  const legacyData = legacySnapshot.data() as { proofUrl?: string } | undefined;
  const legacyProof = typeof legacyData?.proofUrl === 'string' ? legacyData.proofUrl.trim() : '';
  if (legacyProof) {
    await ProofImageStore.saveProofImage(submission.id, legacyProof);
  }
  return legacyProof;
}

export interface LegacyProofMigrationResult {
  scanned: number;
  migrated: number;
  skipped: number;
  hasMore: boolean;
  nextCursor: string | null;
  error?: string;
}

/**
 * Explicit, bounded, officer-triggered helper that moves inline base64 proofUrl
 * strings out of submissions/{id} into submissionProofs/{id} so future list
 * queries read ~0.5 KB per submission instead of 100-180 KB.
 */
export async function migrateLegacyInlineProofsBatch(
  cursor: string | null = null,
  batchSize = 10
): Promise<LegacyProofMigrationResult> {
  const safeLimit = Math.min(Math.max(1, Math.floor(batchSize)), 15, getSessionReadBudget().remaining);
  if (safeLimit < 1) {
    return {
      scanned: 0,
      migrated: 0,
      skipped: 0,
      hasMore: true,
      nextCursor: cursor,
      error: 'The per-tab read safeguard is exhausted. Click Reset Read Safeguard below and retry.'
    };
  }

  try {
    // Use one consistent documentId() ordering across all batches so no
    // submission is ever skipped between cursor pages.
    let q = query(
      collection(db, 'submissions'),
      orderBy(documentId()),
      limit(safeLimit)
    );
    if (cursor) {
      q = query(q, startAfter(cursor));
    }

    const snapshot = await trackedGetDocs(q, {
      file: 'submissionProofs.ts',
      functionName: 'migrateLegacyInlineProofsBatch',
      collection: 'submissions',
      maximum: safeLimit
    });

    let migrated = 0;
    let skipped = 0;
    for (const docSnap of snapshot.docs) {
      const data = docSnap.data() as Partial<Submission>;
      const inlineProof = typeof data.proofUrl === 'string' ? data.proofUrl.trim() : '';
      if (!inlineProof) continue;

      if (inlineProof.length > MAX_PROOF_DATA_LENGTH) {
        skipped += 1;
        continue;
      }

      try {
        await saveSubmissionProof(docSnap.id, inlineProof);
        await updateDoc(doc(db, 'submissions', docSnap.id), {
          hasProof: true,
          proofUrl: ''
        });
        migrated += 1;
      } catch (docError) {
        console.warn(`Skipped legacy proof migration for ${docSnap.id}:`, docError);
        skipped += 1;
      }
    }

    const lastDoc = snapshot.docs.at(-1);
    return {
      scanned: snapshot.size,
      migrated,
      skipped,
      hasMore: snapshot.size === safeLimit,
      nextCursor: lastDoc?.id || cursor
    };
  } catch (error) {
    return {
      scanned: 0,
      migrated: 0,
      skipped: 0,
      hasMore: false,
      nextCursor: cursor,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
