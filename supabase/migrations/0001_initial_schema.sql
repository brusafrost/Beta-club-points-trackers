-- Beta Club tracker: Supabase schema and RLS draft.
-- PLANNING ONLY. Apply only to a new Supabase staging project after school approval.
-- All writes are intentionally withheld from browser roles. The application must use
-- authenticated Edge Functions / trusted server endpoints for privileged mutations.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated;

create type public.beta_role as enum ('officer', 'admin');
create type public.service_activity_type as enum ('BETA', 'NONBETA');
create type public.submission_status as enum ('Pending', 'Approved', 'Rejected');
create type public.transcript_match_status as enum ('matched', 'review');
create type public.transcript_match_method as enum ('studentId', 'manual', 'name');
create type public.submission_link_status as enum ('unreviewed', 'linked', 'conflict', 'unmatched');

-- Private authorization data: provision rows only from a trusted admin process.
create table private.user_roles (
  user_id uuid not null references auth.users(id) on delete cascade,
  role public.beta_role not null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null,
  primary key (user_id, role)
);

create table private.member_auth_links (
  user_id uuid primary key references auth.users(id) on delete cascade,
  member_id text not null unique,
  created_at timestamptz not null default now()
);

-- Per-source-document hashes support a record-by-record reconciliation without
-- placing student payloads in the manifest. Source document IDs remain private.
create table private.source_document_manifest (
  source_collection text not null,
  source_document_id text not null,
  source_sha256 text not null,
  target_table text,
  target_document_id text,
  mapping_status text not null check (
    mapping_status in ('pending', 'imported', 'verified', 'review', 'excluded_by_policy')
  ),
  notes text,
  primary key (source_collection, source_document_id)
);

-- Preserve the legacy appMigrations collection as data/metadata only. These markers
-- must never cause old Firebase migration scripts to execute on Supabase.
create table private.legacy_migration_markers (
  source_document_id text primary key,
  source_payload jsonb not null,
  imported_at timestamptz not null default now()
);

-- Internal tables are not exposed to browser roles. RLS is defense in depth;
-- access is reserved for trusted migration/server processes.
alter table private.user_roles enable row level security;
alter table private.member_auth_links enable row level security;
alter table private.migration_runs enable row level security;
alter table private.source_document_manifest enable row level security;
alter table private.legacy_migration_markers enable row level security;

revoke all on all tables in schema private from public, anon, authenticated;
alter default privileges in schema private
  revoke all on tables from public, anon, authenticated;

create or replace function private.is_officer()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.user_roles r
    where r.user_id = auth.uid()
      and r.role in ('officer'::public.beta_role, 'admin'::public.beta_role)
  );
$$;

create or replace function private.current_member_id()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select l.member_id
  from private.member_auth_links l
  where l.user_id = auth.uid()
  limit 1;
$$;

revoke all on function private.is_officer() from public, anon;
revoke all on function private.current_member_id() from public, anon;
grant execute on function private.is_officer() to authenticated;
grant execute on function private.current_member_id() to authenticated;

-- Active profiles. Keep Firestore document IDs as text source IDs; student IDs and
-- emails are deliberately not unique because legacy duplicates/conflicts must survive.
-- Import mapping MUST exclude legacy passwordData/hasPassword and all credential-like
-- fields from extra_fields. Quarantine any old salt/hash values only in an encrypted,
-- access-restricted source archive; they are not Supabase Auth credentials.
create table public.members (
  id text primary key,
  first_name text not null default '',
  last_name text not null default '',
  display_name text not null default '',
  email text not null default '',
  student_id text,
  grade_level integer,
  total_points numeric(10,2) not null default 0,
  manual_point_adjustment numeric(10,2) not null default 0,
  created_at timestamptz,
  extra_fields jsonb not null default '{}'::jsonb,
  imported_at timestamptz not null default now()
);

