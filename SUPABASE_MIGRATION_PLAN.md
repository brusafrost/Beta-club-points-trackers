# Supabase Migration Readiness Plan

**Status: isolated staging preparation.** The Supabase schema has been applied to the connected project, but no real student data has been imported and the production tracker remains on Firebase.

## 1. Source application audit

Reviewed the current `main` branch and React/TypeScript app under `src/`.

- Front end: React 19 + TypeScript + Vite, deployed as a static GitHub Pages app.
- Source database: Firestore project `compact-plexus-clcf1`, named database `ai-studio-betaclubpointstr-5acfd9f5-9724-4468-8b13-1f8bc6d3f860`.
- The app does not use Firebase Authentication. Student sign-in currently queries a member record by student ID; officer sign-in compares a shared code against client-readable configuration; a JSON session is stored in localStorage. These are not server-verified identities or roles.
- The `officers` collection is a contact/display list, not proof of officer privileges.
- Submission proof images are stored as compressed data URLs in `submissions.proofUrl`. IndexedDB is browser-local and is not the shared authoritative store.

## 2. Firestore inventory to preserve

| Firestore source | Required treatment |
| --- | --- |
| `members` | Preserve document IDs, names, email, grade, student ID, points, manual adjustments, creation time, and non-secret additional fields. |
| `deletedMembers` | Preserve every archive snapshot, archive ID, and deletion timestamp. |
| `submissions` | Preserve Pending, Approved, and Rejected; all IDs, identity snapshots, categories, Beta/Non-Beta type, hours, points, dates, reviewer assignment, comments, officer notes, queue flags, and proof. Include zero-hour inquiries and officer-entered points. |
| `meetingPointAwards` | Preserve each award receipt, source ID, member reference, meeting, points, awarded-by, timestamp. |
| `oldTranscriptEntries` | Preserve every prior-year row, source year, original reference, match state/method, notes, and import timestamp. |
| `events` | Preserve event/category definitions, type, descriptions, rates, and IDs. Historical submission snapshots remain authoritative. |
| `officers` | Preserve contact/display records only. Provision authorization separately through trusted Auth administration. |
| `config/main` | Preserve non-secret point/hour settings, targets, club/school labels, academic year. Retire shared officer code. |
| `auditLogs` | Preserve source IDs, action, target, details, timestamps. |
| `publicDirectory` | Preserve source snapshot for comparison; rebuild a minimized directory from verified active members. |
| `appMigrations` | Preserve migration markers privately; never rerun old Firebase migrations on Supabase. |

Do not discard unusual, unmatched, duplicated, or old records. Keep source IDs and preserve non-secret unknown fields. Never import `passwordData`, `hasPassword`, shared officer codes, tokens, or secrets as app fields or Supabase Auth credentials.

## 3. Relationship and calculation rules

- Link submissions to members only where the relationship is unambiguous from stable identifiers. Never auto-match by name.
- Preserve unmatched/conflicting submissions, transcripts, and awards for review; do not drop them.
- Keep event/officer/category text snapshots on historical submissions.
- Preserve every submission status, including pending and rejected.
- Do not cascade-delete history when archiving a member.
- Keep the 40-point cap and 5 Beta-specific / 35 Non-Beta point split separate from the 5-hour / 35-hour service-hour targets.
- The "approved credits not linked to a roster profile" count is a derived review metric, not a reason to discard the underlying rows.

## 4. Supabase design

The schema in `supabase/migrations/0001_initial_schema.sql` creates relational application tables, private role/member links, migration manifest tables, and a private proof bucket. RLS is enabled on all 15 tables. Browser writes are intentionally withheld; privileged writes must go through trusted server-side functions with validation and audit logging. The public directory excludes student IDs and emails.

The connected Supabase project is active. Its initial schema has been applied. The destination currently contains zero student/application records and zero Auth users. A private `beta-submission-proof` bucket exists; no real proof files have been uploaded.

