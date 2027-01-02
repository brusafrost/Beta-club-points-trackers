import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const SUBMISSIONS_PAGE_SIZE = 5;
const COLLECTIONS = [
  'members',
  'submissions',
  'meetingPointAwards',
  'oldTranscriptEntries',
  'events',
  'officers',
  'deletedMembers',
  'auditLogs',
  'appMigrations',
  'publicDirectory'
] as const;

type BackupCollection = (typeof COLLECTIONS)[number];
type DocRecord = { id: string; _docId: string; [key: string]: unknown };

interface BackupState {
  startedAt: string;
  exportedAt: string;
  sourceProjectId: string;
  completedCollections: string[];
  cursors: Record<string, string | null>;
  config: Record<string, unknown> | null;
  configLoaded: boolean;
  collections: Record<string, DocRecord[]>;
  submissionProofs: Record<string, { submissionId: string; proofUrl: string; updatedAt?: string }>;
  checkedProofIds: string[];
  failedProofIds?: string[];
  partial: boolean;
  stoppedReason?: string;
}

const CHECKPOINT_PATH = join('backups', 'firebase-backup-checkpoint.json');

function isQuotaError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const msg = error instanceof Error ? error.message : String(error);
  return code === 'resource-exhausted' || /resource[_-]?exhausted|quota exceeded|429/i.test(msg);
}

function isDailyQuotaError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /free daily|daily read|per day/i.test(msg);
}

function saveCheckpoint(state: BackupState, filePath = CHECKPOINT_PATH): void {
  mkdirSync('backups', { recursive: true });
  state.exportedAt = new Date().toISOString();
  writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
}

function pause(ms = 80): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function buildChecksums(state: BackupState) {
  const members = state.collections.members || [];
  const submissions = state.collections.submissions || [];
  const totalMemberPoints = members.reduce((sum, m) => sum + (Number(m.totalPoints) || 0), 0);
  const totalSubmissionHours = submissions.reduce((sum, s) => sum + (Number(s.hours) || 0), 0);
  const inlinePhotoCount = submissions.filter(
    s => typeof s.proofUrl === 'string' && s.proofUrl.trim().startsWith('data:')
  ).length;
  return {
    counts: Object.fromEntries(COLLECTIONS.map(c => [c, (state.collections[c] || []).length])),
    hasConfig: Boolean(state.config),
    detachedProofCount: Object.keys(state.submissionProofs).length,
    inlinePhotoCount,
    totalMemberPoints: Math.round(totalMemberPoints * 100) / 100,
    totalSubmissionHours: Math.round(totalSubmissionHours * 100) / 100
  };
}

function mergeRows(existing: DocRecord[], incoming: DocRecord[]): DocRecord[] {
  const map = new Map<string, DocRecord>();
  for (const row of existing) map.set(row._docId || row.id, row);
  for (const row of incoming) map.set(row._docId || row.id, row);
  return [...map.values()];
}

