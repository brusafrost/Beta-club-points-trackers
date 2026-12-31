import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface BackupPayload {
  exportedAt: string;
  sourceProjectId: string;
  partial?: boolean;
  checksums: {
    counts: Record<string, number>;
    hasConfig?: boolean;
    totalMemberPoints: number;
    totalSubmissionHours: number;
  };
  config: Record<string, unknown> | null;
}

interface SubmissionProofRow {
  id: string;
  proof_path: string;
  has_proof: boolean;
  member_match_status: string;
  student_id: string | null;
  student_email: string;
  student_name: string;
}

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BACKUP_FILE = process.argv[2] || '';
const DB_SCHEMA = process.env.SUPABASE_DB_SCHEMA || 'beta_firebase_import';

if (!/^[a-z][a-z0-9_]*$/.test(DB_SCHEMA)) {
  console.error('Invalid SUPABASE_DB_SCHEMA.');
  process.exit(1);
}

if (!SUPABASE_URL || !SERVICE_KEY || !BACKUP_FILE) {
  console.error(
    'Usage:\n  SUPABASE_URL=https://xxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=your_secret_key npm run verify:supabase -- backups/firebase-backup-XXXX.json'
  );
  process.exit(1);
}

const authHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`
};
const schemaHeaders = {
  'Content-Profile': DB_SCHEMA,
  'Accept-Profile': DB_SCHEMA
};

async function countRows(table: string): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=*`, {
    method: 'HEAD',
    headers: { ...authHeaders, ...schemaHeaders, Prefer: 'count=exact' }
  });
  if (!res.ok) throw new Error(`Count check failed for ${DB_SCHEMA}.${table} (${res.status})`);
  const range = res.headers.get('content-range') || '*/0';
  return Number(range.split('/')[1] || 0);
}

async function sumNumericColumn(table: string, column: string): Promise<number> {
  const pageSize = 1000;
  let offset = 0;
  let total = 0;
  while (true) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/${table}?select=${encodeURIComponent(column)}&offset=${offset}&limit=${pageSize}`,
      { headers: { ...authHeaders, ...schemaHeaders } }
    );
    if (!res.ok) throw new Error(`Sum check failed for ${DB_SCHEMA}.${table}.${column} (${res.status})`);
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    for (const row of rows) total += Number(row[column]) || 0;
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return Math.round(total * 100) / 100;
}

async function listAllStorageObjects(bucket: string): Promise<Set<string>> {
  const objects = new Set<string>();
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${bucket}`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: '', limit: pageSize, offset, sortBy: { column: 'name', order: 'asc' } })
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Storage object listing failed for ${bucket} (${res.status}): ${body}`);
    }
    const items = (await res.json()) as Array<{ name?: string; id?: string | null }>;
    for (const item of items) {
      if (item.name && item.id !== null) objects.add(item.name);
    }
    if (items.length < pageSize) break;
    offset += pageSize;
  }
  return objects;
}

async function fetchSubmissionProofRows(): Promise<SubmissionProofRow[]> {
  const rows: SubmissionProofRow[] = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/submissions?select=id,proof_path,has_proof,member_match_status,student_id,student_email,student_name&offset=${offset}&limit=${pageSize}`,
      { headers: { ...authHeaders, ...schemaHeaders } }
    );
    if (!res.ok) throw new Error(`Failed reading submission proofs (${res.status})`);
    const batch = (await res.json()) as SubmissionProofRow[];
    rows.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }
  return rows;
}

