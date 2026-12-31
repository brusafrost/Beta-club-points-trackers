-- Beta Club Points Tracker — Supabase (PostgreSQL) Schema
-- Paste and run this once in: Supabase Dashboard -> SQL Editor -> New Query
--
-- Important design notes:
-- * Text/metadata rows live in compact Postgres tables.
-- * Verification photos live in the `submission-proofs` Storage bucket
--   (never inside table rows), keeping egress and database size tiny.
-- * Every migration write is idempotent so importing twice never duplicates data.

-- Ensure isolated migration schema exists
create schema if not exists beta_firebase_import;

-- 1. Chapter configuration (single row with id = 'main')
create table if not exists beta_firebase_import.app_config (
  id text primary key default 'main',
  point_cap double precision not null default 40,
  hours_rate double precision not null default 1,
  beta_hours_target double precision not null default 5,
  non_beta_hours_target double precision not null default 35,
  officer_code text not null default '',
  club_name text not null default 'High School Beta Club',
  academic_year text not null default '2026-2027',
  school_name text not null default 'Grayson High School',
  updated_at timestamptz not null default now()
);

-- 2. Active chapter members
create table if not exists beta_firebase_import.members (
  id text primary key,
  first_name text not null default '',
  last_name text not null default '',
  name text not null default '',
  email text not null default '',
  total_points double precision not null default 0,
  manual_point_adjustment double precision,
  grade_level integer,
  student_id text,
  has_password boolean default false,
  password_data text,
  created_at text,
  updated_at timestamptz not null default now()
);

create index if not exists idx_members_student_id on beta_firebase_import.members (student_id);
create index if not exists idx_members_email_lower on beta_firebase_import.members (lower(email));
create index if not exists idx_members_name on beta_firebase_import.members (name);
create index if not exists idx_members_grade on beta_firebase_import.members (grade_level);

-- 3. Service hour & bonus submissions (NO inline base64 photos stored here)
create table if not exists beta_firebase_import.submissions (
  id text primary key,
  student_name text not null default '',
  student_id text,
  student_email text not null default '',
  category text not null default '',
  activity_type text check (activity_type is null or activity_type in ('BETA', 'NONBETA')),
  hours double precision not null default 0,
  points double precision not null default 0,
  date text not null default '',
  assigned_to text not null default 'Officer',
  proof_path text not null default '',
  has_proof boolean not null default false,
  status text not null default 'Pending' check (status in ('Pending', 'Approved', 'Rejected')),
  timestamp text not null,
  comments text,
  officer_notes text,
  is_archived_from_queue boolean not null default false,
  member_id text,
  member_match_status text not null default 'unmatched' check (member_match_status in ('matched_student_id', 'matched_email', 'matched_name', 'unmatched', 'ambiguous')),
  updated_at timestamptz not null default now()
);

create index if not exists idx_submissions_status on beta_firebase_import.submissions (status);
create index if not exists idx_submissions_student_id on beta_firebase_import.submissions (student_id);
create index if not exists idx_submissions_student_email_lower on beta_firebase_import.submissions (lower(student_email));
create index if not exists idx_submissions_timestamp_desc on beta_firebase_import.submissions (timestamp desc);
create index if not exists idx_submissions_member_id on beta_firebase_import.submissions (member_id);

-- 4. Bulk meeting point awards
create table if not exists beta_firebase_import.meeting_point_awards (
  id text primary key,
  member_id text not null,
  meeting_name text not null,
  points double precision not null default 1,
  awarded_by text not null default 'Chapter officer',
  timestamp text not null
);

create index if not exists idx_meeting_awards_member_id on beta_firebase_import.meeting_point_awards (member_id);
create index if not exists idx_meeting_awards_timestamp_desc on beta_firebase_import.meeting_point_awards (timestamp desc);

