-- Beta Club Points Tracker — Hardened RLS, Salted Officer Passcode & RPC Layer
-- Schema: beta_firebase_import (keeps `public` completely untouched)
-- Run AFTER `supabase/schema.sql` AND AFTER importing data from `compact-plexus-clcf1`.
--
-- Security guarantees:
-- 1. Zero direct anon/authenticated table SELECT/INSERT/UPDATE/DELETE grants.
-- 2. `app_config.officer_code` and `members.password_data` are NEVER returned to browsers.
-- 3. Officer passcode is stored as a salted Blowfish hash (`pgcrypto`) and checked server-side
--    with brute-force throttling (5 failed tries -> 15 minute lockout).
-- 4. Every officer read and all 24 officer mutations validate a short-lived hashed session token.
-- 5. Private Storage bucket `submission-proofs` stays `public = false`.

create extension if not exists pgcrypto;

-- Ensure RLS is enabled on all 11 application tables.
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

-- Revoke broad direct table access from browser roles.
revoke all on all tables in schema beta_firebase_import from anon, authenticated;
grant usage on schema beta_firebase_import to anon, authenticated, service_role;
grant all on all tables in schema beta_firebase_import to service_role;

-- Internal security tables (RLS enabled, NO policies -> service_role / SECURITY DEFINER only).
create table if not exists beta_firebase_import.officer_secrets (
  id text primary key default 'main',
  officer_code_hash text not null,
  updated_at timestamptz not null default now()
);
alter table beta_firebase_import.officer_secrets enable row level security;

create table if not exists beta_firebase_import.officer_auth_attempts (
  bucket_key text primary key,
  failed_count integer not null default 0,
  window_started_at timestamptz not null default now(),
  locked_until timestamptz
);
alter table beta_firebase_import.officer_auth_attempts enable row level security;

create table if not exists beta_firebase_import.officer_sessions (
  token_hash text primary key,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
alter table beta_firebase_import.officer_sessions enable row level security;

revoke all on table beta_firebase_import.officer_secrets from anon, authenticated;
revoke all on table beta_firebase_import.officer_auth_attempts from anon, authenticated;
revoke all on table beta_firebase_import.officer_sessions from anon, authenticated;

-- Migrate imported plaintext officer_code into a salted hash ONCE if not yet hashed.
do $$
declare
  v_code text;
begin
  select officer_code into v_code from beta_firebase_import.app_config where id = 'main';
  if v_code is not null and btrim(v_code) <> '' then
    insert into beta_firebase_import.officer_secrets (id, officer_code_hash, updated_at)
    values ('main', crypt(btrim(v_code), gen_salt('bf', 10)), now())
    on conflict (id) do nothing;
    -- Clear plaintext copy so it never sits unhashed in app_config.
    update beta_firebase_import.app_config set officer_code = '' where id = 'main' and officer_code <> '';
  end if;
end $$;

-- Ensure private bucket stays private.
update storage.buckets set public = false where id = 'submission-proofs';

-- ============================================================================
-- Internal session & audit helpers
-- ============================================================================

create or replace function beta_firebase_import.assert_officer_session(p_token text)
returns void
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_hash text;
  v_valid boolean;
begin
  if p_token is null or btrim(p_token) = '' then
    raise exception 'Officer sign-in required.' using errcode = '42501';
  end if;
  v_hash := encode(digest(p_token, 'sha256'), 'hex');
  delete from beta_firebase_import.officer_sessions where expires_at < now();
  select exists (
    select 1 from beta_firebase_import.officer_sessions
    where token_hash = v_hash and expires_at > now()
  ) into v_valid;
  if not coalesce(v_valid, false) then
    raise exception 'Officer session expired or invalid. Please sign in again.' using errcode = '42501';
  end if;
end;
$$;

create or replace function beta_firebase_import.append_audit(
  p_action text,
  p_target text,
  p_details text
)
returns void
language sql
security definer
set search_path = beta_firebase_import, public
as $$
  insert into beta_firebase_import.audit_logs (id, action, target, details, timestamp)
  values (
    'audit-' || replace(gen_random_uuid()::text, '-', ''),
    coalesce(p_action, ''),
    coalesce(p_target, ''),
    coalesce(p_details, ''),
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
$$;

-- ============================================================================
-- Officer Authentication RPCs (salted hash + throttling + short-lived tokens)
-- ============================================================================

create or replace function beta_firebase_import.verify_officer_code(
  p_code text,
  p_client_key text default 'global'
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_key text := coalesce(nullif(btrim(p_client_key), ''), 'global');
  v_attempt beta_firebase_import.officer_auth_attempts%rowtype;
  v_hash text;
  v_token text;
  v_expires timestamptz;
begin
  select * into v_attempt from beta_firebase_import.officer_auth_attempts where bucket_key = v_key;
  if found and v_attempt.locked_until is not null and v_attempt.locked_until > now() then
    return jsonb_build_object(
      'success', false,
      'error', 'Too many incorrect passcode attempts. Please wait 15 minutes and try again.'
    );
  end if;

  select officer_code_hash into v_hash from beta_firebase_import.officer_secrets where id = 'main';
  if v_hash is null then
    return jsonb_build_object('success', false, 'error', 'Officer passcode has not been configured on the server.');
  end if;

  if p_code is not null and crypt(btrim(p_code), v_hash) = v_hash then
    delete from beta_firebase_import.officer_auth_attempts where bucket_key = v_key;
    delete from beta_firebase_import.officer_sessions where expires_at < now();
    v_token := encode(gen_random_bytes(32), 'hex');
    v_expires := now() + interval '8 hours';
    insert into beta_firebase_import.officer_sessions (token_hash, created_at, expires_at)
    values (encode(digest(v_token, 'sha256'), 'hex'), now(), v_expires);
    return jsonb_build_object(
      'success', true,
      'token', v_token,
      'expiresAt', v_expires
    );
  end if;

  -- Record failed attempt; reset window if older than 15 minutes; lock at 5 failures.
  if not found or v_attempt.window_started_at < now() - interval '15 minutes' then
    insert into beta_firebase_import.officer_auth_attempts (bucket_key, failed_count, window_started_at, locked_until)
    values (v_key, 1, now(), null)
    on conflict (bucket_key) do update
      set failed_count = 1, window_started_at = now(), locked_until = null;
  else
    update beta_firebase_import.officer_auth_attempts
      set failed_count = failed_count + 1,
          locked_until = case when failed_count + 1 >= 5 then now() + interval '15 minutes' else null end
      where bucket_key = v_key;
  end if;

  return jsonb_build_object('success', false, 'error', 'Invalid officer passcode.');
end;
$$;

create or replace function beta_firebase_import.revoke_officer_session(p_token text)
returns void
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
begin
  if p_token is not null and btrim(p_token) <> '' then
    delete from beta_firebase_import.officer_sessions
    where token_hash = encode(digest(p_token, 'sha256'), 'hex');
  end if;
end;
$$;

create or replace function beta_firebase_import.check_officer_session(p_token text)
returns boolean
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
begin
  if p_token is null or btrim(p_token) = '' then return false; end if;
  return exists (
    select 1 from beta_firebase_import.officer_sessions
    where token_hash = encode(digest(p_token, 'sha256'), 'hex')
      and expires_at > now()
  );
end;
$$;

-- ============================================================================
-- Public & Student-Scoped RPCs (never expose officer_code or password_data)
-- ============================================================================

create or replace function beta_firebase_import.get_public_config()
returns jsonb
language sql
security definer
set search_path = beta_firebase_import, public
as $$
  select coalesce(
    (
      select jsonb_build_object(
        'pointCap', point_cap,
        'hoursRate', hours_rate,
        'betaHoursTarget', beta_hours_target,
        'nonBetaHoursTarget', non_beta_hours_target,
        'clubName', club_name,
        'academicYear', academic_year,
        'schoolName', school_name
      )
      from beta_firebase_import.app_config where id = 'main'
    ),
    jsonb_build_object(
      'pointCap', 40,
      'hoursRate', 1,
      'betaHoursTarget', 5,
      'nonBetaHoursTarget', 35,
      'clubName', 'High School Beta Club',
      'academicYear', '2026-2027',
      'schoolName', 'Grayson High School'
    )
  );
$$;

create or replace function beta_firebase_import.get_student_events()
returns jsonb
language sql
security definer
set search_path = beta_firebase_import, public
as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', id,
        'name', name,
        'type', type,
        'description', description,
        'defaultHoursRate', default_hours_rate
      ) order by name asc
    ),
    '[]'::jsonb
  )
  from beta_firebase_import.events;
