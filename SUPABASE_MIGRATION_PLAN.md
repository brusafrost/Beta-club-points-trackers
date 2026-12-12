# Supabase Migration Readiness Plan

**Status: planning only.** This document does not export Firebase data, create or modify a Supabase project, change Firestore, or deploy the website.

## 1. Source application audit

Reviewed the current `main` branch and the React/TypeScript app under `src/`.

- Front end: React 19 + TypeScript + Vite, deployed as a static GitHub Pages app.
- Current database: Firestore project `compact-plexus-clcf1`, named database `ai-studio-betaclubpointstr-5acfd9f5-9724-4468-8b13-1f8bc6d3f860`.
- Current app does **not** use Firebase Authentication. Student sign-in queries a member record by student ID; officer sign-in compares a shared code against client-readable configuration; a JSON session is stored in localStorage. These are not server-verified identities or roles.
- The `officers` collection is a contact/display list; it must not be treated as proof that a user has officer privileges.
- The current Firestore rules permit unauthenticated direct document reads and writes, while limiting individual collection queries. These rules are not a secure authorization system.
- The app has no Firebase Storage integration in the reviewed source. Submission photo evidence is currently stored as compressed data-URL content in `submissions.proofUrl`. The browser IndexedDB proof store is local to a browser and is not the authoritative shared copy.

## 2. Firestore inventory to preserve

| Firestore source | Data / treatment in the migration |
| --- | --- |
| `members` | Active member profiles, original document IDs, names, email, grade, student ID, stored points, manual adjustments, creation data, and any additional source fields. |
| `deletedMembers` | Every archive snapshot and its archive document ID / deletion timestamp. Keep separate from active records so multiple archive cycles are not collapsed. |
| `submissions` | Every Pending, Approved, and Rejected record; original document ID; identity fields; category and Beta/Non-Beta type; hours, points, dates, reviewer assignment, comments, officer notes, queue flags, and proof data. This collection also contains zero-hour officer inquiries and officer-entered point entries, which must not be dropped or misclassified. |
| `meetingPointAwards` | Every individual meeting-award receipt, meeting label, member reference, points, awarded-by value, timestamp, and source ID. |
| `oldTranscriptEntries` | Every prior-year transcript row, including matched and review/unmatched states, source year, original member reference, matching method, notes, and import timestamp. |
| `events` | Event/category definitions, Beta/Non-Beta type, descriptions, rate settings, and IDs. Historical submissions retain their stored category/type even when an event is later changed or removed. |
| `officers` | Officer contact/display records (email, name, title). Authorization roles must be provisioned separately through trusted Auth administration. |
| `config/main` | App settings such as point/hour settings, targets, club/school labels, and academic year. Any legacy shared officer code must be retired rather than exposed as a Supabase app setting. |
| `auditLogs` | Existing audit events and their original IDs, action, target, details, and timestamps. |
| `publicDirectory` | Five grade partitions plus `_metadata`. This is a derived read projection, not the source of truth; preserve its source snapshot for comparison and rebuild the new directory from verified active-member rows. |
| `appMigrations` | Existing migration markers and completion state. Preserve in a private migration ledger/archive; do not rerun old Firebase migrations as part of the Supabase import. |

No source document should be silently discarded because it looks old, unmatched, duplicated, or unusual. Preserve original Firestore document IDs and the complete original JSON payload in a private, access-restricted migration archive. Typed relational columns can then support the new application without losing unknown legacy fields. Exclude credential-like fields (`passwordData`, `hasPassword`, API keys, tokens) from public `extra_fields`; quarantine any credential material in an encrypted, access-restricted source archive and use a fresh, school-approved Auth enrollment process instead of importing old client-side password data.

## 3. Relationships and edge cases

- Submissions do not consistently carry a direct member document reference. Their relationship is inferred from student ID and/or email. Create a linked-member reference only for unambiguous matches. Keep conflicting or unmatched submissions intact and flag them for review; do not attach records by name alone.
- Meeting awards and old transcript entries refer to a member ID. Keep the original reference even when the member is now archived or missing.
- Event/category names and officer assignments are stored as text snapshots on submissions. Preserve those snapshots rather than requiring every historical row to point to a currently active event/officer.
- Preserve submission status exactly. Do not import only approved credits.
- The displayed “unlinked approved credits” count is a derived check, not a collection. Preserve all underlying submission rows and handle identity conflicts as a review queue.
- The current member-removal workflow archives a profile and can delete linked submissions it has loaded; the permanent archive deletion path can also delete loaded linked submissions. A migration can preserve records that still exist in Firestore or in a separate backup, but it cannot recreate records already deleted from the source without another recoverable backup. The new system must not cascade-delete student history when a profile is archived.
- The existing app's 40-point cap and split (5 Beta-specific / 35 Non-Beta) are separate from the 5-hour / 35-hour service-hour targets. Preserve the distinction and port point calculations/approval rules into trusted server-side functions.

