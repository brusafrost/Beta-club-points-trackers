# Beta Club Service Points & Hours Tracker

A web portal for High School National Beta Club chapters. Students can log volunteer service hours and track progress; chapter officers/advisors can review submissions, manage rosters, and export transcripts. Read the security and Firestore usage notes before deploying this client-side application with real student data.

---

## Key Features

- **Student Portal**:
  - Student ID-based Member Registration and Sign In.
  - Real-time progress bar toward the fixed 40-point chapter cap.
  - Volunteer slip submission with activity category selection and proof image upload.
  - Interactive service history transcript with individual CSV export.
  - Officer inquiry messaging thread for questions regarding pending or adjusted submissions.

- **Officer & Advisor Portal**:
  - Officer dashboard passcode prompt (client-side check; see the security note below).
  - One-click **Batch Approve All** or individual slip verification with proof modal inspection.
  - Point override and discretionary bonus point adjustment tools.
  - Complete chapter roster management with multi-field search and status filters (Cap Met, In Progress, Near Cap, Zero Hours).
  - Bulk roster import (CSV, tab-delimited sheets, or name lists).
  - Bulk meeting point awards by student ID, with a reviewable recipient list and Beta-specific master-category totals.
  - Bulk officer point entries from tab-separated or quoted CSV rows, classified as Beta-specific and reflected in student history and progress bars.
  - Audit-ready matrix cross-tabulation and CSV chapter exports.
  - Custom category configuration and hour multipliers; the chapter point cap is fixed at 40.

---

## Student Account Sign-In

Students sign in with their 9- or 10-digit student ID. Student IDs are identifiers, not verified credentials: password authentication and password resets are not implemented. Do not treat this sign-in flow as account security.

Registration checks the roster and transactionally creates a profile whose Firestore document ID is the student ID. Concurrent registrations for that ID cannot overwrite the winning profile. Sign-in queries for that ID and reports an error if multiple profiles already match.

### Resolving Existing Duplicate Profiles

When sign-in reports multiple profiles, an officer should review every active roster entry with that student ID and compare its submission history before taking action. Keep the profile with the verified hours/points. Remove only confirmed-empty duplicates through the roster; removal archives the profile and deletes all submissions linked to it. The archived profile can be restored from **Officer Portal → Deleted Members**, but deleted submissions are not restored by that action. Verify the retained student's history after cleanup, then have the student sign in again.

### Firestore Usage and Security

**App Check rollout for quota-abuse mitigation**

The web client now supports Firebase App Check with reCAPTCHA Enterprise. It sends App Check tokens only when `VITE_FIREBASE_APPCHECK_RECAPTCHA_ENTERPRISE_SITE_KEY` is configured at build time. To enable it for the GitHub Pages site:

1. In Google Cloud, create a score-based reCAPTCHA Enterprise web key for `brusafrost.github.io`. The supported production host is GitHub Pages; do not add unused hosting domains or `localhost` to the production key.
2. In Firebase Console → **Security → App Check**, register this Firebase web app with that reCAPTCHA Enterprise key.
3. In GitHub → repository **Settings → Secrets and variables → Actions → Variables**, add the public repository variable `FIREBASE_APPCHECK_RECAPTCHA_ENTERPRISE_SITE_KEY` with the site's key. The site key is designed to be public; never put a reCAPTCHA secret key in frontend code.
4. Deploy the updated site, then inspect the Cloud Firestore App Check request metrics. Only after legitimate site traffic is verified should you enable **Enforce** for Cloud Firestore in App Check. Enabling enforcement rejects requests without a valid App Check attestation, so enabling it before the updated site is deployed can break student and officer access.
5. Keep monitoring the metrics after enforcement. App Check helps block requests from unverified clients, but it does not authenticate a student or officer and is not a replacement for Firebase Authentication and least-privilege Firestore rules.