async function exportCollectionIncrementally(name: BackupCollection, state: BackupState): Promise<boolean> {
  if (state.completedCollections.includes(name)) {
    console.log(`  ${name}: already exported (${(state.collections[name] || []).length} records), skipping`);
    return true;
  }

  let cursor = state.cursors[name] ?? null;
  let rows: DocRecord[] = state.collections[name] || [];

  const pageSize = name === 'submissions' ? SUBMISSIONS_PAGE_SIZE : PAGE_SIZE;
  const pageDelayMs = name === 'submissions' ? 1500 : 120;
  let consecutiveRetries = 0;

  while (true) {
    let q = query(collection(db, name), orderBy(documentId()), limit(pageSize));
    if (cursor) q = query(q, startAfter(cursor));

    let snap;
    try {
      snap = await getDocs(q);
      consecutiveRetries = 0;
    } catch (error) {
      if (isQuotaError(error)) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        if (!isDailyQuotaError(error) && consecutiveRetries < 4) {
          const waitSec = 15 * Math.pow(2, consecutiveRetries); // 15s, 30s, 60s, 120s
          consecutiveRetries += 1;
          console.warn(
            `\n  Temporary burst limit during ${name} at ${rows.length} records (${rawMsg}). Waiting ${waitSec}s and retrying (${consecutiveRetries}/4)...`
          );
          await pause(waitSec * 1000);
          continue;
        }
        state.partial = true;
        state.stoppedReason = `Quota exhausted during ${name} after ${rows.length} records: ${rawMsg}`;
        state.collections[name] = rows;
        state.cursors[name] = cursor;
        saveCheckpoint(state);
        console.warn(`\n  PAUSED safely: ${state.stoppedReason} Checkpoint saved to ${CHECKPOINT_PATH}.`);
        return false;
      }
      throw error;
    }

    const batchRows: DocRecord[] = snap.docs.map(d => {
      const raw = d.data() as Record<string, unknown>;
      // Preserve raw `id` (critical for deletedMembers where doc ID is `${member.id}-${deletedAt}`).
      const originalId = typeof raw.id === 'string' && raw.id.trim() ? raw.id : d.id;
      return { ...raw, id: originalId, _docId: d.id };
    });

    rows = mergeRows(rows, batchRows);
    cursor = snap.docs.at(-1)?.id ?? cursor;
    state.collections[name] = rows;
    state.cursors[name] = cursor;
    saveCheckpoint(state);

    if (name === 'submissions') {
      console.log(`  submissions progress: ${rows.length} saved...`);
    }

    if (snap.size < pageSize) {
      state.completedCollections.push(name);
      saveCheckpoint(state);
      console.log(`  ${name}: ${rows.length} records (complete)`);
      return true;
    }
    await pause(pageDelayMs);
  }
}

