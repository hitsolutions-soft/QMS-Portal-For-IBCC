-- QMS Head Office Portal: Secure Multi-Branch Installations & Event Ingestion
-- Phase 02 Foundation Migration
-- Provides:
-- 1. Branch installation lifecycle, credential hashing, and management functions.
-- 2. Append-only, immutable event journal (ingested_events).
-- 3. Operational real-time projections (counters, active tickets, daily summaries).
-- 4. Ingestion batch processor with sequence validation, idempotency, and PII defense.
-- 5. Strict RLS and MFA policy enforcement.

begin;

-- ============================================================================
-- 1. ENUMS & CORE TABLES
-- ============================================================================

create type public.branch_installation_status as enum (
  'active',
  'suspended',
  'revoked'
);

-- Branch physical installation identities (servers / background nodes)
create table public.branch_installations (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null references public.branches(id) on delete restrict,
  installation_code text not null unique check (installation_code ~ '^[a-z0-9_-]{3,64}$'),
  display_name text not null check (char_length(display_name) between 2 and 120),
  status public.branch_installation_status not null default 'active',
  api_key_prefix text not null check (char_length(api_key_prefix) between 6 and 24),
  api_key_hash text not null unique check (api_key_hash ~ '^[0-9a-f]{64}$'),
  registered_by uuid references auth.users(id) on delete set null,
  registered_at timestamptz not null default now(),
  last_heartbeat_at timestamptz,
  last_ingested_at timestamptz,
  last_ip_address text check (last_ip_address is null or char_length(last_ip_address) <= 64),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  revoked_at timestamptz,
  revoked_by uuid references auth.users(id) on delete set null,
  revocation_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index branch_installations_branch_idx on public.branch_installations(branch_id);
create index branch_installations_status_idx on public.branch_installations(status);
create index branch_installations_key_hash_idx on public.branch_installations(api_key_hash);

-- Append-only event store capturing immutable branch domain events
create table public.ingested_events (
  event_id uuid primary key,
  branch_id uuid not null references public.branches(id) on delete restrict,
  installation_id uuid not null references public.branch_installations(id) on delete restrict,
  aggregate_type text not null check (aggregate_type in ('ticket', 'counter', 'department', 'dispenser', 'sequence_reset', 'branch_sync')),
  aggregate_id uuid not null,
  aggregate_sequence bigint not null check (aggregate_sequence >= 0),
  event_type text not null check (char_length(event_type) between 3 and 80),
  schema_version text not null default '1.0.0' check (char_length(schema_version) between 1 and 20),
  occurred_at timestamptz not null,
  ingested_at timestamptz not null default now(),
  actor jsonb not null default '{}'::jsonb check (jsonb_typeof(actor) = 'object'),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object')
);

create index ingested_events_branch_occurred_idx on public.ingested_events(branch_id, occurred_at desc);
create index ingested_events_aggregate_idx on public.ingested_events(aggregate_type, aggregate_id, aggregate_sequence asc);
create index ingested_events_installation_idx on public.ingested_events(installation_id, ingested_at desc);
create index ingested_events_type_idx on public.ingested_events(event_type, occurred_at desc);

-- Operational Read Model 1: Live Counter States across branches
create table public.branch_current_counters (
  branch_id uuid not null references public.branches(id) on delete cascade,
  counter_id uuid not null,
  counter_number integer not null,
  counter_name text not null check (char_length(counter_name) <= 100),
  department_id uuid,
  operator_username text check (operator_username is null or char_length(operator_username) <= 100),
  current_ticket_id uuid,
  current_ticket_number text check (current_ticket_number is null or char_length(current_ticket_number) <= 30),
  status text not null default 'offline' check (status in ('online', 'serving', 'paused', 'offline', 'closed')),
  last_seen_at timestamptz not null default now(),
  aggregate_sequence bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (branch_id, counter_id)
);

create index branch_current_counters_branch_idx on public.branch_current_counters(branch_id, status);

-- Operational Read Model 2: Live In-Flight Queue & Tickets across branches
create table public.branch_current_tickets (
  branch_id uuid not null references public.branches(id) on delete cascade,
  ticket_id uuid not null,
  ticket_number text not null check (char_length(ticket_number) <= 30),
  department_id uuid not null,
  counter_id uuid,
  status text not null check (status in ('waiting', 'called', 'serving', 'completed', 'skipped', 'held', 'transferred', 'pending', 'cleared')),
  priority text not null default 'normal' check (char_length(priority) <= 30),
  call_count integer not null default 0,
  issued_at timestamptz not null,
  called_at timestamptz,
  served_at timestamptz,
  completed_at timestamptz,
  aggregate_sequence bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (branch_id, ticket_id)
);

create index branch_current_tickets_branch_status_idx on public.branch_current_tickets(branch_id, status);
create index branch_current_tickets_dept_idx on public.branch_current_tickets(branch_id, department_id, status);

-- Operational Read Model 3: Pre-aggregated daily operational analytics
create table public.branch_daily_summaries (
  branch_id uuid not null references public.branches(id) on delete cascade,
  summary_date date not null default current_date,
  total_tickets_issued integer not null default 0,
  total_tickets_called integer not null default 0,
  total_tickets_served integer not null default 0,
  total_tickets_completed integer not null default 0,
  total_tickets_skipped integer not null default 0,
  total_tickets_held integer not null default 0,
  total_wait_duration_seconds bigint not null default 0,
  total_service_duration_seconds bigint not null default 0,
  avg_wait_duration_seconds numeric(10,2) not null default 0,
  avg_service_duration_seconds numeric(10,2) not null default 0,
  last_event_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (branch_id, summary_date)
);

create index branch_daily_summaries_date_idx on public.branch_daily_summaries(summary_date desc);

-- ============================================================================
-- 2. IMMUTABILITY TRIGGER FOR INGESTED EVENTS
-- ============================================================================

create or replace function private.reject_event_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'ingested_events is strictly append-only and cannot be updated or deleted';
end;
$$;

revoke all on function private.reject_event_mutation() from public, anon, authenticated;

create trigger ingested_events_no_mutation
before update or delete on public.ingested_events
for each row execute function private.reject_event_mutation();

-- ============================================================================
-- 3. ROW LEVEL SECURITY (RLS) POLICIES
-- ============================================================================

alter table public.branch_installations enable row level security;
alter table public.branch_installations force row level security;

alter table public.ingested_events enable row level security;
alter table public.ingested_events force row level security;

alter table public.branch_current_counters enable row level security;
alter table public.branch_current_counters force row level security;

alter table public.branch_current_tickets enable row level security;
alter table public.branch_current_tickets force row level security;

alter table public.branch_daily_summaries enable row level security;
alter table public.branch_daily_summaries force row level security;

-- MFA Restrictive Policies (Applies across all SELECT operations)
create policy branch_installations_require_aal
on public.branch_installations as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

create policy ingested_events_require_aal
on public.ingested_events as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

create policy branch_current_counters_require_aal
on public.branch_current_counters as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

create policy branch_current_tickets_require_aal
on public.branch_current_tickets as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

create policy branch_daily_summaries_require_aal
on public.branch_daily_summaries as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

-- Permissive Scoped SELECT Policies
create policy branch_installations_read_authorized_scope
on public.branch_installations for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.has_branch_role(branch_id, 'branch_manager'::public.branch_role))
);