**Temporary collection-read cap:** `firestore.rules` now separates direct document reads (`get`) from collection queries (`list`). Every collection query must include an explicit limit of 25 documents or fewer; unbounded or oversized collection queries are denied. The active app queries already comply, and the one-time public-directory rebuild was reduced to 25 documents per page. This stops a single request from scanning a whole collection, but it does not cap the number of separate requests and it still permits unauthenticated direct document reads and writes. Publish these rules in Firebase Console → **Firestore Database → Rules**; the GitHub Pages workflow does not publish Firestore rules. The `firestore.rules.auth-draft` is still not safe to publish because the app has no Firebase Authentication or trusted role/student claims.

- Student/officer sign-in does not write to Firestore. A successful new student registration writes one member document; a duplicate registration is rejected without creating or replacing a profile.
- Opening the app without a previously submitted login performs no Firestore read. After sign-in, students load bounded pages of only their own submissions, meeting awards, and previous-year transcript entries. The first page for each history collection loads after login; subsequent pages are automatically fetched by a scroll sentinel as the student approaches the end of the history list. No full history scan runs at login, and the dashboard withholds aggregate hours/category totals and full transcript export until every history page has loaded. The stored member point total remains the authoritative headline balance; previous-year entries are displayed in history and do not get added to that balance a second time. Student history page requests are limited to ten documents per collection per scroll; each requested page grants a matching 30-unit client-budget extension. Student sessions start at 40 units and officer sessions at 500 units, enough for loading 100 pending submissions and roster members plus one 100-submission approval batch under normal transaction behavior. Each student submission is one Firestore write and does not consume that local read budget, so 20–30 daily submissions do not require raising it; sign-in and history reads are still billed separately. These are local per-tab safeguards, not daily or Firestore billing limits. Officers can explicitly reset their tab budget from the quota warning to continue a manual task. Development/test tracing and ten-minute `sessionStorage` caches are enabled. Officer roster, queue, and admin requests remain paginated and capped at 25.
- The read-only student roster uses five compact `publicDirectory` grade summary documents (grades 9-12 plus other), so a full 300-member directory costs five document reads. It contains only member document ID, display name, grade, and stored points. Member/profile/point operations update the touched grade summaries in the same Firestore transaction; an absent or malformed projection blocks the affected write with an explicit error rather than silently making the roster stale.
- A production directory backfill is required before deploying this read model. Pause officer writes, confirm the frontend project `compact-plexus-clcf1` and configured database, then run `CONFIRM_PUBLIC_DIRECTORY_REBUILD=compact-plexus-clcf1 npm run rebuild:public-directory` once. The command reads the member collection in ordered pages of 25, checks every projected document is below 900 KB, atomically writes five summaries plus a completion marker, verifies the summaries, and emits only counts/sizes. A completed marker makes subsequent invocations no-ops. It never runs during student login. Keep officer writes paused until the new app is deployed and verified, then resume writes so every subsequent member update also synchronizes its summary. If a grade partition exceeds the safe size limit, the command aborts without writing and requires an expanded partition design.
- Firestore IndexedDB persistence remains enabled where supported. The ten-minute application cache can serve a same-tab reload without issuing an application query; Firestore's own cache does not guarantee that an online server query is free of billed reads. Neither cache nor client-side budget checks are security controls.
- Point totals are maintained from the already-loaded member total and point changes; approvals and awards do not rescan a member's complete approved-submission history. The 40-point total is split into a 5-point Beta-specific bucket and a 35-point Non-Beta bucket. Points above either bucket's allocation transfer to the other bucket, up to the overall 40-point cap. This point split is separate from the 5 Beta-specific / 35 Non-Beta volunteer-hour requirements. The public directory projection is updated atomically by registration, profile/grade edits, point edits, submission approval/rejection/batch approval, bonus and meeting awards, roster import, removal, and restore paths. The legacy manual migration is no longer started automatically and now advances through bounded pages when explicitly run.
- A client trace reports the source function, collection, maximum, returned-document count, cache source, and client budget units. These units are an application-side guard, not Firestore billed reads or a billing ledger; SDK/transaction retries, index-entry billing, and Firebase-side activity require Console metrics for exact billing.
- Check Firebase Console usage and the project's plan to identify whether reads or writes are actually being exhausted; do not assume a reported “60k” limit is specifically a write limit. Firestore reads, writes, and deletes have separate usage metrics; listener reads appear as reads.
- **Quota incident security blocker:** the temporary rules cap collection queries at 25 documents per request, but they still permit unauthenticated direct document reads and all writes. Student-ID lookup and the officer passcode are client-side checks, not Firebase Authentication. Anyone can repeat bounded queries, retrieve known document IDs, or write directly; the client-side 40-read student and 500-read officer budgets are not server-enforced. App Check enforcement is the next mitigation for unverified clients. A complete authorization fix still requires migrating to Firebase Auth and trusted `studentId`/`role` claims; do not publish `firestore.rules.auth-draft` until that migration is complete.
- The frontend Firebase config and Firebase CLI now point to project `compact-plexus-clcf1`; `firebase.json` explicitly targets database `ai-studio-betaclubpointstr-5acfd9f5-9724-4468-8b13-1f8bc6d3f860`. This configuration does not establish that the database contains the production records, and no Firebase deployment was performed.
- **Safe rules rollout:** (1) Back up current rules and prepare a trusted server/Admin SDK process to provision Auth accounts and set immutable `studentId` or officer `role` custom claims. (2) Update the app to authenticate with Firebase Auth; route student registration and privileged roster/config/approval writes through that trusted process. (3) Migrate records and queries to UID/claim-scoped fields. (4) Test every workflow against the draft in the Firestore Emulator and a staging project, including registration, login, submissions, approvals, exports, archives, and imports. (5) In Firebase Console, open **Firestore Database → Rules**, paste the reviewed draft, use the Rules Playground/Simulator and staging smoke tests, then publish only after the Auth-integrated app is deployed. Keep a rollback copy of the prior rules. App Check may reduce automated abuse but does not replace Authentication or rules.
- Password changes/resets are unavailable because Firebase Authentication is not integrated. The app must not claim that a student password was set or changed.