$$;

create or replace function beta_firebase_import.get_student_directory()
returns jsonb
language sql
security definer
set search_path = beta_firebase_import, public
as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', id,
        'name', name,
        'gradeLevel', grade_level,
        'totalPoints', total_points
      ) order by name asc
    ),
    '[]'::jsonb
  )
  from beta_firebase_import.members;
$$;

create or replace function beta_firebase_import.login_student(p_student_id text)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_id text := btrim(coalesce(p_student_id, ''));
  v_count integer;
  v_row beta_firebase_import.members%rowtype;
begin
  if v_id !~ '^[0-9]{9,10}$' then
    return jsonb_build_object('success', false, 'error', 'Enter a valid 9- or 10-digit student ID.');
  end if;
  select count(*) into v_count from beta_firebase_import.members where btrim(student_id) = v_id;
  if v_count = 0 then
    return jsonb_build_object('success', false, 'error', 'No Beta Club profile matches that student ID.');
  end if;
  if v_count > 1 then
    return jsonb_build_object('success', false, 'error', 'Multiple profiles share this student ID. Please contact a chapter officer.');
  end if;
  select * into v_row from beta_firebase_import.members where btrim(student_id) = v_id limit 1;
  return jsonb_build_object(
    'success', true,
    'member', jsonb_build_object(
      'id', v_row.id,
      'firstName', v_row.first_name,
      'lastName', v_row.last_name,
      'name', v_row.name,
      'email', v_row.email,
      'totalPoints', v_row.total_points,
      'manualPointAdjustment', v_row.manual_point_adjustment,
      'gradeLevel', v_row.grade_level,
      'studentId', v_row.student_id,
      'createdAt', v_row.created_at
    )
  );
end;
$$;

