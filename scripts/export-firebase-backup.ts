import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  terminate
} from 'firebase/firestore';
import { db } from '../src/firebase.ts';

const PAGE_SIZE = 25;
const COLLECTIONS = [
  'members',
  'submissions',
  'meetingPointAwards',
  'oldTranscriptEntries',
  'events',
  'officers',
  'deletedMembers',
  'auditLogs'
] as const;

type BackupCollection = (typeof COLLECTIONS)[number];
type DocRecord = { id: string; [key: string]: unknown };

async function exportCollection(name: BackupCollection): Promise<DocRecord[]> {
  const rows: DocRecord[] = [];
  let cursor: string | null = null;
  while (true) {
    let q = query(collection(db, name), orderBy(documentId()), limit(PAGE_SIZE));
    if (cursor) q = query(q, startAfter(cursor));
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      rows.push({ ...(d.data() as Record<string, unknown>), id: d.id });
    }
    cursor = snap.docs.at(-1)?.id ?? null;
    if (snap.size < PAGE_SIZE) break;
  }
  return rows;
}

async function main(): Promise<void> {
  const projectId = db.app.options.projectId;
  if (process.env.CONFIRM_BACKUP !== projectId) {
    throw new Error(
      `Read-only safety check: run with CONFIRM_BACKUP=${projectId} npx tsx scripts/export-firebase-backup.ts`
    );
  }

  console.log(`Starting read-only backup from Firebase project: ${projectId}`);
  const configSnap = await getDoc(doc(db, 'config', 'main'));
  const config = configSnap.exists() ? configSnap.data() : null;

  const data: Record<string, DocRecord[]> = {};
  for (const name of COLLECTIONS) {
    const rows = await exportCollection(name);
    data[name] = rows;
    console.log(`  ${name}: ${rows.length} records`);
  }

  // Also grab detached proof images stored in submissionProofs/{submissionId}
  // using direct single-doc reads (never listing submissionProofs).
  const submissionProofs: Record<string, { submissionId: string; proofUrl: string; updatedAt?: string }> = {};
  for (const sub of data.submissions) {
    const inlineProof = typeof sub.proofUrl === 'string' ? sub.proofUrl.trim() : '';
    if (inlineProof) continue;
    if (sub.hasProof !== true) continue;
    try {
      const proofSnap = await getDoc(doc(db, 'submissionProofs', sub.id));
      if (proofSnap.exists()) {
        const proofData = proofSnap.data() as { proofUrl?: string; updatedAt?: string };
        if (typeof proofData.proofUrl === 'string' && proofData.proofUrl.trim()) {
          submissionProofs[sub.id] = {
            submissionId: sub.id,
            proofUrl: proofData.proofUrl.trim(),
            updatedAt: proofData.updatedAt
          };
        }
      }
    } catch (error) {
      console.warn(`  Warning: could not fetch detached proof for ${sub.id}:`, error);
    }
  }

  const totalMemberPoints = data.members.reduce((sum, m) => sum + (Number(m.totalPoints) || 0), 0);
  const totalSubmissionHours = data.submissions.reduce((sum, s) => sum + (Number(s.hours) || 0), 0);
  const inlinePhotoCount = data.submissions.filter(
    s => typeof s.proofUrl === 'string' && s.proofUrl.trim().startsWith('data:')
  ).length;

  const backup = {
    exportedAt: new Date().toISOString(),
    sourceProjectId: projectId,
    checksums: {
      counts: Object.fromEntries(COLLECTIONS.map(c => [c, data[c].length])),
      detachedProofCount: Object.keys(submissionProofs).length,
      inlinePhotoCount,
      totalMemberPoints: Math.round(totalMemberPoints * 100) / 100,
      totalSubmissionHours: Math.round(totalSubmissionHours * 100) / 100
    },
    config,
    collections: data,
    submissionProofs
  };

  mkdirSync('backups', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = join('backups', `firebase-backup-${stamp}.json`);
  writeFileSync(outPath, JSON.stringify(backup, null, 2), 'utf8');

  console.log('\nBackup complete (Firebase was NOT modified):');
  console.log(`  File: ${outPath}`);
  console.log(`  Members: ${backup.checksums.counts.members}`);
  console.log(`  Submissions: ${backup.checksums.counts.submissions}`);
  console.log(`  Total member points sum: ${backup.checksums.totalMemberPoints}`);
  console.log(`  Total submission hours sum: ${backup.checksums.totalSubmissionHours}`);
  console.log(`  Inline photos to move to Storage: ${inlinePhotoCount}`);
  console.log(`  Detached proofs captured: ${backup.checksums.detachedProofCount}`);
  await terminate(db);
}

main().catch(async error => {
  console.error('Backup failed:', error);
  await terminate(db).catch(() => undefined);
  process.exitCode = 1;
});