---

## Bulk Meeting Point Awards

1. Sign in as an officer and open **Tools**.
2. Enter a unique label for the meeting. Include the date if meeting names may repeat.
3. Paste the student ID column from the Google Form responses. IDs can be separated by lines, tabs, commas, semicolons, or spaces; a `Student ID` or `Student Number` header is ignored.
4. Review matched students and the counts for IDs not found, ambiguous matches, invalid values, and duplicates. Matched students are selected by default; uncheck anyone who should not receive a point.
5. Choose **Award 1 Point to Selected** and confirm the recipient count.

The award updates only selected students' point totals and manual point adjustments. Each selected student gets an individual credit record in their student history showing the meeting label, one-point amount, date, and that the chapter officer awarded it directly to them. Meeting credits count toward the Beta-specific point bar, but do not create a student event or add volunteer hours. The officer audit log records the meeting label and award count, not student names. You can rerun the same meeting label to award missed students; students who already have an individual receipt are skipped, so they cannot receive the same meeting point twice. Older awards made before individual receipts were available are blocked from retry until an officer reviews the old records.

For **Bulk Point Entries With Student History**, paste one row per student in `student ID, points, event, optional note` format. Tab-separated rows copied from a spreadsheet and quoted CSV event names are supported. Event names are subcategories, not new shared event-catalog entries; manual point entries are classified under the Beta-specific master category. Invalid or failed rows remain in the text box for correction; successfully saved rows are removed.

Students and officer transcript views show Beta-specific and Non-Beta point bars, plus separate approved-hour requirement bars. The 5-hour Beta-specific and 35-hour Non-Beta requirements must each be met independently; earning 40 or more Non-Beta hours does not replace the Beta-specific requirement. Manual point awards count as points only; they do not count as volunteer hours toward the 5-hour Beta-specific requirement.

To verify Firestore behavior without touching production data, run `npm run test:firestore-query-cap`, `npm run test:bulk-award`, `npm run test:student-account`, and `npm run test:student-history-directory`. These use the local Firestore Emulator; the directory test creates 300 members and validates bounded reads, history paging, carryover totals, privacy projection, synchronization, and corruption-safe rebuild idempotency. These require Java. `npm run test:student-history-browser` launches Chromium to verify automatic scroll pagination, append/deduplication, completion, and error handling; install its browser runtime with `npx playwright install chromium` and `npx playwright install-deps chromium` as needed.