create policy ingested_events_read_authorized_scope
on public.ingested_events for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.has_branch_role(branch_id, 'branch_manager'::public.branch_role))
);

create policy branch_current_counters_read_authorized_scope
on public.branch_current_counters for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.is_active_branch_member(branch_id))
);

create policy branch_current_tickets_read_authorized_scope
on public.branch_current_tickets for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.is_active_branch_member(branch_id))
);

create policy branch_daily_summaries_read_authorized_scope
on public.branch_daily_summaries for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.is_active_branch_member(branch_id))
);

-- Revoke all mutations from clients; grant select to authenticated
revoke all on public.branch_installations, public.ingested_events,
  public.branch_current_counters, public.branch_current_tickets,
  public.branch_daily_summaries from anon, authenticated;

grant select on public.branch_installations, public.ingested_events,
  public.branch_current_counters, public.branch_current_tickets,
  public.branch_daily_summaries to authenticated;

-- Service role grants for Edge Functions
grant select, update on public.branch_installations to service_role;
grant select on public.ingested_events, public.branch_current_counters,
  public.branch_current_tickets, public.branch_daily_summaries to service_role;

-- ============================================================================
-- 4. INSTALLATION MANAGEMENT FUNCTIONS (ADMIN / MFA GATED)
-- ============================================================================