async function main(): Promise<void> {
  const backup = JSON.parse(readFileSync(BACKUP_FILE, 'utf8')) as BackupPayload;
  if (backup.partial === true) {
    throw new Error('Cannot verify against a partial/checkpoint backup.');
  }

  let ok = true;
  console.log(`Verifying Supabase schema ${DB_SCHEMA} against ${BACKUP_FILE} (${backup.sourceProjectId})...\n`);

  // 1. Private storage bucket check
  const bucketRes = await fetch(`${SUPABASE_URL}/storage/v1/bucket/submission-proofs`, { headers: authHeaders });
  if (!bucketRes.ok) {
    ok = false;
    console.log(`  FAIL storage bucket submission-proofs unavailable (${bucketRes.status})`);
  } else {
    const bucket = (await bucketRes.json()) as { public?: boolean };
    const isPrivate = bucket.public === false;
    if (!isPrivate) ok = false;
    console.log(`  ${isPrivate ? 'OK  ' : 'FAIL'} storage bucket submission-proofs private=${isPrivate}`);
  }

  // 2. Exact row counts for all 11 tables
  const checks: Array<[string, number, string]> = [
    ['app_config', backup.config ? 1 : 0, 'app_config'],
    ['members', backup.checksums.counts.members || 0, 'members'],
    ['submissions', backup.checksums.counts.submissions || 0, 'submissions'],
    ['meetingPointAwards', backup.checksums.counts.meetingPointAwards || 0, 'meeting_point_awards'],
    ['oldTranscriptEntries', backup.checksums.counts.oldTranscriptEntries || 0, 'old_transcript_entries'],
    ['events', backup.checksums.counts.events || 0, 'events'],
    ['officers', backup.checksums.counts.officers || 0, 'officers'],
    ['deletedMembers', backup.checksums.counts.deletedMembers || 0, 'deleted_members'],
    ['auditLogs', backup.checksums.counts.auditLogs || 0, 'audit_logs'],
    ['appMigrations', backup.checksums.counts.appMigrations || 0, 'app_migrations'],
    ['publicDirectory', backup.checksums.counts.publicDirectory || 0, 'public_directory']
  ];
  const tableResults: Record<string, { expected: number; actual: number; ok: boolean }> = {};
  for (const [label, expected, table] of checks) {
    const actual = await countRows(table);
    const match = actual === expected;
    if (!match) ok = false;
    tableResults[label] = { expected, actual, ok: match };
    console.log(`  ${match ? 'OK  ' : 'FAIL'} ${label}: backup=${expected}, supabase=${actual}`);
  }

  // 3. Exact numeric sums
  const actualPoints = await sumNumericColumn('members', 'total_points');
  const expectedPoints = Math.round((backup.checksums.totalMemberPoints || 0) * 100) / 100;
  const pointsOk = Math.abs(actualPoints - expectedPoints) <= 0.01;
  if (!pointsOk) ok = false;
  console.log(`  ${pointsOk ? 'OK  ' : 'FAIL'} members.total_points sum: backup=${expectedPoints}, supabase=${actualPoints}`);

  const actualHours = await sumNumericColumn('submissions', 'hours');
  const expectedHours = Math.round((backup.checksums.totalSubmissionHours || 0) * 100) / 100;
  const hoursOk = Math.abs(actualHours - expectedHours) <= 0.01;
  if (!hoursOk) ok = false;
  console.log(`  ${hoursOk ? 'OK  ' : 'FAIL'} submissions.hours sum: backup=${expectedHours}, supabase=${actualHours}`);

  // 4. Proof object existence in private submission-proofs bucket
  const storageObjects = await listAllStorageObjects('submission-proofs');
  const submissionRows = await fetchSubmissionProofRows();
  const missingProofPaths: string[] = [];
  const missingStorageObjects: Array<{ submissionId: string; proofPath: string }> = [];
  const externalUrls: Array<{ submissionId: string; url: string }> = [];
  const reviewSubmissions: Array<{ submissionId: string; status: string; studentId: string | null; studentName: string }> = [];

  for (const row of submissionRows) {
    if (row.member_match_status === 'ambiguous' || row.member_match_status === 'unmatched') {
      reviewSubmissions.push({
        submissionId: row.id,
        status: row.member_match_status,
        studentId: row.student_id,
        studentName: row.student_name
      });
    }
    const path = (row.proof_path || '').trim();
    if (row.has_proof && !path) {
      missingProofPaths.push(row.id);
      continue;
    }
    if (!path) continue;
    if (/^https?:\/\//i.test(path)) {
      externalUrls.push({ submissionId: row.id, url: path });
      continue;
    }
    if (!storageObjects.has(path)) {
      missingStorageObjects.push({ submissionId: row.id, proofPath: path });
    }
  }

  const proofsOk = missingProofPaths.length === 0 && missingStorageObjects.length === 0;
  if (!proofsOk) ok = false;
  console.log(`  ${proofsOk ? 'OK  ' : 'FAIL'} proof objects: bucketObjects=${storageObjects.size}, externalUrls=${externalUrls.length}, missingPaths=${missingProofPaths.length}, missingObjects=${missingStorageObjects.length}`);
  if (reviewSubmissions.length > 0) {
    console.log(`  NOTE review submissions (ambiguous/unmatched): ${reviewSubmissions.length}`);
  }

  mkdirSync('backups', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = join('backups', `verification-report-${stamp}.json`);
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        verifiedAt: new Date().toISOString(),
        sourceProjectId: backup.sourceProjectId,
        targetSchema: DB_SCHEMA,
        ok,
        tables: tableResults,
        sums: {
          memberTotalPoints: { expected: expectedPoints, actual: actualPoints, ok: pointsOk },
          submissionHours: { expected: expectedHours, actual: actualHours, ok: hoursOk }
        },
        proofs: {
          bucketObjects: storageObjects.size,
          externalUrlsCount: externalUrls.length,
          missingProofPaths,
          missingStorageObjects
        },
        reviewSubmissions
      },
      null,
      2
    ),
    'utf8'
  );
  console.log(`\nVerification report saved to: ${reportPath}`);

  if (!ok) {
    console.error('VERIFICATION FAILED — DO NOT set VITE_USE_SUPABASE=true.');
    process.exitCode = 1;
    return;
  }
  console.log('VERIFICATION PASSED — safe to proceed to RLS/RPC check and flip VITE_USE_SUPABASE=true.');
}

main().catch(error => {
  console.error('Verification failed:', error);
  process.exitCode = 1;
});
