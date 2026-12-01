-- Migration: 20261122000100_final_architecture_directives.sql
-- Description: Final architecture directives: branch QR tracking toggle, branch activation codes, enhanced public tracking telemetry

-- ============================================================================
-- 1. BRANCH CONFIGURATION ENHANCEMENTS
-- ============================================================================

-- Add qr_tracking_enabled flag to branches
do $$
begin
  if not exists (
    select 1 from information_schema.columns 
    where table_schema = 'public' and table_name = 'branches' and column_name = 'qr_tracking_enabled'
  ) then
    alter table public.branches add column qr_tracking_enabled boolean not null default true;
  end if;
end $$;

-- ============================================================================
-- 2. BRANCH ACTIVATION CODES TABLE
-- ============================================================================

create table if not exists public.branch_activation_codes (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null references public.branches(id) on delete cascade,
  code_hash text not null unique,
  code_prefix text not null,
  status text not null default 'pending' check (status in ('pending', 'used', 'expired', 'revoked')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  used_at timestamptz,
  used_by_installation_id uuid references public.branch_installations(id) on delete set null,
  revocation_reason text
);

-- Index for lookup and branch isolation
create index if not exists idx_branch_activation_codes_branch_status 
  on public.branch_activation_codes(branch_id, status);
create index if not exists idx_branch_activation_codes_hash 
  on public.branch_activation_codes(code_hash);

-- Enable & force RLS
alter table public.branch_activation_codes enable row level security;
alter table public.branch_activation_codes force row level security;

-- Policies
drop policy if exists branch_activation_codes_select on public.branch_activation_codes;
create policy branch_activation_codes_select on public.branch_activation_codes
  for select
  to authenticated
  using (
    (select private.is_aal_sufficient())
    and (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(branch_id))
    )
  );

-- No direct client INSERT/UPDATE/DELETE; all mutations through security definer functions
revoke insert, update, delete on public.branch_activation_codes from public, anon, authenticated;
grant select on public.branch_activation_codes to authenticated;
grant all on public.branch_activation_codes to service_role;

-- ============================================================================
-- 3. ADMINISTRATIVE FUNCTIONS
-- ============================================================================

-- A. Toggle branch QR tracking
create or replace function public.admin_toggle_branch_qr_tracking(
  p_branch_id uuid,
  p_enabled boolean
)
returns public.branches
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_branch public.branches;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
  ) then
    raise exception 'Permission denied: Super Admin or Head Office Admin role required.';
  end if;

  v_caller_id := (select auth.uid());

  update public.branches
  set qr_tracking_enabled = p_enabled,
      updated_at = now()
  where id = p_branch_id
  returning * into v_branch;

  if not found then
    raise exception 'Branch not found.';
  end if;

  insert into public.audit_logs (
    branch_id,
    actor_user_id,
    actor_type,
    action,
    resource_type,
    resource_id,
    outcome,
    metadata
  ) values (
    p_branch_id,
    v_caller_id,
    'user',
    'branch.qr_tracking_toggled',
    'branch',
    p_branch_id::text,
    'success',
    jsonb_build_object(
      'branch_code', v_branch.code,
      'branch_name', v_branch.name,
      'qr_tracking_enabled', p_enabled
    )
  );

  return v_branch;
end;
$$;

-- B. Generate one-time branch activation code
create or replace function public.admin_generate_branch_activation_code(
  p_branch_id uuid,
  p_expires_hours integer default 24
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_raw_code text;
  v_code_prefix text;
  v_code_hash text;
  v_record public.branch_activation_codes;
  v_expires_at timestamptz;
  v_branch public.branches;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
  ) then
    raise exception 'Permission denied: Super Admin or Head Office Admin role required.';
  end if;

  select * into v_branch from public.branches where id = p_branch_id;
  if not found then
    raise exception 'Branch not found.';
  end if;

  v_caller_id := (select auth.uid());
  p_expires_hours := coalesce(p_expires_hours, 24);
  if p_expires_hours < 1 or p_expires_hours > 720 then
    raise exception 'Expiration must be between 1 and 720 hours.';
  end if;

  v_expires_at := now() + (p_expires_hours || ' hours')::interval;

  -- Generate cryptographically random code: ACT-XXXXXXXX-XXXXXXXX
  v_raw_code := 'ACT-' || upper(encode(extensions.gen_random_bytes(4), 'hex')) || '-' || upper(encode(extensions.gen_random_bytes(4), 'hex'));
  v_code_prefix := left(v_raw_code, 8);
  v_code_hash := encode(extensions.digest(v_raw_code::bytea, 'sha256'), 'hex');

  insert into public.branch_activation_codes (
    branch_id,
    code_hash,
    code_prefix,
    status,
    created_by,
    created_at,
    expires_at
  ) values (
    p_branch_id,
    v_code_hash,
    v_code_prefix,
    'pending',
    v_caller_id,
    now(),
    v_expires_at
  )
  returning * into v_record;

  insert into public.audit_logs (
    branch_id,
    actor_user_id,
    actor_type,
    action,
    resource_type,
    resource_id,
    outcome,
    metadata
  ) values (
    p_branch_id,
    v_caller_id,
    'user',
    'branch_activation_code.generated',
    'branch_activation_code',
    v_record.id::text,
    'success',
    jsonb_build_object(
      'branch_code', v_branch.code,
      'code_prefix', v_code_prefix,
      'expires_at', v_expires_at
    )
  );

  return jsonb_build_object(
    'code_id', v_record.id,
    'raw_code', v_raw_code,
    'code_prefix', v_code_prefix,
    'branch_id', p_branch_id,
    'branch_code', v_branch.code,
    'expires_at', v_expires_at
  );