-- 5. Legacy / prior-year transcript entries
create table if not exists beta_firebase_import.old_transcript_entries (
  id text primary key,
  member_id text,
  student_id text,
  student_name text not null default '',
  source_year text not null default '',
  category text not null default '',
  points double precision not null default 0,
  notes text,
  imported_at text not null,
  status text not null default 'matched' check (status in ('matched', 'review')),
  matched_by text not null default 'studentId' check (matched_by in ('studentId', 'manual', 'name'))
);

create index if not exists idx_old_transcripts_member_id on beta_firebase_import.old_transcript_entries (member_id);
create index if not exists idx_old_transcripts_imported_desc on beta_firebase_import.old_transcript_entries (imported_at desc);

-- 6. Official event categories
create table if not exists beta_firebase_import.events (
  id text primary key,
  name text not null,
  type text not null check (type in ('BETA', 'NONBETA')),
  description text not null default '',
  default_hours_rate double precision
);

create index if not exists idx_events_name on beta_firebase_import.events (name);

-- 7. Officer directory
create table if not exists beta_firebase_import.officers (
  email text primary key,
  name text not null default '',
  title text
);

-- 8. Archived / deleted members (kept intact for restores)
create table if not exists beta_firebase_import.deleted_members (
  archive_id text primary key,
  id text not null,
  first_name text not null default '',
  last_name text not null default '',
  name text not null default '',
  email text not null default '',
  total_points double precision not null default 0,
  manual_point_adjustment double precision,
  grade_level integer,
  student_id text,
  has_password boolean default false,
  password_data text,
  created_at text,
  deleted_at text not null
);

create index if not exists idx_deleted_members_deleted_desc on beta_firebase_import.deleted_members (deleted_at desc);

-- 9. Officer audit logs
create table if not exists beta_firebase_import.audit_logs (
  id text primary key,
  action text not null default '',
  target text not null default '',
  details text not null default '',
  timestamp text not null
);

create index if not exists idx_audit_logs_timestamp_desc on beta_firebase_import.audit_logs (timestamp desc);

-- 10. Operational Firebase migration metadata (preserved for audit; not used as app data)
create table if not exists beta_firebase_import.app_migrations (
  id text primary key,
  document jsonb not null default '{}'::jsonb
);

-- 11. Public directory projection (grade buckets and metadata)
create table if not exists beta_firebase_import.public_directory (
  id text primary key,
  document jsonb not null default '{}'::jsonb
);

-- 12. Storage bucket for detached proof images (private by default)
insert into storage.buckets (id, name, public)
values ('submission-proofs', 'submission-proofs', false)
on conflict (id) do nothing;

-- Security reminder:
-- Enable Row Level Security (RLS) on every table before connecting a public
-- browser client. During the initial data import, the server-side import script
-- uses your secret service_role key (never put service_role in frontend code
-- or GitHub).
alter table beta_firebase_import.app_config enable row level security;
alter table beta_firebase_import.members enable row level security;
alter table beta_firebase_import.submissions enable row level security;
alter table beta_firebase_import.meeting_point_awards enable row level security;
alter table beta_firebase_import.old_transcript_entries enable row level security;
alter table beta_firebase_import.events enable row level security;
alter table beta_firebase_import.officers enable row level security;
alter table beta_firebase_import.deleted_members enable row level security;
alter table beta_firebase_import.audit_logs enable row level security;

alter table beta_firebase_import.app_migrations enable row level security;
alter table beta_firebase_import.public_directory enable row level security;

-- Least-privilege schema grants: anon/authenticated get NO direct table access.
-- All browser reads and writes flow through SECURITY DEFINER RPCs in supabase/security-and-rpcs.sql.
revoke all on all tables in schema beta_firebase_import from anon, authenticated;
alter default privileges for role postgres in schema beta_firebase_import
  revoke all on tables from anon, authenticated;
grant usage on schema beta_firebase_import to anon, authenticated, service_role;
grant all on all tables in schema beta_firebase_import to service_role;
alter default privileges for role postgres in schema beta_firebase_import
  grant all on tables to service_role;