create table public.deleted_members (
  archive_id text primary key,
  member_id text not null,
  deleted_at timestamptz not null,
  display_name text not null default '',
  student_id text,
  email text not null default '',
  grade_level integer,
  member_snapshot jsonb not null,
  imported_at timestamptz not null default now()
);

-- Do not assume every submission can be linked. Preserve identity snapshots and
-- separately track a reviewed relationship so conflicts are never auto-attached.
create table public.submissions (
  id text primary key,
  member_id text,
  member_link_status public.submission_link_status not null default 'unreviewed',
  student_name text not null default '',
  student_id text,
  student_email text not null default '',
  category text not null default '',
  activity_type public.service_activity_type,
  hours numeric(10,2) not null default 0,
  points numeric(10,2) not null default 0,
  service_date date,
  assigned_to text not null default 'Officer',
  status public.submission_status not null,
  submitted_at timestamptz,
  comments text,
  officer_notes text,
  is_archived_from_queue boolean not null default false,
  proof_object_path text,
  proof_mime_type text,
  proof_file_bytes bigint,
  proof_sha256 text,
  extra_fields jsonb not null default '{}'::jsonb,
  imported_at timestamptz not null default now(),
  constraint submissions_nonnegative_hours check (hours >= 0),
  constraint submissions_nonnegative_points check (points >= 0)
);
create index submissions_member_date_idx on public.submissions(member_id, submitted_at desc);
create index submissions_status_date_idx on public.submissions(status, submitted_at desc);
create index submissions_student_id_idx on public.submissions(student_id);
create index submissions_student_email_idx on public.submissions(lower(student_email));

create table public.meeting_point_awards (
  id text primary key,
  member_id text not null,
  meeting_name text not null,
  points numeric(10,2) not null,
  awarded_by text not null default '',
  awarded_at timestamptz,
  extra_fields jsonb not null default '{}'::jsonb
);
create index meeting_point_awards_member_date_idx
  on public.meeting_point_awards(member_id, awarded_at desc);

create table public.old_transcript_entries (
  id text primary key,
  member_id text,
  student_id text,
  student_name text not null default '',
  source_year text not null default '',
  category text not null default '',
  points numeric(10,2) not null default 0,
  notes text,
  imported_at_source timestamptz,
  match_status public.transcript_match_status not null,
  matched_by public.transcript_match_method not null,
  extra_fields jsonb not null default '{}'::jsonb
);
create index old_transcript_member_year_idx
  on public.old_transcript_entries(member_id, source_year);

create table public.events (
  id text primary key,
  name text not null,
  activity_type public.service_activity_type not null,
  description text not null default '',
  default_hours_rate numeric(10,2),
  extra_fields jsonb not null default '{}'::jsonb
);

-- Contact directory only. This is not a trusted role list.
create table public.officer_contacts (
  email text primary key,
  display_name text not null,
  title text,
  extra_fields jsonb not null default '{}'::jsonb
);

-- Public settings exclude the legacy shared officer code and all secret material.
create table public.app_settings (
  singleton boolean primary key default true check (singleton),
  point_cap numeric(10,2) not null default 40,
  hours_rate numeric(10,2) not null default 1,
  beta_hours_target numeric(10,2) not null default 5,
  nonbeta_hours_target numeric(10,2) not null default 35,
  club_name text not null default 'High School Beta Club',
  academic_year text not null default '',
  school_name text not null default ''
);

create table public.audit_logs (
  id text primary key,
  action text not null,
  target text not null default '',
  details text not null default '',
  occurred_at timestamptz,
  extra_fields jsonb not null default '{}'::jsonb
);

-- Read-only projection. Populate/update from verified active members using a
-- trusted function; never expose student IDs or emails through this table.
create table public.directory_entries (
  member_id text primary key,
  display_name text not null,
  grade_level integer,
  total_points numeric(10,2) not null default 0,
  updated_at timestamptz not null default now()
);
create index directory_entries_rank_idx
  on public.directory_entries(total_points desc, display_name);