## 4. Proposed Supabase design

1. Use PostgreSQL tables for members, archived-member snapshots, submissions, meeting awards, prior transcript rows, events, officer display records, app configuration, and audit logs. Keep source IDs and add a private raw-source archive for lossless verification.
2. Make the public directory a restricted projection/view exposing only the currently intended directory fields. Do not expose student IDs, emails, submission comments, proof images, or officer-only notes through the directory.
3. Move photo evidence to a **private** Supabase Storage bucket. Decode each existing data URL, upload it under a stable submission-based path, and store the resulting object path on the submission. Verify file counts and total bytes. Never make evidence public by default.
4. Use Supabase Auth and trusted server-side profile/role provisioning. Students may read only their own profile/history; authenticated officers with server-assigned roles may access chapter workflows; sensitive administration and audit data remain officer-only.
5. Keep the Supabase secret/service-role key only in a trusted server-side environment. The browser receives only the publishable key and relies on tested Row Level Security (RLS) policies.
6. Use a real, school-approved sign-in method (for example, school-managed SSO or an approved account/password enrollment process). A student ID is an identifier, not a password. The current Firebase project has no Firebase Auth users to import.

## 5. Migration sequence and gates

### Phase A — authorization and project ownership
- Obtain faculty-sponsor / school-district approval to host student names, IDs, volunteer records, comments, and evidence images with the selected provider.
- Have an authorized adult/school owner control the cloud account and credentials.
- Confirm the provider plan and school privacy/vendor requirements before any identifiable student data is uploaded.

### Phase B — schema and application build (synthetic data only)
- Create the Supabase schema and RLS policies in a new, separate project.
- Add database tests for anonymous, student, and officer access, including cross-student denial.
- Port all app workflows against synthetic test records first.
- Keep Firebase as the live source during development.

### Phase C — protected source backup and inventory
- Use a read-only export from the correct Firestore project and named database.
- Keep export files on an authorized, protected local machine; never commit exports, service-account keys, Supabase secrets, or student records to GitHub or a chat.
- Produce a manifest containing collection/document counts, total proof-image bytes, and cryptographic hashes without exposing student content.
- Preserve a separate untouched copy of the export before transformation.

### Phase D — dry-run import and verification
- Import idempotently using original document IDs; store original payloads in the private archive.
- Compare source/export/import counts and per-record hashes for every collection.
- Verify all statuses, member/archive snapshots, points, hour calculations, old transcripts, audit records, migration markers, and evidence files.
- Report unmatched/conflicting relationships separately; never auto-assign uncertain rows.
- Test sign-in, student history, submission, approval/rejection, batch approval, points/meeting awards, event edits, archive/restore, CSV exports, and officer tools.

### Phase E — controlled cutover
- Freeze new writes briefly for a final Firebase backup and final delta import.
- Re-run count/hash verification and smoke tests.
- Switch the website only after all gates pass.
- Keep Firebase untouched and available for rollback until the new site has been confirmed stable. Do not delete the source database or its exports during cutover.

## 6. Supabase Free-plan considerations

The currently published Free plan lists 500 MB of database capacity and 1 GB of file storage. Free projects may pause after a week of inactivity, and Free projects do not receive automatic database backups. Therefore, measure the real data and image sizes first, arrange regular off-platform database and file backups, and confirm the project's availability requirements before relying on Free for an active school service.

## 7. Staging schema draft

A first schema/RLS draft is available at [`supabase/migrations/0001_initial_schema.sql`](./supabase/migrations/0001_initial_schema.sql) on this migration branch. It creates the relational table layout, private role/member-link mappings, a read-only directory projection, a private proof bucket, and deny-by-default browser write access. It is a **review draft only**: it has not been applied to any Supabase project and has not yet been executed against a local Supabase/Postgres instance. Its design deliberately routes writes through trusted Edge Functions/server endpoints; the frontend must be updated to use those before cutover.

Before any identifiable-data export, obtain explicit faculty-sponsor/school approval and use an adult/school-controlled account. No credentials, exports, student information, or proof images should be pasted into chat or committed to GitHub.

## 8. Official Supabase references

- [Firestore data migration guide](https://supabase.com/kb/guides/migrate-from-firestore-data)
- [Row Level Security guide](https://supabase.com/docs/guides/database/postgres/row-level-security)
- [Storage access control](https://supabase.com/docs/guides/storage/security/access-control)
- [Firebase Storage migration guide](https://supabase.com/kb/guides/migrate-from-firebase-storage)
- [Pricing and quotas](https://supabase.com/pricing)
- [Database backup guidance](https://supabase.com/docs/guides/platform/backups)

**Current completion status:** repository/source audit and migration inventory completed; initial SQL/RLS draft committed on the isolated migration branch. SQL has not been executed or tested. No student data exported, no Supabase project connected or modified, no Firebase data/rules changed, and no production deployment performed.
