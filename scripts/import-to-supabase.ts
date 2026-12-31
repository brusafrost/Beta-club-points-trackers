import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface BackupPayload {
  exportedAt: string;
  sourceProjectId: string;
  partial?: boolean;
  completedCollections?: string[];
  checksums: {
    counts: Record<string, number>;
    hasConfig?: boolean;
    detachedProofCount: number;
    inlinePhotoCount: number;
    totalMemberPoints: number;
    totalSubmissionHours: number;
  };
  config: Record<string, unknown> | null;
  collections: Record<string, Array<Record<string, unknown>>>;
  submissionProofs: Record<string, { submissionId: string; proofUrl: string; updatedAt?: string }>;
}

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BACKUP_FILE = process.argv[2] || '';
const DB_SCHEMA = process.env.SUPABASE_DB_SCHEMA || 'beta_firebase_import';
if (!/^[a-z][a-z0-9_]*$/.test(DB_SCHEMA)) throw new Error('Invalid SUPABASE_DB_SCHEMA.');

if (!SUPABASE_URL || !SERVICE_KEY || !BACKUP_FILE) {
  console.error(
    'Usage:\n  SUPABASE_URL=https://xxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=your_secret_key npx tsx scripts/import-to-supabase.ts backups/firebase-backup-XXXX.json'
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

function toNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function extensionForMime(contentType: string): string {
  const mime = contentType.toLowerCase();
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  if (mime.includes('heic')) return 'heic';
  if (mime.includes('heif')) return 'heif';
  if (mime.includes('svg')) return 'svg';
  if (mime.includes('pdf')) return 'pdf';
  if (mime.includes('bmp')) return 'bmp';
  return 'jpg';
}

function parseDataUrl(dataUrl: string): { contentType: string; bytes: Buffer; ext: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl.trim());
  if (!match) return null;
  const contentType = match[1].toLowerCase().trim();
  const ext = extensionForMime(contentType);
  return { contentType, bytes: Buffer.from(match[2], 'base64'), ext };
}

async function uploadProofImage(
  submissionId: string,
  rawProof: string
): Promise<{ path: string; kind: 'uploaded' | 'external' }> {
  const parsed = parseDataUrl(rawProof);
  if (!parsed) {
    return { path: rawProof.trim(), kind: 'external' };
  }
  const safeId = submissionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const storagePath = `${safeId}.${parsed.ext}`;
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/submission-proofs/${storagePath}`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': parsed.contentType,
      'x-upsert': 'true'
    },
    body: new Uint8Array(parsed.bytes)
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Storage upload failed for ${submissionId} (${res.status}): ${body}`);
  }
  return { path: storagePath, kind: 'uploaded' };
}

async function checkExternalProofUrl(rawUrl: string): Promise<{ ok: boolean; status?: number; reason?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported_protocol:${parsed.protocol}` };
  }
  const probe = async (method: 'HEAD' | 'GET') => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(parsed.toString(), { method, redirect: 'follow', signal: controller.signal });
      return { ok: res.ok, status: res.status };
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const head = await probe('HEAD');
    if (head.ok) return head;
    if (head.status === 405 || head.status === 403 || head.status === 400) {
      return await probe('GET');
    }
    return head;
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function upsertRows(table: string, rows: Array<Record<string, unknown>>, onConflict: string): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 200) {
    const chunk = rows.slice(offset, offset + 200);
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        ...schemaHeaders,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify(chunk)
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Upsert into ${table} failed (${res.status}): ${body}`);
    }
  }
}

async function countRows(table: string): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=*`, {
    method: 'HEAD',
    headers: { ...authHeaders, ...schemaHeaders, Prefer: 'count=exact' }
  });
  if (!res.ok) throw new Error(`Count check failed for ${table} (${res.status})`);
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
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Sum check failed for ${table}.${column} (${res.status}): ${body}`);
    }
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    for (const row of rows) {
      total += Number(row[column]) || 0;
    }
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return Math.round(total * 100) / 100;
}