-- A private ledger stores migration execution metadata, not student payloads.
create table private.migration_runs (
  id uuid primary key default gen_random_uuid(),
  source_project text not null,
  source_database text not null,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  status text not null check (status in ('planned', 'running', 'verified', 'failed')),
  manifest_sha256 text,
  notes text
);

-- Enable RLS on every exposed application table.
alter table public.members enable row level security;
alter table public.deleted_members enable row level security;
alter table public.submissions enable row level security;
alter table public.meeting_point_awards enable row level security;
alter table public.old_transcript_entries enable row level security;
alter table public.events enable row level security;
alter table public.officer_contacts enable row level security;
alter table public.app_settings enable row level security;
alter table public.audit_logs enable row level security;
alter table public.directory_entries enable row level security;

-- No anonymous access. Authenticated reads are filtered by explicit RLS policies.
revoke all on public.members, public.deleted_members, public.submissions,
  public.meeting_point_awards, public.old_transcript_entries, public.events,
  public.officer_contacts, public.app_settings, public.audit_logs,
  public.directory_entries from public, anon, authenticated;

grant select on public.members, public.deleted_members, public.submissions,
  public.meeting_point_awards, public.old_transcript_entries, public.events,
  public.officer_contacts, public.app_settings, public.audit_logs,
  public.directory_entries to authenticated;

create policy members_read_self_or_officer
  on public.members for select to authenticated
  using (id = private.current_member_id() or private.is_officer());

create policy deleted_members_read_officer
  on public.deleted_members for select to authenticated
  using (private.is_officer());

create policy submissions_read_self_or_officer
  on public.submissions for select to authenticated
  using (member_id = private.current_member_id() or private.is_officer());

create policy meeting_awards_read_self_or_officer
  on public.meeting_point_awards for select to authenticated
  using (member_id = private.current_member_id() or private.is_officer());

create policy old_transcripts_read_self_or_officer
  on public.old_transcript_entries for select to authenticated
  using ((member_id is not null and member_id = private.current_member_id()) or private.is_officer());

create policy events_read_authenticated
  on public.events for select to authenticated
  using (true);

create policy officer_contacts_read_authenticated
  on public.officer_contacts for select to authenticated
  using (true);

create policy app_settings_read_authenticated
  on public.app_settings for select to authenticated
  using (true);

create policy audit_logs_read_officer
  on public.audit_logs for select to authenticated
  using (private.is_officer());

create policy directory_read_authenticated
  on public.directory_entries for select to authenticated
  using (true);

-- No browser-role INSERT/UPDATE/DELETE policies are granted in this first draft.
-- All writes, imports, approvals, awards, archives, and role provisioning must go
-- through trusted server-side Edge Functions with validation and audit logging.

-- Private proof storage. Students can read only files for their own linked submission;
-- officers can read chapter evidence. Upload/delete is performed by a trusted function.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'beta-submission-proof',
  'beta-submission-proof',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create policy beta_proof_read_own_or_officer
  on storage.objects for select to authenticated
  using (
    bucket_id = 'beta-submission-proof'
    and (
      private.is_officer()
      or exists (
        select 1
        from public.submissions s
        where s.id = split_part(storage.objects.name, '/', 1)
          and s.member_id = private.current_member_id()
      )
    )
  );

commit;

-- Verification checklist (run after applying in a disposable staging project):
-- 1. anon cannot select any table or read proof objects.
-- 2. student A cannot read member B, B's submissions, awards, transcripts, or proof.
-- 3. a student cannot read archived profiles, audits, or private role/link tables.
-- 4. officer can read chapter data and archived profiles, but roles are never self-assigned.
-- 5. no browser role can insert/update/delete rows; all writes use validated Edge Functions.
-- 6. storage bucket remains private and allows only expected image MIME types/size.