-- Register a new branch installation identity
create or replace function public.admin_register_branch_installation(
  p_branch_id uuid,
  p_installation_code text,
  p_display_name text,
  p_raw_api_key text
)
returns public.branch_installations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_normalized_code text;
  v_key_prefix text;
  v_key_hash text;
  v_installation public.branch_installations;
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
  v_normalized_code := lower(trim(p_installation_code));

  if v_normalized_code !~ '^[a-z0-9_-]{3,64}$' then
    raise exception 'Installation code must be 3-64 characters matching [a-z0-9_-].';
  end if;

  if char_length(trim(p_display_name)) < 2 or char_length(trim(p_display_name)) > 120 then
    raise exception 'Display name must be between 2 and 120 characters.';
  end if;

  if char_length(trim(p_raw_api_key)) < 32 then
    raise exception 'Raw API key must be at least 32 characters.';
  end if;

  -- Ensure target branch exists
  if not exists (select 1 from public.branches where id = p_branch_id) then
    raise exception 'Branch not found.';
  end if;

  v_key_prefix := left(p_raw_api_key, 16);
  v_key_hash := encode(sha256(p_raw_api_key::bytea), 'hex');

  insert into public.branch_installations (
    branch_id,
    installation_code,
    display_name,
    status,
    api_key_prefix,
    api_key_hash,
    registered_by,
    registered_at
  ) values (
    p_branch_id,
    v_normalized_code,
    trim(p_display_name),
    'active'::public.branch_installation_status,
    v_key_prefix,
    v_key_hash,
    v_caller_id,
    now()
  )
  returning * into v_installation;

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
    'branch_installation.registered',
    'branch_installation',
    v_installation.id::text,
    'success',
    jsonb_build_object(
      'installation_code', v_installation.installation_code,
      'display_name', v_installation.display_name,
      'api_key_prefix', v_installation.api_key_prefix
    )
  );

  return v_installation;
end;
$$;

-- Rotate installation API key
create or replace function public.admin_rotate_installation_key(
  p_installation_id uuid,
  p_new_raw_api_key text
)
returns public.branch_installations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_key_prefix text;
  v_key_hash text;
  v_installation public.branch_installations;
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

  if char_length(trim(p_new_raw_api_key)) < 32 then
    raise exception 'Raw API key must be at least 32 characters.';
  end if;

  v_key_prefix := left(p_new_raw_api_key, 16);
  v_key_hash := encode(sha256(p_new_raw_api_key::bytea), 'hex');

  update public.branch_installations
  set api_key_prefix = v_key_prefix,
      api_key_hash = v_key_hash,
      updated_at = now()
  where id = p_installation_id
  returning * into v_installation;

  if not found then
    raise exception 'Branch installation not found.';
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
    v_installation.branch_id,
    v_caller_id,
    'user',
    'branch_installation.key_rotated',
    'branch_installation',
    v_installation.id::text,
    'success',
    jsonb_build_object(
      'installation_code', v_installation.installation_code,
      'new_prefix', v_installation.api_key_prefix
    )
  );

  return v_installation;
end;
$$;

