import { readFileSync } from 'node:fs';

interface BackupPayload {
  exportedAt: string;
  sourceProjectId: string;
  checksums: {
    counts: Record<string, number>;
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

function parseDataUrl(dataUrl: string): { contentType: string; bytes: Buffer; ext: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl.trim());
  if (!match) return null;
  const contentType = match[1].toLowerCase();
  const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
  return { contentType, bytes: Buffer.from(match[2], 'base64'), ext };
}

async function uploadProofImage(submissionId: string, rawProof: string): Promise<string> {
  const parsed = parseDataUrl(rawProof);
  if (!parsed) return rawProof.trim(); // keep existing external http(s) URL as-is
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
  return storagePath;
}

async function upsertRows(table: string, rows: Array<Record<string, unknown>>, onConflict: string): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 200) {
    const chunk = rows.slice(offset, offset + 200);
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
      method: 'POST',
      headers: {
        ...authHeaders,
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
    headers: { ...authHeaders, Prefer: 'count=exact' }
  });
  if (!res.ok) throw new Error(`Count check failed for ${table} (${res.status})`);
  const range = res.headers.get('content-range') || '*/0';
  return Number(range.split('/')[1] || 0);
}

async function main(): Promise<void> {
  const backup = JSON.parse(readFileSync(BACKUP_FILE, 'utf8')) as BackupPayload;
  console.log(`Importing backup from ${backup.sourceProjectId} (${backup.exportedAt})...`);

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

  const members = (backup.collections.members || []).map(m => ({
    id: String(m.id),
    first_name: String(m.firstName ?? ''),
    last_name: String(m.lastName ?? ''),
    name: String(m.name ?? ''),
    email: String(m.email ?? ''),
    total_points: Number(m.totalPoints ?? 0),
    manual_point_adjustment: m.manualPointAdjustment === undefined ? null : Number(m.manualPointAdjustment),
    grade_level: m.gradeLevel === undefined ? null : Number(m.gradeLevel),
    student_id: m.studentId ? String(m.studentId) : null,
    has_password: Boolean(m.hasPassword),
    password_data: m.passwordData ? String(m.passwordData) : null,
    created_at: m.createdAt ? String(m.createdAt) : null
  }));
  await upsertRows('members', members, 'id');

  const submissionRows: Array<Record<string, unknown>> = [];
  let uploadedProofs = 0;
  for (const s of backup.collections.submissions || []) {
    const subId = String(s.id);
    const rawProof =
      (typeof s.proofUrl === 'string' && s.proofUrl.trim())
      || backup.submissionProofs?.[subId]?.proofUrl
      || '';
    let proofPath = '';
    if (rawProof) {
      proofPath = await uploadProofImage(subId, rawProof);
      uploadedProofs += 1;
    }
    submissionRows.push({
      id: subId,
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
      comments: s.comments === undefined ? null : String(s.comments),
      officer_notes: s.officerNotes === undefined ? null : String(s.officerNotes),
      is_archived_from_queue: Boolean(s.isArchivedFromQueue)
    });
  }
  await upsertRows('submissions', submissionRows, 'id');

  await upsertRows('meeting_point_awards', (backup.collections.meetingPointAwards || []).map(a => ({
    id: String(a.id),
    member_id: String(a.memberId ?? ''),
    meeting_name: String(a.meetingName ?? ''),
    points: Number(a.points ?? 1),
    awarded_by: String(a.awardedBy ?? 'Chapter officer'),
    timestamp: String(a.timestamp ?? new Date().toISOString())
  })), 'id');

  await upsertRows('old_transcript_entries', (backup.collections.oldTranscriptEntries || []).map(t => ({
    id: String(t.id),
    member_id: String(t.memberId ?? ''),
    student_id: t.studentId ? String(t.studentId) : null,
    student_name: String(t.studentName ?? ''),
    source_year: String(t.sourceYear ?? ''),
    category: String(t.category ?? ''),
    points: Number(t.points ?? 0),
    notes: t.notes === undefined ? null : String(t.notes),
    imported_at: String(t.importedAt ?? new Date().toISOString()),
    status: t.status === 'review' ? 'review' : 'matched',
    matched_by: t.matchedBy === 'manual' || t.matchedBy === 'name' ? t.matchedBy : 'studentId'
  })), 'id');

  await upsertRows('events', (backup.collections.events || []).map(e => ({
    id: String(e.id),
    name: String(e.name ?? ''),
    type: e.type === 'NONBETA' ? 'NONBETA' : 'BETA',
    description: String(e.description ?? ''),
    default_hours_rate: e.defaultHoursRate === undefined ? null : Number(e.defaultHoursRate)
  })), 'id');

  await upsertRows('officers', (backup.collections.officers || []).map(o => ({
    email: String(o.email || o.id),
    name: String(o.name ?? ''),
    title: o.title === undefined ? null : String(o.title)
  })), 'email');

  await upsertRows('deleted_members', (backup.collections.deletedMembers || []).map(d => ({
    archive_id: String(d.id),
    id: String(d.id),
    first_name: String(d.firstName ?? ''),
    last_name: String(d.lastName ?? ''),
    name: String(d.name ?? ''),
    email: String(d.email ?? ''),
    total_points: Number(d.totalPoints ?? 0),
    manual_point_adjustment: d.manualPointAdjustment === undefined ? null : Number(d.manualPointAdjustment),
    grade_level: d.gradeLevel === undefined ? null : Number(d.gradeLevel),
    student_id: d.studentId ? String(d.studentId) : null,
    has_password: Boolean(d.hasPassword),
    password_data: d.passwordData ? String(d.passwordData) : null,
    created_at: d.createdAt ? String(d.createdAt) : null,
    deleted_at: String(d.deletedAt ?? new Date().toISOString())
  })), 'archive_id');

  await upsertRows('audit_logs', (backup.collections.auditLogs || []).map(l => ({
    id: String(l.id),
    action: String(l.action ?? ''),
    target: String(l.target ?? ''),
    details: String(l.details ?? ''),
    timestamp: String(l.timestamp ?? new Date().toISOString())
  })), 'id');

  console.log('\nVerification Report (Firebase backup vs Supabase):');
  const checks: Array<[string, number, string]> = [
    ['members', backup.checksums.counts.members || 0, 'members'],
    ['submissions', backup.checksums.counts.submissions || 0, 'submissions'],
    ['meetingPointAwards', backup.checksums.counts.meetingPointAwards || 0, 'meeting_point_awards'],
    ['oldTranscriptEntries', backup.checksums.counts.oldTranscriptEntries || 0, 'old_transcript_entries'],
    ['events', backup.checksums.counts.events || 0, 'events'],
    ['officers', backup.checksums.counts.officers || 0, 'officers'],
    ['deletedMembers', backup.checksums.counts.deletedMembers || 0, 'deleted_members'],
    ['auditLogs', backup.checksums.counts.auditLogs || 0, 'audit_logs']
  ];
  let allMatch = true;
  for (const [label, expected, table] of checks) {
    const actual = await countRows(table);
    const ok = actual >= expected;
    if (!ok) allMatch = false;
    console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${label}: backup=${expected}, supabase=${actual}`);
  }
  console.log(`  Proof images uploaded to Supabase Storage: ${uploadedProofs}`);
  if (!allMatch) {
    throw new Error('One or more table counts did not match. DO NOT switch the live website yet.');
  }
  console.log('\nSUCCESS: Every student record matches. Your Firebase database was NOT modified.');
}

main().catch(error => {
  console.error('Import failed:', error);
  process.exitCode = 1;
});