async function verifyImportTarget(): Promise<void> {
  const tables = ['app_config','members','submissions','meeting_point_awards','old_transcript_entries','events','officers','deleted_members','audit_logs','app_migrations','public_directory'];
  for (const table of tables) {
    await countRows(table); // Confirms the custom schema is exposed and the table is reachable before any writes.
  }
  const bucketRes = await fetch(`${SUPABASE_URL}/storage/v1/bucket/submission-proofs`, { headers: authHeaders });
  if (!bucketRes.ok) throw new Error(`Required Storage bucket submission-proofs is unavailable (${bucketRes.status}).`);
  const bucket = await bucketRes.json() as { public?: boolean };
  if (bucket.public !== false) throw new Error('submission-proofs bucket must remain private. Refusing import.');
}

async function main(): Promise<void> {
  const backup = JSON.parse(readFileSync(BACKUP_FILE, 'utf8')) as BackupPayload;
  console.log(`Importing backup from ${backup.sourceProjectId} (${backup.exportedAt}) into schema ${DB_SCHEMA}...`);
  if (backup.partial === true || (backup.completedCollections && backup.completedCollections.length)) {
    throw new Error('This appears to be a checkpoint/partial backup, not a completed final backup. Refusing import.');
  }
  await verifyImportTarget();
  const requiredCollections = ['members','submissions','meetingPointAwards','oldTranscriptEntries','events','officers','deletedMembers','auditLogs','appMigrations','publicDirectory'];
  for (const name of requiredCollections) {
    if (!Array.isArray(backup.collections?.[name]) || typeof backup.checksums?.counts?.[name] !== 'number') {
      throw new Error(`Backup is missing completed collection/checksum: ${name}. Refusing import.`);
    }
    if (backup.collections[name].length !== backup.checksums.counts[name]) {
      throw new Error(`Backup checksum mismatch inside file for ${name}. Refusing import.`);
    }
  }

  const members = (backup.collections.members || []).map(m => ({
    id: String(m._docId ?? m.id),
    first_name: String(m.firstName ?? ''),
    last_name: String(m.lastName ?? ''),
    name: String(m.name ?? ''),
    email: String(m.email ?? ''),
    total_points: Number(m.totalPoints ?? 0),
    manual_point_adjustment: toNullableNumber(m.manualPointAdjustment),
    grade_level: toNullableNumber(m.gradeLevel),
    student_id: m.studentId ? String(m.studentId) : null,
    has_password: Boolean(m.hasPassword),
    password_data: m.passwordData ? String(m.passwordData) : null,
    created_at: m.createdAt ? String(m.createdAt) : null
  }));

  const memberIdSet = new Set(members.map(m => String(m.id)));
  const deletedMemberIdSet = new Set((backup.collections.deletedMembers || []).map(d => String(d.id ?? d._docId ?? '')));
  for (const row of (backup.collections.meetingPointAwards || [])) {
    const linkedId = String(row.memberId ?? '');
    if (!linkedId) throw new Error(`Missing memberId relationship in meeting award ${row._docId ?? row.id}. Refusing import.`);
    if (!memberIdSet.has(linkedId) && !deletedMemberIdSet.has(linkedId)) {
      throw new Error(`Broken member relationship in Firebase backup: ${row._docId ?? row.id} references missing member ${linkedId}. Refusing import.`);
    }
  }

  // Validate detached/inline proofs before writing any rows to Supabase.
  for (const s of backup.collections.submissions || []) {
    const subId = String(s._docId ?? s.id);
    const rawProof =
      (typeof s.proofUrl === 'string' && s.proofUrl.trim())
      || backup.submissionProofs?.[subId]?.proofUrl
      || '';
    if (s.hasProof === true && !rawProof) {
      throw new Error(`Submission ${subId} is marked as having proof, but no inline or detached proof was exported. Refusing import to avoid silently losing evidence.`);
    }
  }

  if (backup.config) {
    await upsertRows('app_config', [{
      id: 'main',
      point_cap: Number(backup.config.pointCap ?? 40),
      hours_rate: Number(backup.config.hoursRate ?? 1),
      beta_hours_target: Number(backup.config.betaHoursTarget ?? 5),
      non_beta_hours_target: Number(backup.config.nonBetaHoursTarget ?? 35),
      officer_code: String(backup.config.officerCode ?? ''),
      club_name: String(backup.config.clubName ?? 'High School Beta Club'),
      academic_year: String(backup.config.academicYear ?? '2026-2027'),
      school_name: String(backup.config.schoolName ?? 'Grayson High School')
    }], 'id');
  }

  await upsertRows('members', members, 'id');

  const memberRows = members;
  const normalize = (value: unknown) => String(value ?? '').trim().toLocaleLowerCase('en-US');
  const matchMember = (submission: Record<string, unknown>): { id: string | null; status: string } => {
    const studentId = normalize(submission.studentId);
    const email = normalize(submission.studentEmail);
    const name = normalize(submission.studentName);
    const byStudentId = studentId ? memberRows.filter(m => normalize(m.student_id) === studentId) : [];
    if (byStudentId.length === 1) return { id: String(byStudentId[0].id), status: 'matched_student_id' };
    if (byStudentId.length > 1) return { id: null, status: 'ambiguous' };
    const byEmail = email ? memberRows.filter(m => normalize(m.email) === email) : [];
    if (byEmail.length === 1) return { id: String(byEmail[0].id), status: 'matched_email' };
    if (byEmail.length > 1) return { id: null, status: 'ambiguous' };
    const byName = name ? memberRows.filter(m => normalize(m.name) === name) : [];
    if (byName.length === 1) return { id: String(byName[0].id), status: 'matched_name' };
    if (byName.length > 1) return { id: null, status: 'ambiguous' };
    return { id: null, status: 'unmatched' };
  };

  const submissionRows: Array<Record<string, unknown>> = [];
  const brokenExternalProofs: Array<{ submissionId: string; url: string; status?: number; reason?: string }> = [];
  const reviewSubmissions: Array<{
    submissionId: string;
    matchStatus: string;
    studentId: string | null;
    studentEmail: string;
    studentName: string;
  }> = [];
  let uploadedProofs = 0;
  let externalProofUrls = 0;
  for (const s of backup.collections.submissions || []) {
    const subId = String(s._docId ?? s.id);
    const rawProof =
      (typeof s.proofUrl === 'string' && s.proofUrl.trim())
      || backup.submissionProofs?.[subId]?.proofUrl
      || '';
    let proofPath = '';
    if (s.hasProof === true && !rawProof) {
      throw new Error(`Submission ${subId} is marked as having proof, but no inline or detached proof was exported. Refusing import to avoid silently losing evidence.`);
    }
    if (rawProof) {
      const uploaded = await uploadProofImage(subId, rawProof);
      proofPath = uploaded.path;
      if (uploaded.kind === 'uploaded') {
        uploadedProofs += 1;
      } else {
        externalProofUrls += 1;
        const check = await checkExternalProofUrl(uploaded.path);
        if (!check.ok) {
          brokenExternalProofs.push({
            submissionId: subId,
            url: uploaded.path,
            status: check.status,
            reason: check.reason
          });
        }
      }
    }
    const memberMatch = matchMember(s);
    if (memberMatch.status === 'ambiguous' || memberMatch.status === 'unmatched') {
      reviewSubmissions.push({
        submissionId: subId,
        matchStatus: memberMatch.status,
        studentId: s.studentId ? String(s.studentId) : null,
        studentEmail: String(s.studentEmail ?? ''),
        studentName: String(s.studentName ?? '')
      });
    }
    submissionRows.push({
      id: subId,
      member_id: memberMatch.id,
      member_match_status: memberMatch.status,
      student_name: String(s.studentName ?? ''),
      student_id: s.studentId ? String(s.studentId) : null,
      student_email: String(s.studentEmail ?? ''),
      category: String(s.category ?? ''),
      activity_type: s.activityType === 'BETA' || s.activityType === 'NONBETA' ? s.activityType : null,
      hours: Number(s.hours ?? 0),
      points: Number(s.points ?? 0),
      date: String(s.date ?? ''),
      assigned_to: String(s.assignedTo ?? 'Officer'),
      proof_path: proofPath,
      has_proof: Boolean(proofPath || s.hasProof),
      status: s.status === 'Approved' || s.status === 'Rejected' ? s.status : 'Pending',
      timestamp: String(s.timestamp ?? new Date().toISOString()),
      comments: s.comments === undefined || s.comments === null ? null : String(s.comments),
      officer_notes: s.officerNotes === undefined || s.officerNotes === null ? null : String(s.officerNotes),
      is_archived_from_queue: Boolean(s.isArchivedFromQueue)
    });
  }
  await upsertRows('submissions', submissionRows, 'id');

  await upsertRows('meeting_point_awards', (backup.collections.meetingPointAwards || []).map(a => ({
    id: String(a._docId ?? a.id),
    member_id: String(a.memberId ?? ''),
    meeting_name: String(a.meetingName ?? ''),
    points: Number(a.points ?? 1),
    awarded_by: String(a.awardedBy ?? 'Chapter officer'),
    timestamp: String(a.timestamp ?? new Date().toISOString())
  })), 'id');

  await upsertRows('old_transcript_entries', (backup.collections.oldTranscriptEntries || []).map(t => ({
    id: String(t._docId ?? t.id),
    member_id: t.memberId ? String(t.memberId) : null,
    student_id: t.studentId ? String(t.studentId) : null,
    student_name: String(t.studentName ?? ''),
    source_year: String(t.sourceYear ?? ''),
    category: String(t.category ?? ''),
    points: Number(t.points ?? 0),
    notes: t.notes === undefined || t.notes === null ? null : String(t.notes),
    imported_at: String(t.importedAt ?? new Date().toISOString()),
    status: t.status === 'review' ? 'review' : 'matched',
    matched_by: t.matchedBy === 'manual' || t.matchedBy === 'name' ? t.matchedBy : 'studentId'
  })), 'id');

  await upsertRows('events', (backup.collections.events || []).map(e => ({
    id: String(e._docId ?? e.id),
    name: String(e.name ?? ''),
    type: e.type === 'NONBETA' ? 'NONBETA' : 'BETA',
    description: String(e.description ?? ''),
    default_hours_rate: toNullableNumber(e.defaultHoursRate)
  })), 'id');

  await upsertRows('officers', (backup.collections.officers || []).map(o => ({
    email: String(o.email || o._docId || o.id),
    name: String(o.name ?? ''),
    title: o.title === undefined || o.title === null ? null : String(o.title)
  })), 'email');

  await upsertRows('deleted_members', (backup.collections.deletedMembers || []).map(d => {
    const archiveId = String(d._docId ?? d.id);
    const originalMemberId = String(d.id ?? archiveId);
    return {
      archive_id: archiveId,
      id: originalMemberId,
      first_name: String(d.firstName ?? ''),
      last_name: String(d.lastName ?? ''),
      name: String(d.name ?? ''),
      email: String(d.email ?? ''),
      total_points: Number(d.totalPoints ?? 0),
      manual_point_adjustment: toNullableNumber(d.manualPointAdjustment),
      grade_level: toNullableNumber(d.gradeLevel),
      student_id: d.studentId ? String(d.studentId) : null,
      has_password: Boolean(d.hasPassword),
      password_data: d.passwordData ? String(d.passwordData) : null,
      created_at: d.createdAt ? String(d.createdAt) : null,
      deleted_at: String(d.deletedAt ?? new Date().toISOString())
    };
  }), 'archive_id');

  await upsertRows('public_directory', (backup.collections.publicDirectory || []).map(d => ({
    id: String(d._docId ?? d.id),
    document: d
  })), 'id');

  await upsertRows('app_migrations', (backup.collections.appMigrations || []).map(m => ({
    id: String(m._docId ?? m.id),
    document: m
  })), 'id');

  await upsertRows('audit_logs', (backup.collections.auditLogs || []).map(l => ({
    id: String(l._docId ?? l.id),
    action: String(l.action ?? ''),
    target: String(l.target ?? ''),
    details: String(l.details ?? ''),
    timestamp: String(l.timestamp ?? new Date().toISOString())
  })), 'id');

  console.log('\nVerification Report (Firebase backup vs Supabase):');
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
  let allMatch = true;
  for (const [label, expected, table] of checks) {
    const actual = await countRows(table);
    const ok = actual === expected;
    if (!ok) allMatch = false;
    console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${label}: backup=${expected}, supabase=${actual}`);
  }

  const supabasePointsSum = await sumNumericColumn('members', 'total_points');
  const expectedPointsSum = Math.round((backup.checksums.totalMemberPoints || 0) * 100) / 100;
  const pointsOk = Math.abs(supabasePointsSum - expectedPointsSum) <= 0.01;
  if (!pointsOk) allMatch = false;
  console.log(`  ${pointsOk ? 'OK  ' : 'FAIL'} members.total_points sum: backup=${expectedPointsSum}, supabase=${supabasePointsSum}`);

  const supabaseHoursSum = await sumNumericColumn('submissions', 'hours');
  const expectedHoursSum = Math.round((backup.checksums.totalSubmissionHours || 0) * 100) / 100;
  const hoursOk = Math.abs(supabaseHoursSum - expectedHoursSum) <= 0.01;
  if (!hoursOk) allMatch = false;
  console.log(`  ${hoursOk ? 'OK  ' : 'FAIL'} submissions.hours sum: backup=${expectedHoursSum}, supabase=${supabaseHoursSum}`);

  const matchCounts = submissionRows.reduce<Record<string, number>>((acc, row) => {
    const key = String(row.member_match_status);
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  console.log(`  Submission-to-member link report: ${JSON.stringify(matchCounts)}`);
  if ((matchCounts.ambiguous || 0) > 0) console.warn('Some submissions have ambiguous student matches; they remain unlinked rather than being assigned incorrectly.');
  if ((matchCounts.unmatched || 0) > 0) console.warn('Some submissions have no unique roster match; original student ID/email/name are preserved for manual review.');
  console.log(`  Proof images uploaded to Supabase Storage: ${uploadedProofs}`);
  console.log(`  External proof URLs preserved: ${externalProofUrls} (broken: ${brokenExternalProofs.length})`);

  mkdirSync('backups', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = join('backups', `migration-report-${stamp}.json`);
  const report = {
    generatedAt: new Date().toISOString(),
    sourceProjectId: backup.sourceProjectId,
    targetSchema: DB_SCHEMA,
    allMatch,
    counts: Object.fromEntries(
      checks.map(([label, expected, table]) => [label, { expected, table }])
    ),
    sums: {
      memberTotalPoints: { backup: expectedPointsSum, supabase: supabasePointsSum, ok: pointsOk },
      submissionHours: { backup: expectedHoursSum, supabase: supabaseHoursSum, ok: hoursOk }
    },
    proofs: {
      uploadedToStorage: uploadedProofs,
      externalUrlsPreserved: externalProofUrls,
      brokenExternalUrls: brokenExternalProofs
    },
    submissionMatchCounts: matchCounts,
    reviewSubmissions
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`  Detailed report saved to: ${reportPath}`);

  if (!allMatch) {
    throw new Error('One or more table counts or numeric sums did not match EXACTLY. DO NOT switch the live website yet.');
  }
  console.log('\nSUCCESS: Every table count, member point total, and submission hour total matches EXACTLY. Your Firebase database was NOT modified.');
}

main().catch(error => {
  console.error('Import failed:', error);
  process.exitCode = 1;
});