end;
$$;

-- C. Revoke branch activation code
create or replace function public.admin_revoke_branch_activation_code(
  p_code_id uuid,
  p_reason text default 'Revoked by administrator'
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_record public.branch_activation_codes;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
  ) then
    raise exception 'Permission denied: Super Admin or Head Office Admin role required.';
  end if;

  v_caller_id := (select auth.uid());

  update public.branch_activation_codes
  set status = 'revoked',
      revocation_reason = trim(p_reason)
  where id = p_code_id and status = 'pending'
  returning * into v_record;

  if not found then
    raise exception 'Activation code not found or already used/revoked.';
  end if;

  insert into public.audit_logs (
    branch_id,
    actor_user_id,
    actor_type,
    action,
    resource_type,
    resource_id,
    outcome,
    metadata
  ) values (
    v_record.branch_id,
    v_caller_id,
    'user',
    'branch_activation_code.revoked',
    'branch_activation_code',
    p_code_id::text,
    'success',
    jsonb_build_object(
      'code_prefix', v_record.code_prefix,
      'reason', trim(p_reason)
    )
  );

  return true;
end;
$$;

-- D. List branch activation codes
create or replace function public.get_branch_activation_codes(
  p_branch_id uuid
)
returns table (
  id uuid,
  branch_id uuid,
  code_prefix text,
  status text,
  created_at timestamptz,
  expires_at timestamptz,
  used_at timestamptz,
  revocation_reason text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
    or (select private.has_global_role('head_office_auditor'::public.global_role))
    or (select private.is_active_branch_member(p_branch_id))
  ) then
    raise exception 'Permission denied: Not authorized to view activation codes for this branch.';
  end if;

  return query
  select
    c.id,
    c.branch_id,
    c.code_prefix,
    case
      when c.status = 'pending' and now() > c.expires_at then 'expired'
      else c.status
    end as status,
    c.created_at,
    c.expires_at,
    c.used_at,
    c.revocation_reason
  from public.branch_activation_codes c
  where c.branch_id = p_branch_id
  order by c.created_at desc
  limit 20;
end;
$$;

-- ============================================================================
-- 4. ENHANCED PUBLIC TRACKING RPC WITH TELEMETRY & STALE WARNING
-- ============================================================================