create or replace function beta_firebase_import.register_member(
  p_first_name text,
  p_last_name text,
  p_student_id text,
  p_email text,
  p_grade_level integer default 11
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_sid text := btrim(coalesce(p_student_id, ''));
  v_first text := btrim(coalesce(p_first_name, ''));
  v_last text := btrim(coalesce(p_last_name, ''));
  v_name text := btrim(v_first || ' ' || v_last);
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_now text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
begin
  if v_sid !~ '^[0-9]{9,10}$' then
    return jsonb_build_object('success', false, 'error', 'Student ID must be 9 or 10 digits.');
  end if;
  if v_first = '' or v_last = '' then
    return jsonb_build_object('success', false, 'error', 'First and last name are required.');
  end if;
  if exists (select 1 from beta_firebase_import.members where btrim(student_id) = v_sid or id = v_sid) then
    return jsonb_build_object('success', false, 'error', 'A profile with that student ID already exists.');
  end if;
  insert into beta_firebase_import.members (
    id, first_name, last_name, name, email, total_points, grade_level, student_id, created_at, updated_at
  ) values (
    v_sid, v_first, v_last, v_name, v_email, 0, coalesce(p_grade_level, 11), v_sid, v_now, now()
  );
  return jsonb_build_object(
    'success', true,
    'member', jsonb_build_object(
      'id', v_sid,
      'firstName', v_first,
      'lastName', v_last,
      'name', v_name,
      'email', v_email,
      'totalPoints', 0,
      'gradeLevel', coalesce(p_grade_level, 11),
      'studentId', v_sid,
      'createdAt', v_now
    )
  );
end;
$$;

create or replace function beta_firebase_import.update_student_profile(
  p_member_id text,
  p_student_id text,
  p_first_name text,
  p_last_name text,
  p_email text,
  p_grade_level integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_sid text := btrim(coalesce(p_student_id, ''));
  v_first text := btrim(coalesce(p_first_name, ''));
  v_last text := btrim(coalesce(p_last_name, ''));
  v_email text := lower(btrim(coalesce(p_email, '')));
begin
  if not exists (
    select 1 from beta_firebase_import.members
    where id = p_member_id and btrim(coalesce(student_id, '')) = v_sid
  ) then
    return jsonb_build_object('success', false, 'error', 'Profile verification failed.');
  end if;
  update beta_firebase_import.members
    set first_name = v_first,
        last_name = v_last,
        name = btrim(v_first || ' ' || v_last),
        email = v_email,
        grade_level = coalesce(p_grade_level, grade_level),
        updated_at = now()
    where id = p_member_id;
  return jsonb_build_object('success', true);
end;
$$;

create or replace function beta_firebase_import.get_student_history_page(
  p_member_id text,
  p_collection text,
  p_limit integer default 10,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 25);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_rows jsonb := '[]'::jsonb;
  v_has_more boolean := false;
begin
  if p_collection = 'submissions' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows
    from (
      select jsonb_build_object(
        'id', s.id,
        'studentName', s.student_name,
        'studentId', s.student_id,
        'studentEmail', s.student_email,
        'category', s.category,
        'activityType', s.activity_type,
        'hours', s.hours,
        'points', s.points,
        'date', s.date,
        'assignedTo', s.assigned_to,
        'proofPath', s.proof_path,
        'proofUrl', case when s.proof_path ~* '^https?://' then s.proof_path else '' end,
        'hasProof', s.has_proof,
        'status', s.status,
        'timestamp', s.timestamp,
        'comments', s.comments,
        'officerNotes', s.officer_notes,
        'isArchivedFromQueue', s.is_archived_from_queue,
        'memberMatchStatus', s.member_match_status,
        'updatedAt', s.updated_at
      ) as item
      from beta_firebase_import.submissions s
      where s.member_id = p_member_id
         or (
           s.member_id is null
           and s.student_id is not null
           and exists (
             select 1 from beta_firebase_import.members m
             where m.id = p_member_id and btrim(coalesce(m.student_id, '')) = btrim(s.student_id)
           )
         )
      order by s.id desc
      limit v_limit + 1 offset v_offset
    ) q;
  elsif p_collection = 'meetingPointAwards' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows
    from (
      select jsonb_build_object(
        'id', a.id,
        'memberId', a.member_id,
        'meetingName', a.meeting_name,
        'points', a.points,
        'awardedBy', a.awarded_by,
        'timestamp', a.timestamp
      ) as item
      from beta_firebase_import.meeting_point_awards a
      where a.member_id = p_member_id
      order by a.id desc
      limit v_limit + 1 offset v_offset
    ) q;
  elsif p_collection = 'oldTranscriptEntries' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows
    from (
      select jsonb_build_object(
        'id', t.id,
        'memberId', t.member_id,
        'studentId', t.student_id,
        'studentName', t.student_name,
        'sourceYear', t.source_year,
        'category', t.category,
        'points', t.points,
        'notes', t.notes,
        'importedAt', t.imported_at,
        'status', t.status,
        'matchedBy', t.matched_by
      ) as item
      from beta_firebase_import.old_transcript_entries t
      where t.member_id = p_member_id
      order by t.id desc
      limit v_limit + 1 offset v_offset
    ) q;
  else
    raise exception 'Unsupported history collection.';
  end if;

  v_has_more := jsonb_array_length(v_rows) > v_limit;
  if v_has_more then
    select jsonb_agg(value) into v_rows
    from (
      select value from jsonb_array_elements(v_rows) with ordinality arr(value, ord)
      where ord <= v_limit
    ) trimmed;
  end if;
  return jsonb_build_object('rows', coalesce(v_rows, '[]'::jsonb), 'hasMore', v_has_more);
end;
$$;

create or replace function beta_firebase_import.submit_service_hours(
  p_id text,
  p_student_name text,
  p_student_id text,
  p_student_email text,
  p_category text,
  p_hours double precision,
  p_date text,
  p_assigned_to text,
  p_proof_path text,
  p_has_proof boolean,
  p_comments text default null
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_member_id text;
  v_match_status text := 'unmatched';
  v_now text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_sid text := nullif(btrim(coalesce(p_student_id, '')), '');
  v_email text := lower(btrim(coalesce(p_student_email, '')));
  v_count integer;
begin
  if v_sid is not null then
    select count(*), min(id) into v_count, v_member_id
    from beta_firebase_import.members where btrim(coalesce(student_id, '')) = v_sid;
    if v_count = 1 then v_match_status := 'matched_student_id';
    elsif v_count > 1 then v_member_id := null; v_match_status := 'ambiguous';
    end if;
  end if;
  if v_match_status = 'unmatched' and v_email <> '' then
    select count(*), min(id) into v_count, v_member_id
    from beta_firebase_import.members where lower(btrim(email)) = v_email;
    if v_count = 1 then v_match_status := 'matched_email';
    elsif v_count > 1 then v_member_id := null; v_match_status := 'ambiguous';
    end if;
  end if;

  insert into beta_firebase_import.submissions (
    id, member_id, member_match_status, student_name, student_id, student_email,
    category, activity_type, hours, points, date, assigned_to, proof_path,
    has_proof, status, timestamp, comments, officer_notes, is_archived_from_queue, updated_at
  ) values (
    p_id, v_member_id, v_match_status, coalesce(p_student_name, ''), v_sid, v_email,
    coalesce(p_category, ''), null, greatest(coalesce(p_hours, 0), 0), 0,
    coalesce(p_date, ''), coalesce(p_assigned_to, 'Officer'), coalesce(p_proof_path, ''),
    coalesce(p_has_proof, false), 'Pending', v_now, p_comments, null, false, now()
  );

  return jsonb_build_object(
    'success', true,
    'id', p_id,
    'timestamp', v_now,
    'memberMatchStatus', v_match_status
  );
end;
$$;

create or replace function beta_firebase_import.update_student_submission_comment(
  p_sub_id text,
  p_student_id text,
  p_comments text
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
begin
  update beta_firebase_import.submissions
    set comments = p_comments, updated_at = now()
    where id = p_sub_id
      and btrim(coalesce(student_id, '')) = btrim(coalesce(p_student_id, ''));
  if not found then
    return jsonb_build_object('success', false, 'error', 'Submission not found for this student.');
  end if;
  return jsonb_build_object('success', true);
end;
$$;

-- ============================================================================
-- Officer Read RPCs (all session-gated; password_data excluded)
-- ============================================================================

create or replace function beta_firebase_import.officer_get_submissions_page(
  p_token text,
  p_status text default 'Pending',
  p_limit integer default 25,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_rows jsonb;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows
  from (
    select jsonb_build_object(
      'id', s.id,
      'studentName', s.student_name,
      'studentId', s.student_id,
      'studentEmail', s.student_email,
      'category', s.category,
      'activityType', s.activity_type,
      'hours', s.hours,
      'points', s.points,
      'date', s.date,
      'assignedTo', s.assigned_to,
      'proofPath', s.proof_path,
      'proofUrl', case when s.proof_path ~* '^https?://' then s.proof_path else '' end,
      'hasProof', s.has_proof,
      'status', s.status,
      'timestamp', s.timestamp,
      'comments', s.comments,
      'officerNotes', s.officer_notes,
      'isArchivedFromQueue', s.is_archived_from_queue,
      'memberMatchStatus', s.member_match_status,
      'updatedAt', s.updated_at
    ) as item
    from beta_firebase_import.submissions s
    where (p_status = 'ALL' or (p_status = 'HISTORICAL' and s.status <> 'Pending') or s.status = p_status)
    order by s.id desc
    limit v_limit offset v_offset
  ) q;
  return jsonb_build_object('rows', v_rows, 'hasMore', jsonb_array_length(v_rows) = v_limit);
end;
$$;

create or replace function beta_firebase_import.officer_get_roster_page(
  p_token text,
  p_limit integer default 25,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_rows jsonb;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows
  from (
    select jsonb_build_object(
      'id', m.id,
      'firstName', m.first_name,
      'lastName', m.last_name,
      'name', m.name,
      'email', m.email,
      'totalPoints', m.total_points,
      'manualPointAdjustment', m.manual_point_adjustment,
      'gradeLevel', m.grade_level,
      'studentId', m.student_id,
      'createdAt', m.created_at
    ) as item
    from beta_firebase_import.members m
    order by m.name asc, m.id asc
    limit v_limit offset v_offset
  ) q;
  return jsonb_build_object('rows', v_rows, 'hasMore', jsonb_array_length(v_rows) = v_limit);
end;
$$;

create or replace function beta_firebase_import.officer_get_admin_page(
  p_token text,
  p_collection text,
  p_limit integer default 25,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = beta_firebase_import, public
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_rows jsonb := '[]'::jsonb;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  if p_collection = 'deletedMembers' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows from (
      select jsonb_build_object(
        'archiveId', d.archive_id, 'id', d.id, 'firstName', d.first_name, 'lastName', d.last_name,
        'name', d.name, 'email', d.email, 'totalPoints', d.total_points,
        'manualPointAdjustment', d.manual_point_adjustment, 'gradeLevel', d.grade_level,
        'studentId', d.student_id, 'createdAt', d.created_at, 'deletedAt', d.deleted_at
      ) as item
      from beta_firebase_import.deleted_members d
      order by d.deleted_at desc, d.archive_id desc
      limit v_limit offset v_offset
    ) q;
  elsif p_collection = 'auditLogs' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('id', l.id, 'action', l.action, 'target', l.target, 'details', l.details, 'timestamp', l.timestamp) as item
      from beta_firebase_import.audit_logs l
      order by l.timestamp desc, l.id desc
      limit v_limit offset v_offset
    ) q;
  elsif p_collection = 'meetingPointAwards' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('id', a.id, 'memberId', a.member_id, 'meetingName', a.meeting_name, 'points', a.points, 'awardedBy', a.awarded_by, 'timestamp', a.timestamp) as item
      from beta_firebase_import.meeting_point_awards a
      order by a.timestamp desc, a.id desc
      limit v_limit offset v_offset
    ) q;
  elsif p_collection = 'oldTranscriptEntries' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('id', t.id, 'memberId', t.member_id, 'studentId', t.student_id, 'studentName', t.student_name, 'sourceYear', t.source_year, 'category', t.category, 'points', t.points, 'notes', t.notes, 'importedAt', t.imported_at, 'status', t.status, 'matchedBy', t.matched_by) as item
      from beta_firebase_import.old_transcript_entries t
      order by t.imported_at desc, t.id desc
      limit v_limit offset v_offset
    ) q;
  elsif p_collection = 'officers' then
    select coalesce(jsonb_agg(item), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('email', o.email, 'name', o.name, 'title', o.title) as item
      from beta_firebase_import.officers o
      order by o.email asc
      limit v_limit offset v_offset
    ) q;
  else
    raise exception 'Unsupported admin collection.';
  end if;
  return jsonb_build_object('rows', v_rows, 'hasMore', jsonb_array_length(v_rows) = v_limit);
end;
$$;

-- ============================================================================
-- Officer Mutations (ALL 24 gated by assert_officer_session)
-- ============================================================================

-- 1. updateConfig (re-hashes officerCode safely if supplied)
create or replace function beta_firebase_import.officer_update_config(p_token text, p_patch jsonb)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_new_code text := nullif(btrim(coalesce(p_patch->>'officerCode', '')), '');
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  insert into beta_firebase_import.app_config (id) values ('main') on conflict (id) do nothing;
  update beta_firebase_import.app_config set
    point_cap = 40,
    hours_rate = coalesce((p_patch->>'hoursRate')::double precision, hours_rate),
    beta_hours_target = coalesce((p_patch->>'betaHoursTarget')::double precision, beta_hours_target),
    non_beta_hours_target = coalesce((p_patch->>'nonBetaHoursTarget')::double precision, non_beta_hours_target),
    club_name = coalesce(nullif(btrim(p_patch->>'clubName'), ''), club_name),
    academic_year = coalesce(nullif(btrim(p_patch->>'academicYear'), ''), academic_year),
    school_name = coalesce(nullif(btrim(p_patch->>'schoolName'), ''), school_name),
    updated_at = now()
  where id = 'main';
  if v_new_code is not null then
    insert into beta_firebase_import.officer_secrets (id, officer_code_hash, updated_at)
    values ('main', crypt(v_new_code, gen_salt('bf', 10)), now())
    on conflict (id) do update set officer_code_hash = excluded.officer_code_hash, updated_at = now();
    update beta_firebase_import.app_config set officer_code = '' where id = 'main';
  end if;
  perform beta_firebase_import.append_audit('Update Config', 'Chapter Settings', 'Updated chapter configuration');
  return beta_firebase_import.get_public_config();
end; $$;

-- 2. addOfficer
create or replace function beta_firebase_import.officer_add_officer(p_token text, p_email text, p_name text, p_title text default null)
returns void language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  insert into beta_firebase_import.officers (email, name, title)
  values (lower(btrim(p_email)), coalesce(p_name, ''), p_title)
  on conflict (email) do update set name = excluded.name, title = excluded.title;
end; $$;

-- 3. removeOfficer
create or replace function beta_firebase_import.officer_remove_officer(p_token text, p_email text)
returns void language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  delete from beta_firebase_import.officers where lower(email) = lower(btrim(p_email));
end; $$;

-- 4. addEvent
create or replace function beta_firebase_import.officer_add_event(p_token text, p_id text, p_name text, p_type text, p_description text, p_default_hours_rate double precision default null)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_type text := case when p_type = 'NONBETA' then 'NONBETA' else 'BETA' end;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  insert into beta_firebase_import.events (id, name, type, description, default_hours_rate)
  values (p_id, btrim(p_name), v_type, coalesce(p_description, ''), p_default_hours_rate)
  on conflict (id) do update set name = excluded.name, type = excluded.type, description = excluded.description, default_hours_rate = excluded.default_hours_rate;
  return jsonb_build_object('id', p_id, 'name', btrim(p_name), 'type', v_type, 'description', coalesce(p_description, ''), 'defaultHoursRate', p_default_hours_rate);
end; $$;

-- 5. updateEvent
create or replace function beta_firebase_import.officer_update_event(p_token text, p_id text, p_type text, p_description text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  update beta_firebase_import.events set type = case when p_type = 'NONBETA' then 'NONBETA' else 'BETA' end, description = coalesce(p_description, '') where id = p_id;
  return jsonb_build_object('success', found);
end; $$;

-- 6. deleteEvent
create or replace function beta_firebase_import.officer_delete_event(p_token text, p_id text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  delete from beta_firebase_import.events where id = p_id;
  return jsonb_build_object('success', found);
end; $$;

-- 7. setMemberTotalPoints
create or replace function beta_firebase_import.officer_set_member_total_points(p_token text, p_member_id text, p_desired_total double precision)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_current double precision; v_delta double precision; v_next double precision;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select total_points into v_current from beta_firebase_import.members where id = p_member_id for update;
  if not found then return jsonb_build_object('success', false, 'error', 'Member not found.'); end if;
  v_next := round(greatest(coalesce(p_desired_total, 0), 0)::numeric, 2)::double precision;
  v_delta := v_next - coalesce(v_current, 0);
  update beta_firebase_import.members
    set total_points = v_next,
        manual_point_adjustment = round((coalesce(manual_point_adjustment, 0) + v_delta)::numeric, 2)::double precision,
        updated_at = now()
    where id = p_member_id;
  perform beta_firebase_import.append_audit('Set Total Points', p_member_id, 'Adjusted total points to ' || v_next);
  return jsonb_build_object('success', true);
end; $$;

-- 8. updateMemberInline
create or replace function beta_firebase_import.officer_update_member_inline(p_token text, p_member_id text, p_field text, p_value text)
returns boolean language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  if p_field = 'firstName' then
    update beta_firebase_import.members set first_name = btrim(p_value), name = btrim(btrim(p_value) || ' ' || last_name), updated_at = now() where id = p_member_id;
  elsif p_field = 'lastName' then
    update beta_firebase_import.members set last_name = btrim(p_value), name = btrim(first_name || ' ' || btrim(p_value)), updated_at = now() where id = p_member_id;
  elsif p_field = 'email' then
    update beta_firebase_import.members set email = lower(btrim(p_value)), updated_at = now() where id = p_member_id;
  elsif p_field = 'gradeLevel' then
    update beta_firebase_import.members set grade_level = nullif(btrim(p_value), '')::integer, updated_at = now() where id = p_member_id;
  elsif p_field = 'totalPoints' then
    perform beta_firebase_import.officer_set_member_total_points(p_token, p_member_id, p_value::double precision);
    return true;
  else
    return false;
  end if;
  return found;
end; $$;

-- 9. removeMember (archives to deleted_members preserving original member ID)
create or replace function beta_firebase_import.officer_remove_member(p_token text, p_member_id text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_m beta_firebase_import.members%rowtype;
  v_now text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_archive_id text;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select * into v_m from beta_firebase_import.members where id = p_member_id for update;
  if not found then return jsonb_build_object('success', false, 'error', 'Member not found.'); end if;
  v_archive_id := v_m.id || '-' || extract(epoch from now())::bigint::text;
  insert into beta_firebase_import.deleted_members (
    archive_id, id, first_name, last_name, name, email, total_points,
    manual_point_adjustment, grade_level, student_id, has_password, password_data, created_at, deleted_at
  ) values (
    v_archive_id, v_m.id, v_m.first_name, v_m.last_name, v_m.name, v_m.email, v_m.total_points,
    v_m.manual_point_adjustment, v_m.grade_level, v_m.student_id, v_m.has_password, v_m.password_data, v_m.created_at, v_now
  );
  delete from beta_firebase_import.members where id = p_member_id;
  perform beta_firebase_import.append_audit('Remove Member', v_m.name, 'Archived member ' || v_m.id);
  return jsonb_build_object('success', true, 'archiveId', v_archive_id);
end; $$;

-- 10. restoreMember (matches by archive_id and restores original member ID)
create or replace function beta_firebase_import.officer_restore_member(p_token text, p_archive_id text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_d beta_firebase_import.deleted_members%rowtype;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select * into v_d from beta_firebase_import.deleted_members where archive_id = p_archive_id for update;
  if not found then return jsonb_build_object('success', false, 'error', 'Archived member not found.'); end if;
  if exists (select 1 from beta_firebase_import.members where id = v_d.id) then
    return jsonb_build_object('success', false, 'error', 'An active member with this ID already exists.');
  end if;
  insert into beta_firebase_import.members (
    id, first_name, last_name, name, email, total_points, manual_point_adjustment,
    grade_level, student_id, has_password, password_data, created_at, updated_at
  ) values (
    v_d.id, v_d.first_name, v_d.last_name, v_d.name, v_d.email, v_d.total_points, v_d.manual_point_adjustment,
    v_d.grade_level, v_d.student_id, v_d.has_password, v_d.password_data, v_d.created_at, now()
  );
  delete from beta_firebase_import.deleted_members where archive_id = p_archive_id;
  perform beta_firebase_import.append_audit('Restore Member', v_d.name, 'Restored member ' || v_d.id);
  return jsonb_build_object('success', true);
end; $$;

-- 11. permanentlyDeleteArchivedMember
create or replace function beta_firebase_import.officer_permanently_delete_archived_member(p_token text, p_archive_id text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  delete from beta_firebase_import.deleted_members where archive_id = p_archive_id;
  return jsonb_build_object('success', found);
end; $$;

-- 12. bulkImportMembers
create or replace function beta_firebase_import.officer_bulk_import_members(p_token text, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_row jsonb;
  v_id text;
  v_sid text;
  v_added integer := 0;
  v_updated integer := 0;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  for v_row in select * from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) loop
    v_sid := nullif(btrim(coalesce(v_row->>'studentId', '')), '');
    v_id := coalesce(v_sid, nullif(btrim(coalesce(v_row->>'id', '')), ''), 'mem-' || replace(gen_random_uuid()::text, '-', ''));
    if exists (select 1 from beta_firebase_import.members where id = v_id or (v_sid is not null and btrim(coalesce(student_id, '')) = v_sid)) then
      update beta_firebase_import.members set
        first_name = coalesce(nullif(btrim(v_row->>'firstName'), ''), first_name),
        last_name = coalesce(nullif(btrim(v_row->>'lastName'), ''), last_name),
        name = coalesce(nullif(btrim(v_row->>'name'), ''), name),
        email = coalesce(nullif(lower(btrim(v_row->>'email')), ''), email),
        grade_level = coalesce((v_row->>'gradeLevel')::integer, grade_level),
        updated_at = now()
      where id = v_id or (v_sid is not null and btrim(coalesce(student_id, '')) = v_sid);
      v_updated := v_updated + 1;
    else
      insert into beta_firebase_import.members (id, first_name, last_name, name, email, total_points, grade_level, student_id, created_at, updated_at)
      values (
        v_id, coalesce(v_row->>'firstName', ''), coalesce(v_row->>'lastName', ''),
        coalesce(v_row->>'name', ''), lower(btrim(coalesce(v_row->>'email', ''))),
        coalesce((v_row->>'totalPoints')::double precision, 0),
        (v_row->>'gradeLevel')::integer, v_sid,
        to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), now()
      );
      v_added := v_added + 1;
    end if;
  end loop;
  return jsonb_build_object('added', v_added, 'updated', v_updated, 'merged', 0);
end; $$;

-- 13. approveSubmission (preserves proof_path; enforces 40-point cap)
create or replace function beta_firebase_import.officer_approve_submission(
  p_token text,
  p_sub_id text,
  p_custom_points double precision default null,
  p_notes text default null,
  p_activity_type text default null
)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_sub beta_firebase_import.submissions%rowtype;
  v_member beta_firebase_import.members%rowtype;
  v_rate double precision := 1;
  v_cap double precision := 40;
  v_raw_pts double precision;
  v_actual double precision;
  v_cap_msg text := null;
  v_type text;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select * into v_sub from beta_firebase_import.submissions where id = p_sub_id for update;
  if not found then return jsonb_build_object('success', false, 'actualPoints', 0, 'error', 'Submission not found.'); end if;
  if v_sub.status = 'Approved' then return jsonb_build_object('success', true, 'actualPoints', v_sub.points); end if;
  select coalesce(hours_rate, 1), coalesce(point_cap, 40) into v_rate, v_cap from beta_firebase_import.app_config where id = 'main';
  v_type := case when p_activity_type in ('BETA', 'NONBETA') then p_activity_type else v_sub.activity_type end;
  v_raw_pts := round(greatest(coalesce(p_custom_points, v_sub.hours * v_rate), 0)::numeric, 2)::double precision;

  if v_sub.member_id is not null then
    select * into v_member from beta_firebase_import.members where id = v_sub.member_id for update;
  elsif v_sub.student_id is not null then
    select * into v_member from beta_firebase_import.members where btrim(coalesce(student_id, '')) = btrim(v_sub.student_id) limit 1 for update;
  end if;

  if v_member.id is not null then
    v_actual := least(v_raw_pts, greatest(v_cap - coalesce(v_member.total_points, 0), 0));
    if v_actual < v_raw_pts then v_cap_msg := 'Capped at ' || v_cap || ' total points.'; end if;
    update beta_firebase_import.members set total_points = round((coalesce(total_points, 0) + v_actual)::numeric, 2)::double precision, updated_at = now() where id = v_member.id;
  else
    v_actual := v_raw_pts;
  end if;

  -- Preserves proof_path and has_proof untouched.
  update beta_firebase_import.submissions
    set status = 'Approved',
        points = v_actual,
        activity_type = v_type,
        officer_notes = coalesce(p_notes, officer_notes),
        updated_at = now()
    where id = p_sub_id;

  return jsonb_build_object('success', true, 'actualPoints', v_actual, 'capMsg', v_cap_msg);
end; $$;

-- 14. rejectSubmission (preserves proof_path)
create or replace function beta_firebase_import.officer_reject_submission(p_token text, p_sub_id text, p_notes text default null)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_sub beta_firebase_import.submissions%rowtype;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select * into v_sub from beta_firebase_import.submissions where id = p_sub_id for update;
  if not found then return jsonb_build_object('success', false, 'error', 'Submission not found.'); end if;
  if v_sub.status = 'Approved' and v_sub.member_id is not null and v_sub.points > 0 then
    update beta_firebase_import.members
      set total_points = greatest(round((coalesce(total_points, 0) - v_sub.points)::numeric, 2)::double precision, 0), updated_at = now()
      where id = v_sub.member_id;
  end if;
  update beta_firebase_import.submissions
    set status = 'Rejected', points = 0, officer_notes = coalesce(p_notes, officer_notes), updated_at = now()
    where id = p_sub_id;
  return jsonb_build_object('success', true);
end; $$;

-- 15. batchApproveAllPending (official events only unless explicit type passed)
create or replace function beta_firebase_import.officer_batch_approve_pending(p_token text, p_activity_type text default null)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_sub record;
  v_count integer := 0;
  v_skipped integer := 0;
  v_capped integer := 0;
  v_type text;
  v_res jsonb;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  for v_sub in select id, category from beta_firebase_import.submissions where status = 'Pending' order by id asc loop
    v_type := case
      when p_activity_type in ('BETA', 'NONBETA') then p_activity_type
      else (select type from beta_firebase_import.events where lower(name) = lower(v_sub.category) limit 1)
    end;
    if v_type is null then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    v_res := beta_firebase_import.officer_approve_submission(p_token, v_sub.id, null, null, v_type);
    if (v_res->>'success')::boolean then
      v_count := v_count + 1;
      if v_res->>'capMsg' is not null then v_capped := v_capped + 1; end if;
    end if;
  end loop;
  return jsonb_build_object('success', true, 'count', v_count, 'skipped', v_skipped, 'capped', v_capped);
end; $$;

-- 16. batchRejectAllPending
create or replace function beta_firebase_import.officer_batch_reject_pending(p_token text, p_notes text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_count integer;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  update beta_firebase_import.submissions set status = 'Rejected', points = 0, officer_notes = p_notes, updated_at = now() where status = 'Pending';
  get diagnostics v_count = row_count;
  return jsonb_build_object('success', true, 'count', v_count);
end; $$;

-- 17. updateSubmissionOfficerNotes
create or replace function beta_firebase_import.officer_update_submission_notes(p_token text, p_sub_id text, p_notes text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  update beta_firebase_import.submissions set officer_notes = p_notes, updated_at = now() where id = p_sub_id;
  return jsonb_build_object('success', found);
end; $$;

-- 18. deleteSubmission
create or replace function beta_firebase_import.officer_delete_submission(p_token text, p_sub_id text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_sub beta_firebase_import.submissions%rowtype;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select * into v_sub from beta_firebase_import.submissions where id = p_sub_id for update;
  if not found then return jsonb_build_object('success', false, 'error', 'Submission not found.'); end if;
  if v_sub.status = 'Approved' and v_sub.member_id is not null and v_sub.points > 0 then
    update beta_firebase_import.members
      set total_points = greatest(round((coalesce(total_points, 0) - v_sub.points)::numeric, 2)::double precision, 0), updated_at = now()
      where id = v_sub.member_id;
  end if;
  delete from beta_firebase_import.submissions where id = p_sub_id;
  return jsonb_build_object('success', true, 'proofPath', v_sub.proof_path);
end; $$;

-- 19. archiveApprovedSubmissions
create or replace function beta_firebase_import.officer_archive_submissions(p_token text, p_sub_ids text[] default null)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_count integer;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  update beta_firebase_import.submissions
    set is_archived_from_queue = true, updated_at = now()
    where status <> 'Pending' and (p_sub_ids is null or id = any(p_sub_ids));
  get diagnostics v_count = row_count;
  return jsonb_build_object('success', true, 'count', v_count);
end; $$;

-- 20. unarchiveSubmissions
create or replace function beta_firebase_import.officer_unarchive_submissions(p_token text, p_sub_ids text[] default null)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare v_count integer;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  update beta_firebase_import.submissions
    set is_archived_from_queue = false, updated_at = now()
    where is_archived_from_queue = true and (p_sub_ids is null or id = any(p_sub_ids));
  get diagnostics v_count = row_count;
  return jsonb_build_object('success', true, 'count', v_count);
end; $$;

-- 21. awardBulkMeetingPoint (Beta-specific points only, never volunteer hours)
create or replace function beta_firebase_import.officer_award_bulk_meeting_point(p_token text, p_member_ids text[], p_meeting_name text)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_mid text;
  v_awarded integer := 0;
  v_skipped integer := 0;
  v_now text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_label text := btrim(coalesce(p_meeting_name, ''));
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  if v_label = '' then return jsonb_build_object('success', false, 'error', 'Meeting name is required.'); end if;
  foreach v_mid in array coalesce(p_member_ids, array[]::text[]) loop
    if exists (select 1 from beta_firebase_import.meeting_point_awards where member_id = v_mid and lower(btrim(meeting_name)) = lower(v_label)) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    update beta_firebase_import.members
      set total_points = least(40, round((coalesce(total_points, 0) + 1)::numeric, 2)::double precision),
          manual_point_adjustment = round((coalesce(manual_point_adjustment, 0) + 1)::numeric, 2)::double precision,
          updated_at = now()
      where id = v_mid;
    if found then
      insert into beta_firebase_import.meeting_point_awards (id, member_id, meeting_name, points, awarded_by, timestamp)
      values ('mtg-' || replace(gen_random_uuid()::text, '-', ''), v_mid, v_label, 1, 'Chapter officer', v_now);
      v_awarded := v_awarded + 1;
    end if;
  end loop;
  perform beta_firebase_import.append_audit('Bulk Meeting Award', v_label, 'Awarded ' || v_awarded || ' (skipped ' || v_skipped || ')');
  return jsonb_build_object('success', true, 'awarded', v_awarded, 'skipped', v_skipped);
end; $$;

-- 22. awardBonusPoints (Beta-specific points only)
create or replace function beta_firebase_import.officer_award_bonus_points(p_token text, p_member_id text, p_points double precision, p_reason text, p_allow_over_cap boolean default false)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_current double precision;
  v_actual double precision;
  v_cap_msg text := null;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  select total_points into v_current from beta_firebase_import.members where id = p_member_id for update;
  if not found then return jsonb_build_object('success', false, 'actualPoints', 0, 'error', 'Member not found.'); end if;
  v_actual := case when p_allow_over_cap then p_points else least(p_points, greatest(40 - coalesce(v_current, 0), 0)) end;
  if v_actual < p_points then v_cap_msg := 'Capped at 40 total points.'; end if;
  update beta_firebase_import.members
    set total_points = greatest(0, round((coalesce(total_points, 0) + v_actual)::numeric, 2)::double precision),
        manual_point_adjustment = round((coalesce(manual_point_adjustment, 0) + v_actual)::numeric, 2)::double precision,
        updated_at = now()
    where id = p_member_id;
  insert into beta_firebase_import.meeting_point_awards (id, member_id, meeting_name, points, awarded_by, timestamp)
  values ('bonus-' || replace(gen_random_uuid()::text, '-', ''), p_member_id, coalesce(nullif(btrim(p_reason), ''), 'Bonus Points'), v_actual, 'Chapter officer', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  return jsonb_build_object('success', true, 'actualPoints', v_actual, 'capMsg', v_cap_msg);
end; $$;

-- 23. addOfficerPointsEntry (Beta-specific points only)
create or replace function beta_firebase_import.officer_add_points_entry(p_token text, p_member_id text, p_category text, p_points double precision, p_notes text default null)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
begin
  return beta_firebase_import.officer_award_bonus_points(p_token, p_member_id, p_points, coalesce(nullif(btrim(p_category), ''), 'Officer Entry') || coalesce(' — ' || nullif(btrim(p_notes), ''), ''), false);
end; $$;

-- 24. importOldTranscriptEntries (history ONLY; never modifies members.total_points)
create or replace function beta_firebase_import.officer_import_old_transcript_entries(p_token text, p_entries jsonb)
returns jsonb language plpgsql security definer set search_path = beta_firebase_import, public as $$
declare
  v_e jsonb;
  v_saved integer := 0;
  v_review integer := 0;
  v_dup integer := 0;
begin
  perform beta_firebase_import.assert_officer_session(p_token);
  for v_e in select * from jsonb_array_elements(coalesce(p_entries, '[]'::jsonb)) loop
    if exists (select 1 from beta_firebase_import.old_transcript_entries where id = v_e->>'id') then
      v_dup := v_dup + 1;
      continue;
    end if;
    insert into beta_firebase_import.old_transcript_entries (
      id, member_id, student_id, student_name, source_year, category, points, notes, imported_at, status, matched_by
    ) values (
      v_e->>'id', nullif(v_e->>'memberId', ''), nullif(v_e->>'studentId', ''),
      coalesce(v_e->>'studentName', ''), coalesce(v_e->>'sourceYear', ''),
      coalesce(v_e->>'category', ''), coalesce((v_e->>'points')::double precision, 0),
      v_e->>'notes', coalesce(v_e->>'importedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      case when v_e->>'status' = 'review' then 'review' else 'matched' end,
      case when v_e->>'matchedBy' in ('manual', 'name') then v_e->>'matchedBy' else 'studentId' end
    );
    v_saved := v_saved + 1;
    if v_e->>'status' = 'review' then v_review := v_review + 1; end if;
  end loop;
  return jsonb_build_object('success', true, 'saved', v_saved, 'review', v_review, 'duplicate', v_dup, 'skipped', 0);
end; $$;

-- Grant EXECUTE ONLY on the public-facing RPC surface.
revoke all on function beta_firebase_import.assert_officer_session(text) from public, anon, authenticated;
revoke all on function beta_firebase_import.append_audit(text, text, text) from public, anon, authenticated;

grant execute on function
  beta_firebase_import.verify_officer_code(text, text),
  beta_firebase_import.revoke_officer_session(text),
  beta_firebase_import.check_officer_session(text),
  beta_firebase_import.get_public_config(),
  beta_firebase_import.get_student_events(),
  beta_firebase_import.get_student_directory(),
  beta_firebase_import.login_student(text),
  beta_firebase_import.register_member(text, text, text, text, integer),
  beta_firebase_import.update_student_profile(text, text, text, text, text, integer),
  beta_firebase_import.get_student_history_page(text, text, integer, integer),
  beta_firebase_import.submit_service_hours(text, text, text, text, text, double precision, text, text, text, boolean, text),
  beta_firebase_import.update_student_submission_comment(text, text, text),
  beta_firebase_import.officer_get_submissions_page(text, text, integer, integer),
  beta_firebase_import.officer_get_roster_page(text, integer, integer),
  beta_firebase_import.officer_get_admin_page(text, text, integer, integer),
  beta_firebase_import.officer_update_config(text, jsonb),
  beta_firebase_import.officer_add_officer(text, text, text, text),
  beta_firebase_import.officer_remove_officer(text, text),
  beta_firebase_import.officer_add_event(text, text, text, text, text, double precision),
  beta_firebase_import.officer_update_event(text, text, text, text),
  beta_firebase_import.officer_delete_event(text, text),
  beta_firebase_import.officer_set_member_total_points(text, text, double precision),
  beta_firebase_import.officer_update_member_inline(text, text, text, text),
  beta_firebase_import.officer_remove_member(text, text),
  beta_firebase_import.officer_restore_member(text, text),
  beta_firebase_import.officer_permanently_delete_archived_member(text, text),
  beta_firebase_import.officer_bulk_import_members(text, jsonb),
  beta_firebase_import.officer_approve_submission(text, text, double precision, text, text),
  beta_firebase_import.officer_reject_submission(text, text, text),
  beta_firebase_import.officer_batch_approve_pending(text, text),
  beta_firebase_import.officer_batch_reject_pending(text, text),
  beta_firebase_import.officer_update_submission_notes(text, text, text),
  beta_firebase_import.officer_delete_submission(text, text),
  beta_firebase_import.officer_archive_submissions(text, text[]),
  beta_firebase_import.officer_unarchive_submissions(text, text[]),
  beta_firebase_import.officer_award_bulk_meeting_point(text, text[], text),
  beta_firebase_import.officer_award_bonus_points(text, text, double precision, text, boolean),
  beta_firebase_import.officer_add_points_entry(text, text, text, double precision, text),
  beta_firebase_import.officer_import_old_transcript_entries(text, jsonb)
to anon, authenticated;

-- Note on private Storage bucket `submission-proofs`:
-- Keep `public = false` with NO open anon SELECT policy.
-- For uploading new student slips and signing proof URLs on demand without exposing
-- the bucket globally, deploy a small Supabase Edge Function (using server-side
-- SUPABASE_SERVICE_ROLE_KEY) that validates the submission ID / officer session token
-- before calling `storage.from('submission-proofs').createSignedUrl(path, 300)` or
-- `createSignedUploadUrl(path)`.
