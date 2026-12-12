# Supabase migration preflight

This is a **local-only validation step**, not an importer. It does not connect to Firebase or Supabase, create accounts, upload files, or modify either database.

## Export format

Keep the Firebase export in a private local folder that is not inside the Git repository. Do not commit it, attach it to a public issue, or paste student records into chat.

Create one JSON file for each source collection:

- members.json
- deletedMembers.json
- submissions.json
- meetingPointAwards.json
- oldTranscriptEntries.json
- events.json
- officers.json
- config.json
- auditLogs.json
- publicDirectory.json
- appMigrations.json

Each file may be either:
- an array of `{ "id": "document-id", "data": { ...document fields... } }`; or
- an object keyed by document ID, with document fields as each value.

The source IDs are retained in the deterministic manifest. The tool reports collection counts, pending submissions, embedded proof-data presence, unmatched member references, duplicate IDs, invalid submission statuses, and legacy credential-like fields. It does not print document payloads.

## Run

```sh
node scripts/supabase-migration-preflight.mjs --self-test
node scripts/supabase-migration-preflight.mjs /absolute/path/to/private-export
```

Run the preflight twice against the same unchanged export. The `manifestSha256` must match. A changed hash means the source changed or the input normalization changed and must be investigated before import.

## Important limits

- A successful preflight is not proof that data has been imported.
- This script does not perform the two full database import tests.
- Unmatched references are preserved for review; never auto-link records by name.
- Pending, Approved, and Rejected submissions all remain in scope.
- Embedded proof data still requires a separate private Storage transfer and checksum verification.
- Legacy password hashes, shared officer codes, and tokens must not become application fields or Supabase Auth credentials. Use a fresh, approved authentication enrollment process.
- Real student records must not be uploaded until the school-approved data-handling and account-ownership arrangement is confirmed.
- Firebase remains the source of truth until a separately reviewed cutover.
