# Zero-Risk Migration Guide: Firebase → Supabase

Your live website is **still running on Firebase (`compact-plexus-clcf1`)** and nothing has been deleted or switched yet. Follow these steps in order so **zero student records or photos are ever lost**.

## Step 1: Create your free Supabase project
1. Go to [supabase.com](https://supabase.com) and create a free project (pick a region close to Georgia, e.g., `us-east-1`).
2. In your new Supabase dashboard, open **SQL Editor → New Query**, paste the contents of `supabase/schema.sql`, and click **Run**. This creates all 9 tables and the `submission-proofs` photo storage bucket.

## Step 2: Take a read-only backup of Firebase
When your Firebase quota is available (after midnight Pacific), run this on your computer inside the repo folder:

```bash
CONFIRM_BACKUP=compact-plexus-clcf1 npx tsx scripts/export-firebase-backup.ts
```

This **only reads** from Firebase and saves a private backup file in `backups/firebase-backup-XXXX.json` (which is ignored by `.gitignore` so student info is **never** committed to GitHub). Keep a copy of this file somewhere safe.

## Step 3: Import into Supabase & verify counts
From Supabase **Settings → API**, grab your **Project URL** and **`service_role` key** (keep the `service_role` key strictly private—never paste it in chat or frontend code), then run:

```bash
SUPABASE_URL=https://YOUR_PROJECT.supabase.co \
SUPABASE_SERVICE_ROLE_KEY=YOUR_PRIVATE_SERVICE_ROLE_KEY \
npx tsx scripts/import-to-supabase.ts backups/firebase-backup-XXXX.json
```

The script automatically:
- Moves every inline base64 proof photo into Supabase **Storage** (`submission-proofs`) so future page loads stay tiny and don't burn egress.
- Upserts every student, submission, award, legacy transcript, event, officer, archived member, and audit log (safe to re-run—never creates duplicates).
- Prints a side-by-side **Verification Report** comparing every table count against your Firebase backup.

## Step 4: Switch the website over (only after Step 3 prints `SUCCESS`)
Share your **Supabase Project URL** (`https://YOUR_PROJECT.supabase.co`) and **publishable/anon key** (NOT the `service_role` key!) once your backup & import report shows all `OK`, and we'll wire the frontend to Supabase with proper access rules.

## Step 5: Keep Firebase as your safety net
Leave `compact-plexus-clcf1` untouched for at least 2–4 weeks after switching, and keep the local backup JSON file safe.