## 5. Migration sequence and gates

### Phase A — data authorization and account ownership
- Confirm school/faculty authorization for hosting identifiable student names, IDs, volunteer records, comments, and evidence.
- Confirm the approved account ownership and credential-handling arrangement. A supervisor sharing a login is not, by itself, proof that the project is school-controlled.
- Do not upload identifiable records until this gate is satisfied.

### Phase B — schema and synthetic tests
- Schema applied to the connected Supabase project on 2026-12-12.
- Verified table structure, RLS enabled, private proof bucket, and no Auth users or student records.
- Browser-role grants/policies are deny-by-default for writes.
- A transaction inserted synthetic rows for active/archive members, all three submission statuses, unlinked approved credit, meeting awards, unmatched transcript, events, officer contact, settings, audit log, directory, and manifest. Query returned expected row counts. Transaction was rolled back; a follow-up query confirmed zero synthetic rows remain.
- GitHub Actions synthetic preflight self-test passed twice on the migration branch. This checks deterministic manifest behavior and preservation/flagging rules, not a complete import.
- Remaining: dedicated student-vs-student RLS integration tests, officer role tests, Edge Function authorization tests, full app workflow tests.

### Phase C — protected source backup and inventory
- Use read-only export from the correct Firestore project and named database.
- Keep export on an authorized protected machine; never commit it or paste it into chat.
- Preserve an untouched backup copy.
- Produce counts, per-document hashes, and proof-image byte totals without exposing student content.

### Phase D — dry-run import and reconciliation
- Build an idempotent importer using original source IDs and a private source manifest.
- Preserve all source documents and non-secret fields. Keep credentials excluded.
- Transfer proof data URLs to private Storage and verify file count, bytes, MIME type, and SHA-256.
- Compare source/export/target counts and hashes by collection and document.
- Verify point totals, hours, all statuses, archives, transcripts, awards, audit history, events, config, and migration markers.
- Run two complete synthetic imports; second run must produce no duplicates or unintended changes.
- Keep unmatched/conflicting references in review; no name-based auto-linking.

### Phase E — controlled cutover
- Freeze writes briefly, take final Firebase backup, import final delta, reconcile again.
- Test student login/history/submission and officer approval/rejection, batch actions, awards, event edits, archive/restore, exports, and permissions.
- Switch production only after all gates pass and authorized adult/school approval.
- Keep Firebase available and unchanged for rollback until Supabase is confirmed stable.

## 6. Free-plan operational considerations

Measure actual database and proof-image size before relying on the Free plan. Arrange independent database and Storage backups; database backups do not automatically cover Storage objects. Confirm pause/inactivity and availability constraints for an active school service.

## 7. Current verified state

- Migration branch: `migration/supabase-readiness`.
- Draft PR: [#13 — Supabase migration readiness and secure schema](https://github.com/brusafrost/Beta-club-points-trackers/pull/13).
- Latest branch commit: `dea54a5d3169af3d3b7a29af3f7be8423b120853`.
- Supabase schema applied; all application data counts remain zero.
- Synthetic SQL transaction passed expected counts and was rolled back; follow-up confirmed zero synthetic rows.
- Synthetic preflight CI passed twice.
- No real student data or proof images imported; no Auth users created.
- Firebase data/rules unchanged; production tracker not switched.
- A GitHub Pages build workflow may run for the PR, but its deploy job is disabled for pull_request events; do not merge the draft PR or manually dispatch production deployment during migration prep.

## 8. Next work

1. Complete the local-only source normalization/mapping and two-run importer.
2. Add integration tests for RLS and trusted Edge Function authorization.
3. Port the front end to Supabase only after backend endpoints and Auth model are ready.
4. Perform protected source export, only after the authorization gate.
5. Run two full synthetic database imports and reconcile before real data is considered.

No student records, export files, service keys, or passwords should be pasted into chat or committed to GitHub.