-- Revoke a branch installation
create or replace function public.admin_revoke_branch_installation(
  p_installation_id uuid,
  p_reason text
)
returns public.branch_installations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_installation public.branch_installations;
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

  update public.branch_installations
  set status = 'revoked'::public.branch_installation_status,
      revoked_at = now(),
      revoked_by = v_caller_id,
      revocation_reason = trim(p_reason),
      updated_at = now()
  where id = p_installation_id
  returning * into v_installation;

  if not found then
    raise exception 'Branch installation not found.';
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
    v_installation.branch_id,
    v_caller_id,
    'user',
    'branch_installation.revoked',
    'branch_installation',
    v_installation.id::text,
    'success',
    jsonb_build_object(
      'installation_code', v_installation.installation_code,
      'reason', p_reason
    )
  );

  return v_installation;
end;
$$;

-- Activate or reactivate a branch installation
create or replace function public.admin_activate_branch_installation(
  p_installation_id uuid
)
returns public.branch_installations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_installation public.branch_installations;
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

  update public.branch_installations
  set status = 'active'::public.branch_installation_status,
      revoked_at = null,
      revoked_by = null,
      revocation_reason = null,
      updated_at = now()
  where id = p_installation_id
  returning * into v_installation;

  if not found then
    raise exception 'Branch installation not found.';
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
    v_installation.branch_id,
    v_caller_id,
    'user',
    'branch_installation.activated',
    'branch_installation',
    v_installation.id::text,
    'success',
    jsonb_build_object('installation_code', v_installation.installation_code)
  );

  return v_installation;
end;
$$;

