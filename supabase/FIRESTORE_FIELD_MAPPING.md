# Firestore-to-Supabase field mapping contract

This file defines the transformation contract for the future local importer. It contains no live student records. The importer must fail closed on invalid required fields and preserve original IDs.

## Global rules

- Every source Firestore document maps to one stable target row with the original document ID.
- Store a SHA-256 of the canonical source document in `private.source_document_manifest`.
- Preserve unknown, non-secret source fields in the table's `extra_fields` JSONB field or the protected raw-source archive.
- Exclude credential/security material: `passwordData`, `hasPassword`, `officerCode`, salts, password hashes, API keys, tokens, cookies, session data, and secrets. Do not import old passwords into Supabase Auth.
- Preserve source timestamps as UTC instants where possible; if a timestamp cannot be interpreted safely, retain its original serialized value in `extra_fields` and flag it for review.
- Do not infer member relationships from names. Match only on a verified unique stable identifier. If zero or multiple candidates exist, keep the row unlinked and mark it for review.
- Never overwrite a target row with a different source hash without an explicit reviewed correction. Upsert by source ID and compare hash before changing.
- Keep the importer local-only until a separately reviewed server-side import endpoint is available. Never place a service-role key in the browser, a public repo, or chat.

## Collection mapping

| Firestore source | Supabase target | Key mappings and preservation |
| --- | --- | --- |
| `members/{id}` | `public.members` | `id` = source doc ID; `firstName`→`first_name`; `lastName`→`last_name`; `name`→`display_name`; `email`; `studentId`→`student_id`; `gradeLevel`→`grade_level`; `totalPoints`→`total_points`; `manualPointAdjustment`→`manual_point_adjustment`; `createdAt`→`created_at`. Exclude `hasPassword` and `passwordData`. |
| `deletedMembers/{id}` | `public.deleted_members` | `archive_id` = source doc ID; preserve original member ID separately; `deletedAt`→`deleted_at`; store full non-secret snapshot in `member_snapshot`. Never merge archive cycles. |
| `submissions/{id}` | `public.submissions` | `id` = source doc ID; preserve `studentName`, `studentId`, `studentEmail`, `category`, `activityType`, `hours`, `points`, `date`, `assignedTo`, `status`, `timestamp`, `comments`, `officerNotes`, `isArchivedFromQueue`. Keep all statuses. Link `member_id` only on a unique verified match; otherwise null and `member_link_status` = `unmatched` or `conflict`. |
| `meetingPointAwards/{id}` | `public.meeting_point_awards` | Preserve source ID, original `memberId` reference, `meetingName`, `points`, `awardedBy`, `timestamp`. Do not discard missing/archived member references. |
| `oldTranscriptEntries/{id}` | `public.old_transcript_entries` | Preserve source ID, `memberId`, `studentId`, `studentName`, `sourceYear`, `category`, `points`, `notes`, `importedAt`, `status`, `matchedBy`. Review invalid/ambiguous match metadata rather than silently changing it. |
| `events/{id}` | `public.events` | Preserve source ID, `name`, `type`→`activity_type`, `description`, `defaultHoursRate`→`default_hours_rate`. |
| `officers/{id}` | `public.officer_contacts` | Map email, name→display_name, title. Contact list only; never creates `private.user_roles`. |
| `config/main` | `public.app_settings` | Map `pointCap`, `hoursRate`, `betaHoursTarget`, `nonBetaHoursTarget`, `clubName`, `academicYear`, `schoolName`. Explicitly omit `officerCode`. |
| `auditLogs/{id}` | `public.audit_logs` | Preserve source ID, action, target, details, timestamp→occurred_at. |
| `publicDirectory/{grade}` and `_metadata` | comparison manifest only, then rebuild `public.directory_entries` | Keep the source projection snapshot/counts for comparison. Rebuild minimized directory from verified active members; do not import potentially stale student IDs/emails into the public projection. |
| `appMigrations/{id}` | `private.legacy_migration_markers` | Preserve source ID and marker payload privately. Do not execute marker contents. |

## Proof image handling

- A `proofUrl` beginning with `data:` is decoded locally and validated as an allowed image type.
- Upload to the private `beta-submission-proof` bucket under a stable path derived from the submission source ID, never a student name or student ID.
- Store object path, MIME type, byte length, and SHA-256 in the submission row.
- Compare source decoded bytes with downloaded destination bytes after upload.
- If the proof data is absent, malformed, unsupported, or exceeds the configured bucket limit, keep the submission record and create a review finding; do not silently drop or replace the proof.
- Browser IndexedDB is local-only and cannot be assumed to contain every user's evidence.

## Point and hour reconciliation

- Do not recompute or overwrite imported `total_points` during initial transfer. First preserve stored totals and manual adjustments as source snapshots.
- Reconcile totals against the source app's established calculation rules, including approved submission points and meeting awards, and document any historical discrepancy.
- Preserve zero-hour records and point-only officer entries.
- Preserve Beta/Non-Beta activity classification and do not confuse the 40-point cap / 5+35 point split with the 5+35 hour targets.
- No automated approval, rejection, or point-award action is permitted during import.

## Import acceptance criteria

- Source count = target count for each mapped collection, with explicitly documented derived projections and excluded secret fields.
- Every source document ID appears exactly once in the private manifest.
- Every source document has a stable canonical SHA-256 and a final status (verified, review, or policy-excluded).
- Second identical run creates zero new rows and changes zero verified row hashes.
- Pending, Approved, and Rejected counts match exactly.
- All archive snapshots, transcripts, awards, audit logs, events, config, and migration markers reconcile.
- Unmatched/conflicting references are preserved and separately counted.
- Proof image file count, bytes, MIME types, and SHA-256 match.
- All discrepancies block cutover until reviewed.