async function main(): Promise<void> {
  const projectId = db.app.options.projectId || '';
  if (projectId !== 'compact-plexus-clcf1') {
    throw new Error(
      `Refusing export: expected source project compact-plexus-clcf1, got ${projectId || '(empty)'}. Never touch beta-48456.`
    );
  }
  if (process.env.CONFIRM_BACKUP !== projectId) {
    throw new Error(
      `Read-only safety check: run with CONFIRM_BACKUP=${projectId} npx tsx scripts/export-firebase-backup.ts`
    );
  }

  const forceFresh = process.env.FRESH_BACKUP === '1';
  const shouldResume = !forceFresh && existsSync(CHECKPOINT_PATH);
  let state: BackupState;
  if (shouldResume) {
    state = JSON.parse(readFileSync(CHECKPOINT_PATH, 'utf8')) as BackupState;
    if (state.sourceProjectId !== projectId) {
      throw new Error(`Checkpoint project (${state.sourceProjectId}) does not match current project (${projectId}).`);
    }
    state.partial = false;
    state.stoppedReason = undefined;
    console.log(`Resuming read-only backup from ${CHECKPOINT_PATH} for project: ${projectId}`);
  } else {
    state = {
      startedAt: new Date().toISOString(),
      exportedAt: new Date().toISOString(),
      sourceProjectId: projectId,
      completedCollections: [],
      cursors: {},
      config: null,
      configLoaded: false,
      collections: Object.fromEntries(COLLECTIONS.map(c => [c, []])),
      submissionProofs: {},
      checkedProofIds: [],
      failedProofIds: [],
      partial: false
    };
    console.log(`Starting read-only backup from Firebase project: ${projectId}`);
  }

  if (!state.configLoaded) {
    try {
      const configSnap = await getDoc(doc(db, 'config', 'main'));
      state.config = configSnap.exists() ? (configSnap.data() as Record<string, unknown>) : null;
      state.configLoaded = true;
      saveCheckpoint(state);
    } catch (error) {
      if (isQuotaError(error)) {
        state.partial = true;
        state.stoppedReason = 'Quota exhausted while reading config/main.';
        if (state.completedCollections.length > 0) {
          saveCheckpoint(state);
        }
        throw new Error(`${state.stoppedReason} Existing progress was not overwritten. Wait for quota reset and retry.`);
      }
      throw error;
    }
  }

  // Export lightweight collections first so submissions (which may contain legacy
  // inline base64 photos) never risk aborting before everything else is saved.
  const orderedCollections: BackupCollection[] = [
    'events',
    'officers',
    'members',
    'meetingPointAwards',
    'oldTranscriptEntries',
    'deletedMembers',
    'auditLogs',
    'appMigrations',
    'publicDirectory',
    'submissions'
  ];

  for (const name of orderedCollections) {
    const ok = await exportCollectionIncrementally(name, state);
    if (!ok) {
      await terminate(db);
      process.exitCode = 2;
      return;
    }
  }

  // Fetch detached proof images stored in submissionProofs/{submissionId}
  // using direct single-doc reads (never listing submissionProofs).
  const checkedSet = new Set(state.checkedProofIds || []);
  let proofCounter = 0;
  for (const sub of state.collections.submissions || []) {
    const subId = String(sub._docId || sub.id);
    if (checkedSet.has(subId)) continue;
    const inlineProof = typeof sub.proofUrl === 'string' ? sub.proofUrl.trim() : '';
    if (inlineProof || sub.hasProof !== true) {
      checkedSet.add(subId);
      continue;
    }
    try {
      const proofSnap = await getDoc(doc(db, 'submissionProofs', subId));
      if (proofSnap.exists()) {
        const proofData = proofSnap.data() as { proofUrl?: string; updatedAt?: string };
        if (typeof proofData.proofUrl === 'string' && proofData.proofUrl.trim()) {
          state.submissionProofs[subId] = {
            submissionId: subId,
            proofUrl: proofData.proofUrl.trim(),
            updatedAt: proofData.updatedAt
          };
        }
      }
      checkedSet.add(subId);
      proofCounter += 1;
      if (proofCounter % 10 === 0) {
        state.checkedProofIds = [...checkedSet];
        saveCheckpoint(state);
      }
    } catch (error) {
      if (isQuotaError(error)) {
        state.checkedProofIds = [...checkedSet];
        state.partial = true;
        state.stoppedReason = `Quota exhausted during detached proof fetch after ${proofCounter} proofs.`;
        saveCheckpoint(state);
        console.warn(`\n  PAUSED safely: ${state.stoppedReason} Resume tomorrow with RESUME_BACKUP=1.`);
        await terminate(db);
        process.exitCode = 2;
        return;
      }
      console.warn(`  Warning: could not fetch detached proof for ${subId}:`, error);
      state.failedProofIds = [...new Set([...(state.failedProofIds || []), subId])];
      saveCheckpoint(state);
    }
  }
  state.checkedProofIds = [...checkedSet];

  const backup = {
    exportedAt: new Date().toISOString(),
    sourceProjectId: projectId,
    checksums: buildChecksums(state),
    config: state.config,
    collections: state.collections,
    submissionProofs: state.submissionProofs,
    failedProofIds: state.failedProofIds || []
  };

  mkdirSync('backups', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = join('backups', `firebase-backup-${stamp}.json`);
  writeFileSync(outPath, JSON.stringify(backup, null, 2), 'utf8');
  saveCheckpoint(state);

  console.log('\nBackup complete (Firebase was NOT modified):');
  console.log(`  File: ${outPath}`);
  console.log(`  Config loaded: ${backup.checksums.hasConfig}`);
  console.log(`  Members: ${backup.checksums.counts.members}`);
  console.log(`  Submissions: ${backup.checksums.counts.submissions}`);
  console.log(`  Meeting awards: ${backup.checksums.counts.meetingPointAwards}`);
  console.log(`  Old transcripts: ${backup.checksums.counts.oldTranscriptEntries}`);
  console.log(`  Events: ${backup.checksums.counts.events}`);
  console.log(`  Officers: ${backup.checksums.counts.officers}`);
  console.log(`  Deleted members: ${backup.checksums.counts.deletedMembers}`);
  console.log(`  Audit logs: ${backup.checksums.counts.auditLogs}`);
  console.log(`  Total member points sum: ${backup.checksums.totalMemberPoints}`);
  console.log(`  Total submission hours sum: ${backup.checksums.totalSubmissionHours}`);
  console.log(`  Inline photos to move to Storage: ${backup.checksums.inlinePhotoCount}`);
  console.log(`  Detached proofs captured: ${backup.checksums.detachedProofCount}`);
  await terminate(db);
}

main().catch(async error => {
  console.error('Backup failed:', error);
  await terminate(db).catch(() => undefined);
  process.exitCode = 1;
});