---

## Beta and Non-Beta Service Hours

The chapter defaults are **5 approved Beta-specific hours** and **35 approved Non-Beta hours**, tracked separately from the annual points cap. Students submit an activity and hours but do not choose which requirement receives the credit. Officers assign the type when reviewing the submission; the official category type is preselected when available, and unlisted categories require an officer choice.

Student-created activity names remain submission records, not shared events. Their names stay in that student's personal history and are hidden from student-facing roster matrices. Officers can review them in **Officer Portal → Tools** and promote a category to an official Beta or Non-Beta choice for future submissions. Officers can edit or delete official categories; approved history keeps its existing type and points when a category changes or is removed. Batch approval handles categories with a known official type and leaves unclassified service submissions pending for officer review.

---

## Local Development & Setup

### Prerequisites
- [Node.js](https://nodejs.org/) (version 18 or higher)
- [npm](https://www.npmjs.com/) or [yarn](https://yarnpkg.com/) or [bun](https://bun.sh/)

### 1. Clone & Install
```bash
git clone https://github.com/YOUR_USERNAME/beta-points-tracker.git
cd beta-points-tracker
npm install
```

### 2. Start Local Development Server
```bash
npm run dev
```
Open your browser and navigate to `http://localhost:3000`.

### 3. Build for Production
```bash
npm run build
```
The compiled, production-ready static files will be generated in the `dist/` directory.

---

## Deployment

The only supported deployment target is [GitHub Pages](https://brusafrost.github.io/Beta-club-points-trackers/). Hosting does not secure Firestore. Review the [Firestore usage and security notes](#firestore-usage-and-security) before using real student data.

Push to `main` to run the included [`deploy.yml`](./.github/workflows/deploy.yml) workflow, or trigger it manually from the repository's **Actions** tab. It builds the app from `index.html` and `src/main.tsx` and deploys to the URL above. The old custom-domain file is removed so this project uses the GitHub Pages URL only.

---

## Technology Stack
- **Framework**: React 19 + TypeScript + Vite 6
- **Styling**: Tailwind CSS v4
- **Icons**: Lucide React
- **Database**: Firebase Cloud Firestore
- **Browser storage**: LocalStorage for the client session; IndexedDB for offline photo slip caching
- **Authentication**: Student ID lookup and client-side officer passcode only; Firebase Authentication is not configured


## Firebase to Supabase migration (safe, isolated import)

The migration destination is the private-purpose schema `beta_firebase_import`; it does not overwrite the existing `public` tables.

1. In Supabase Dashboard, open **Project Settings → API → Exposed schemas** (Data API settings) and add `beta_firebase_import`. The import script uses PostgREST `Content-Profile` / `Accept-Profile` headers to address that schema.
2. Keep RLS enabled on every table. No anon/authenticated policies are created. The importer must run only on a trusted local machine with the Supabase service-role key in an environment variable; never commit the key or put it in browser code.
3. Create a complete Firebase backup first. The exporter is read-only and includes members, submissions, meeting awards, old transcript entries, events, officers, deleted members, audit logs, appMigrations, publicDirectory, config/main, and detached submission proofs. It saves a checkpoint if Firestore quota is exhausted; do not import a checkpoint or partial export.
4. Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and optionally `SUPABASE_DB_SCHEMA=beta_firebase_import`, then run the importer with the completed backup file. The importer preflights all eleven tables and confirms the proof bucket is private before writing.
5. The importer preserves Firebase document IDs, reports exact table counts and aggregate totals, validates meeting-award references, stores historical unmatched transcript rows without inventing a member link, and links submissions only when student ID, email, or unique name gives one unambiguous roster match. Ambiguous/unmatched submissions remain explicitly marked for review.
6. Do not switch the live website until the report is fully successful and all unmatched/ambiguous submissions and proof exceptions have been reviewed.

The script is idempotent for repeated upserts, but it does not delete target rows. A target count greater than the source count is a failed verification, not a reason to delete records automatically.