create or replace function public.public_track_ticket_by_token(
  p_token_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash char(64);
  v_ticket record;
  v_branch record;
  v_department record;
  v_serving_ticket text;
  v_waiting_ahead integer := 0;
  v_avg_service_sec numeric := 180;
  v_est_wait_minutes integer := 0;
  v_feedback_submitted boolean := false;
  v_telemetry record;
begin
  if p_token_hash is null or length(trim(p_token_hash)) <> 64 then
    return jsonb_build_object('found', false, 'error', 'Invalid tracking token format.');
  end if;

  v_hash := lower(trim(p_token_hash));

  -- Lookup ticket by QR token hash
  select 
    t.branch_id,
    t.ticket_id,
    t.ticket_number,
    t.department_id,
    t.counter_id,
    t.status,
    t.priority,
    t.issued_at,
    t.called_at,
    t.served_at,
    t.completed_at,
    t.qr_token_revoked_at,
    t.updated_at
  into v_ticket
  from public.branch_current_tickets t
  where t.qr_token_hash = v_hash;

  if not found then
    return jsonb_build_object('found', false, 'error', 'Ticket not found or tracking token has expired.');
  end if;

  if v_ticket.qr_token_revoked_at is not null then
    return jsonb_build_object('found', false, 'error', 'This queue tracking token has been revoked by administration.');
  end if;

  -- Branch info & check if public tracking is enabled
  select name, code, timezone, coalesce(qr_tracking_enabled, true) as qr_tracking_enabled
  into v_branch
  from public.branches
  where id = v_ticket.branch_id;

  if not coalesce(v_branch.qr_tracking_enabled, true) then
    return jsonb_build_object('found', false, 'error', 'Public online queue tracking is currently disabled for this branch.');
  end if;

  -- Department info
  select name, code, prefix
  into v_department
  from public.branch_departments
  where branch_id = v_ticket.branch_id and department_id = v_ticket.department_id;

  -- Current serving ticket in department
  select current_ticket_number
  into v_serving_ticket
  from public.branch_current_counters
  where branch_id = v_ticket.branch_id 
    and department_id = v_ticket.department_id
    and current_ticket_number is not null
  order by last_seen_at desc
  limit 1;

  -- Calculate queue position & waiting ahead
  if v_ticket.status = 'waiting' then
    select count(*)
    into v_waiting_ahead
    from public.branch_current_tickets
    where branch_id = v_ticket.branch_id
      and department_id = v_ticket.department_id
      and status = 'waiting'
      and issued_at < v_ticket.issued_at;

    -- Estimate wait minutes based on average recent service time (default 3 mins per ticket)
    select coalesce(avg_service_duration_seconds, 180)
    into v_avg_service_sec
    from public.branch_daily_summaries
    where branch_id = v_ticket.branch_id
    order by summary_date desc
    limit 1;

    v_avg_service_sec := coalesce(v_avg_service_sec, 180);
    v_est_wait_minutes := round((v_waiting_ahead * v_avg_service_sec) / 60.0);
  else
    v_waiting_ahead := 0;
    v_est_wait_minutes := 0;
  end if;

  -- Check if feedback was already submitted for this token
  select exists (
    select 1 from public.branch_feedback
    where branch_id = v_ticket.branch_id
      and qr_token_hash = v_hash
  ) into v_feedback_submitted;

  -- Retrieve latest branch synchronization telemetry
  select last_heartbeat_at, last_ingested_at, status
  into v_telemetry
  from public.branch_installation_telemetry
  where branch_id = v_ticket.branch_id
  order by last_heartbeat_at desc nulls last
  limit 1;

  return jsonb_build_object(
    'found', true,
    'ticket_number', v_ticket.ticket_number,
    'status', v_ticket.status,
    'priority', v_ticket.priority,
    'branch_name', coalesce(v_branch.name, 'Regional Office'),
    'branch_code', coalesce(v_branch.code, 'BRANCH'),
    'city', 'Lahore',
    'department_name', coalesce(v_department.name, 'General Service'),
    'department_code', coalesce(v_department.code, 'DEP'),
    'currently_serving_ticket', v_serving_ticket,
    'queue_position', case when v_ticket.status = 'waiting' then v_waiting_ahead + 1 else 0 end,
    'waiting_ahead', v_waiting_ahead,
    'estimated_wait_minutes', v_est_wait_minutes,
    'issued_at', v_ticket.issued_at,
    'called_at', v_ticket.called_at,
    'served_at', v_ticket.served_at,
    'completed_at', v_ticket.completed_at,
    'last_updated_at', v_ticket.updated_at,
    'last_sync_at', v_telemetry.last_ingested_at,
    'branch_is_connected', coalesce(v_telemetry.status = 'active' and v_telemetry.last_heartbeat_at >= now() - interval '5 minutes', false),
    'qr_tracking_enabled', true,
    'feedback_submitted', v_feedback_submitted,
    'server_time', now()
  );
end;
$$;

-- ============================================================================
-- 5. FUNCTION PERMISSIONS & GRANTS
-- ============================================================================

revoke all on function public.admin_toggle_branch_qr_tracking(uuid, boolean) from public, anon;
grant execute on function public.admin_toggle_branch_qr_tracking(uuid, boolean) to authenticated;

revoke all on function public.admin_generate_branch_activation_code(uuid, integer) from public, anon;
grant execute on function public.admin_generate_branch_activation_code(uuid, integer) to authenticated;

revoke all on function public.admin_revoke_branch_activation_code(uuid, text) from public, anon;
grant execute on function public.admin_revoke_branch_activation_code(uuid, text) to authenticated;

revoke all on function public.get_branch_activation_codes(uuid) from public, anon;
grant execute on function public.get_branch_activation_codes(uuid) to authenticated;

grant execute on function public.public_track_ticket_by_token(text) to anon, authenticated, service_role;
