# Zero-Risk Migration Guide: Firebase → Supabase

Your live website is **still running on Firebase (`compact-plexus-clcf1`)** and nothing has been deleted or switched yet. Follow these steps in order so **zero student records or photos are ever lost**.

## Step 1: Prepare your isolated Supabase schema
1. Open your Supabase dashboard (**Beta storge and systems**, `https://rejxiofsctfggcealrfm.supabase.co`).
2. Open **SQL Editor → New Query**, paste the contents of `supabase/schema.sql`, and click **Run**. This creates the isolated `beta_firebase_import` schema, all 11 tables, RLS enabled on every table, and the private `submission-proofs` Storage bucket (`public = false`) without touching your `public` tables.
3. Open **Project Settings → API → Exposed schemas** (Data API settings) and add `beta_firebase_import`.

## Step 2: Take a read-only backup of Firebase
Run this on your computer (or inside your connected coding tool with access to both repos and secrets) from inside the repo folder:

```bash
CONFIRM_BACKUP=compact-plexus-clcf1 npx tsx scripts/export-firebase-backup.ts
```

- This **only reads** from Firebase and saves a private backup file in `backups/firebase-backup-XXXX.json` (ignored by `.gitignore` so student info is **never** committed to GitHub).
- If Firebase's daily read quota pauses the export mid-run, it saves a checkpoint at `backups/firebase-backup-checkpoint.json`. After midnight Pacific, resume with:

```bash
CONFIRM_BACKUP=compact-plexus-clcf1 RESUME_BACKUP=1 npx tsx scripts/export-firebase-backup.ts
```

Keep a safe copy of the final `firebase-backup-XXXX.json` file. Never import the checkpoint file.

## Step 3: Import into Supabase & verify exact counts and sums
From Supabase **Settings → API**, grab your **Project URL** and **`service_role` key** (keep the `service_role` key strictly private—never paste it in chat or frontend code), then run:

```bash
SUPABASE_URL=https://rejxiofsctfggcealrfm.supabase.co \
SUPABASE_SERVICE_ROLE_KEY=YOUR_PRIVATE_SERVICE_ROLE_KEY \
SUPABASE_DB_SCHEMA=beta_firebase_import \
npx tsx scripts/import-to-supabase.ts backups/firebase-backup-XXXX.json
```

The script automatically:
- Preflights all 11 tables in `beta_firebase_import` and verifies the `submission-proofs` Storage bucket is private before writing.
- Refuses partial/checkpoint backups, missing proof images, or broken `meetingPointAwards.memberId` links before writing any rows.
- Uploads every inline base64 or detached proof photo into the private `submission-proofs` Storage bucket so future page loads stay tiny.
- Upserts every record idempotently (safe to re-run—never creates duplicates or deletes rows).
- Prints a side-by-side **Verification Report** checking exact equality for all 11 table counts, `members.total_points`, and `submissions.hours`, plus any `ambiguous` or `unmatched` submission links for review.

## Step 4: Switch the website over (only after Step 3 prints `SUCCESS`)
Share your **Supabase Project URL** and **publishable/`anon` key** (NOT the `service_role` key!) once your import report shows all `OK`. Before exposing the browser app, configure least-privilege RLS policies and keep `app_config.officer_code` and `members.password_data` private.

## Step 5: Keep Firebase as your safety net
Leave `compact-plexus-clcf1` untouched for at least 2–4 weeks after switching, and keep the local backup JSON file safe.