-- Secure list of branch installations without leaking api_key_hash
create or replace function public.admin_get_branch_installations(
  p_branch_id uuid default null
)
returns table (
  id uuid,
  branch_id uuid,
  branch_code text,
  branch_name text,
  installation_code text,
  display_name text,
  status public.branch_installation_status,
  api_key_prefix text,
  registered_at timestamptz,
  last_heartbeat_at timestamptz,
  last_ingested_at timestamptz,
  last_ip_address text,
  revoked_at timestamptz,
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

  return query
  select
    bi.id,
    bi.branch_id,
    b.code as branch_code,
    b.name as branch_name,
    bi.installation_code,
    bi.display_name,
    bi.status,
    bi.api_key_prefix,
    bi.registered_at,
    bi.last_heartbeat_at,
    bi.last_ingested_at,
    bi.last_ip_address,
    bi.revoked_at,
    bi.revocation_reason
  from public.branch_installations bi
  join public.branches b on b.id = bi.branch_id
  where (
    p_branch_id is null or bi.branch_id = p_branch_id
  )
  and (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
    or (select private.has_global_role('head_office_auditor'::public.global_role))
    or (select private.has_branch_role(bi.branch_id, 'branch_manager'::public.branch_role))
  )
  order by bi.registered_at desc;
end;
$$;

-- ============================================================================
-- 5. BATCH INGESTION RPC WITH IDEMPOTENCY & PROJECTIONS
-- ============================================================================

create or replace function public.ingest_branch_event_batch(
  p_installation_id uuid,
  p_events jsonb,
  p_client_ip text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_installation public.branch_installations;
  v_branch_id uuid;
  v_event jsonb;
  v_event_id uuid;
  v_event_branch_id uuid;
  v_aggregate_type text;
  v_aggregate_id uuid;
  v_aggregate_sequence bigint;
  v_event_type text;
  v_schema_version text;
  v_occurred_at timestamptz;
  v_actor jsonb;
  v_payload jsonb;
  v_metadata jsonb;
  v_accepted_ids uuid[] := array[]::uuid[];
  v_accepted_count int := 0;
  v_duplicate_count int := 0;
  v_inserted boolean;
  v_summary_date date;
  v_wait_sec int;
  v_serv_sec int;
begin
  -- 1. Validate installation identity & status
  select * into v_installation
  from public.branch_installations
  where id = p_installation_id;

  if not found then
    raise exception 'Unauthorized: Installation not found.';
  end if;

  if v_installation.status != 'active' then
    raise exception 'Forbidden: Installation status is %.', v_installation.status;
  end if;

  v_branch_id := v_installation.branch_id;

  if p_events is null or jsonb_typeof(p_events) != 'array' then
    raise exception 'Invalid input: p_events must be a JSON array.';
  end if;

  -- 2. Process each event in the batch
  for v_event in select * from jsonb_array_elements(p_events)
  loop
    v_event_id := (v_event ->> 'event_id')::uuid;
    v_event_branch_id := (v_event ->> 'branch_id')::uuid;
    v_aggregate_type := v_event ->> 'aggregate_type';
    v_aggregate_id := (v_event ->> 'aggregate_id')::uuid;
    v_aggregate_sequence := coalesce((v_event ->> 'aggregate_sequence')::bigint, 0);
    v_event_type := v_event ->> 'event_type';
    v_schema_version := coalesce(v_event ->> 'schema_version', '1.0.0');
    v_occurred_at := (v_event ->> 'occurred_at')::timestamptz;
    v_actor := coalesce(v_event -> 'actor', '{}'::jsonb);
    v_payload := coalesce(v_event -> 'payload', '{}'::jsonb);
    v_metadata := coalesce(v_event -> 'metadata', '{}'::jsonb);

    -- Strict Cross-Branch Spoofing Prevention
    if v_event_branch_id != v_branch_id then
      raise exception 'Cross-branch spoofing rejected: Installation belongs to branch % but event declares branch %.',
        v_branch_id, v_event_branch_id;
    end if;

    -- Defense-in-depth PII rejection
    if (
      v_payload ? 'patient_name' or v_payload ? 'patient_phone' or
      v_payload ? 'phone' or v_payload ? 'cnic' or v_payload ? 'national_id' or
      v_payload ? 'email' or v_payload ? 'password' or v_payload ? 'encrypted_password' or
      v_payload ? 'device_token' or v_payload ? 'device_login_token' or v_payload ? 'view_token' or
      v_payload ? 'session_token' or v_payload ? 'secret'
    ) then
      raise exception 'Payload contains restricted PII or secret fields.';
    end if;

    -- Idempotent insert into immutable event journal
    insert into public.ingested_events (
      event_id,
      branch_id,
      installation_id,
      aggregate_type,
      aggregate_id,
      aggregate_sequence,
      event_type,
      schema_version,
      occurred_at,
      actor,
      payload,
      metadata
    ) values (
      v_event_id,
      v_branch_id,
      p_installation_id,
      v_aggregate_type,
      v_aggregate_id,
      v_aggregate_sequence,
      v_event_type,
      v_schema_version,
      v_occurred_at,
      v_actor,
      v_payload,
      v_metadata
    )
    on conflict (event_id) do nothing
    returning true into v_inserted;

    -- Track accepted ID for ACK
    v_accepted_ids := array_append(v_accepted_ids, v_event_id);

    if v_inserted is true then
      v_accepted_count := v_accepted_count + 1;

      -- Update Operational Projections conditionally based on aggregate_sequence
      if v_aggregate_type = 'counter' then
        insert into public.branch_current_counters (
          branch_id,
          counter_id,
          counter_number,
          counter_name,
          department_id,
          operator_username,
          current_ticket_id,
          current_ticket_number,
          status,
          last_seen_at,
          aggregate_sequence,
          updated_at
        ) values (
          v_branch_id,
          v_aggregate_id,
          coalesce((v_payload ->> 'counter_number')::int, 0),
          coalesce(v_payload ->> 'counter_name', 'Counter ' || coalesce(v_payload ->> 'counter_number', '0')),
          (v_payload ->> 'department_id')::uuid,
          v_payload ->> 'operator_username',
          (v_payload ->> 'current_ticket_id')::uuid,
          v_payload ->> 'current_ticket_number',
          coalesce(v_payload ->> 'status', 'online'),
          v_occurred_at,
          v_aggregate_sequence,
          now()
        )
        on conflict (branch_id, counter_id) do update
        set
          counter_number = coalesce((excluded.counter_number), branch_current_counters.counter_number),
          counter_name = coalesce(excluded.counter_name, branch_current_counters.counter_name),
          department_id = coalesce(excluded.department_id, branch_current_counters.department_id),
          operator_username = coalesce(excluded.operator_username, branch_current_counters.operator_username),
          current_ticket_id = excluded.current_ticket_id,
          current_ticket_number = excluded.current_ticket_number,
          status = coalesce(excluded.status, branch_current_counters.status),
          last_seen_at = excluded.last_seen_at,
          aggregate_sequence = excluded.aggregate_sequence,
          updated_at = now()
        where branch_current_counters.aggregate_sequence <= excluded.aggregate_sequence;

      elsif v_aggregate_type = 'ticket' then
        v_summary_date := (v_occurred_at at time zone 'Asia/Karachi')::date;

        if v_event_type = 'ticket.created' then
          insert into public.branch_current_tickets (
            branch_id,
            ticket_id,
            ticket_number,
            department_id,
            status,
            priority,
            call_count,
            issued_at,
            aggregate_sequence,
            updated_at
          ) values (
            v_branch_id,
            v_aggregate_id,
            coalesce(v_payload ->> 'ticket_number', 'UNKNOWN'),
            coalesce((v_payload ->> 'department_id')::uuid, '00000000-0000-0000-0000-000000000000'::uuid),
            'waiting',
            coalesce(v_payload ->> 'priority', 'normal'),
            0,
            v_occurred_at,
            v_aggregate_sequence,
            now()
          )
          on conflict (branch_id, ticket_id) do update
          set
            ticket_number = excluded.ticket_number,
            department_id = excluded.department_id,
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          where branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

          -- Daily summary increment for issued
          insert into public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_issued, last_event_at, updated_at
          ) values (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          on conflict (branch_id, summary_date) do update
          set total_tickets_issued = branch_daily_summaries.total_tickets_issued + 1,
              last_event_at = excluded.last_event_at,
              updated_at = now();

        elsif v_event_type in ('ticket.called', 'ticket.recalled') then
          update public.branch_current_tickets
          set
            status = 'called',
            counter_id = coalesce((v_payload ->> 'counter_id')::uuid, counter_id),
            call_count = coalesce((v_payload ->> 'call_count')::int, call_count + 1),
            called_at = v_occurred_at,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

          if v_event_type = 'ticket.called' then
            insert into public.branch_daily_summaries (
              branch_id, summary_date, total_tickets_called, last_event_at, updated_at
            ) values (
              v_branch_id, v_summary_date, 1, v_occurred_at, now()
            )
            on conflict (branch_id, summary_date) do update
            set total_tickets_called = branch_daily_summaries.total_tickets_called + 1,
                last_event_at = excluded.last_event_at,
                updated_at = now();
          end if;

        elsif v_event_type = 'ticket.serving' then
          update public.branch_current_tickets
          set
            status = 'serving',
            counter_id = coalesce((v_payload ->> 'counter_id')::uuid, counter_id),
            served_at = v_occurred_at,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

          insert into public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_served, last_event_at, updated_at
          ) values (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          on conflict (branch_id, summary_date) do update
          set total_tickets_served = branch_daily_summaries.total_tickets_served + 1,
              last_event_at = excluded.last_event_at,
              updated_at = now();

        elsif v_event_type = 'ticket.completed' then
          update public.branch_current_tickets
          set
            status = 'completed',
            completed_at = v_occurred_at,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

          v_wait_sec := coalesce((v_payload ->> 'wait_duration_seconds')::int, 0);
          v_serv_sec := coalesce((v_payload ->> 'service_duration_seconds')::int, 0);

          insert into public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_completed,
            total_wait_duration_seconds, total_service_duration_seconds,
            last_event_at, updated_at
          ) values (
            v_branch_id, v_summary_date, 1, v_wait_sec, v_serv_sec, v_occurred_at, now()
          )
          on conflict (branch_id, summary_date) do update
          set total_tickets_completed = branch_daily_summaries.total_tickets_completed + 1,
              total_wait_duration_seconds = branch_daily_summaries.total_wait_duration_seconds + v_wait_sec,
              total_service_duration_seconds = branch_daily_summaries.total_service_duration_seconds + v_serv_sec,
              avg_wait_duration_seconds = round((branch_daily_summaries.total_wait_duration_seconds + v_wait_sec)::numeric / greatest(1, branch_daily_summaries.total_tickets_completed + 1), 2),
              avg_service_duration_seconds = round((branch_daily_summaries.total_service_duration_seconds + v_serv_sec)::numeric / greatest(1, branch_daily_summaries.total_tickets_completed + 1), 2),
              last_event_at = excluded.last_event_at,
              updated_at = now();

        elsif v_event_type = 'ticket.skipped' then
          update public.branch_current_tickets
          set
            status = 'skipped',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

          insert into public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_skipped, last_event_at, updated_at
          ) values (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          on conflict (branch_id, summary_date) do update
          set total_tickets_skipped = branch_daily_summaries.total_tickets_skipped + 1,
              last_event_at = excluded.last_event_at,
              updated_at = now();

        elsif v_event_type = 'ticket.held' then
          update public.branch_current_tickets
          set
            status = 'held',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

          insert into public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_held, last_event_at, updated_at
          ) values (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          on conflict (branch_id, summary_date) do update
          set total_tickets_held = branch_daily_summaries.total_tickets_held + 1,
              last_event_at = excluded.last_event_at,
              updated_at = now();

        elsif v_event_type = 'ticket.resumed' then
          update public.branch_current_tickets
          set
            status = 'called',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

        elsif v_event_type = 'ticket.transferred' then
          update public.branch_current_tickets
          set
            status = 'waiting',
            department_id = coalesce((v_payload ->> 'to_department_id')::uuid, department_id),
            counter_id = null,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

        elsif v_event_type = 'ticket.cleared_pending' then
          update public.branch_current_tickets
          set
            status = 'cleared',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;
        end if;
      end if;

    else
      -- Event ID already committed (deduplicated)
      v_duplicate_count := v_duplicate_count + 1;
    end if;
  end loop;

  -- 3. Update installation telemetry
  update public.branch_installations
  set last_heartbeat_at = now(),
      last_ingested_at = case when v_accepted_count > 0 then now() else last_ingested_at end,
      last_ip_address = coalesce(p_client_ip, last_ip_address),
      updated_at = now()
  where id = p_installation_id;

  -- 4. Return ACK JSON object
  return jsonb_build_object(
    'success', true,
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'accepted_count', v_accepted_count,
    'duplicate_count', v_duplicate_count,
    'accepted_ids', to_jsonb(v_accepted_ids),
    'server_time', now()
  );
end;
$$;

-- Explicit privilege grants on functions
revoke all on function public.admin_register_branch_installation(uuid, text, text, text) from public, anon;
grant execute on function public.admin_register_branch_installation(uuid, text, text, text) to authenticated;

revoke all on function public.admin_rotate_installation_key(uuid, text) from public, anon;
grant execute on function public.admin_rotate_installation_key(uuid, text) to authenticated;

revoke all on function public.admin_revoke_branch_installation(uuid, text) from public, anon;
grant execute on function public.admin_revoke_branch_installation(uuid, text) to authenticated;

revoke all on function public.admin_activate_branch_installation(uuid) from public, anon;
grant execute on function public.admin_activate_branch_installation(uuid) to authenticated;

revoke all on function public.admin_get_branch_installations(uuid) from public, anon;
grant execute on function public.admin_get_branch_installations(uuid) to authenticated;

-- Ingestion batch function is strictly server-side
revoke all on function public.ingest_branch_event_batch(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.ingest_branch_event_batch(uuid, jsonb, text) to service_role;

commit;
