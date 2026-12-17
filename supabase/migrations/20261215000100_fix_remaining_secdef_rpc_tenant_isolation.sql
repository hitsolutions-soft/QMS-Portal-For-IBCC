-- ============================================================================
-- Migration: 20261215000100_fix_remaining_secdef_rpc_tenant_isolation.sql
-- Description: Wave 1.1 — Complete Finding C-1 remediation across the 13
--              remaining SECURITY DEFINER RPCs that relied on unsafe
--              `current_user` authorization checks (where `current_user` is
--              always the function owner `postgres`, bypassing both AAL
--              verification and branch tenant isolation for all authenticated
--              callers).
--
-- Remediated RPCs (13):
--   Phase 05 Analytics & Export (6):
--     1. public.get_analytics_branch_comparison(date, date)
--     2. public.get_analytics_counter_utilization(uuid, date, date)
--     3. public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer)
--     4. public.get_analytics_sequence_reset_activity(uuid, date, date, integer, integer)
--     5. public.get_analytics_sync_health_history(uuid, date, date)
--     6. public.admin_audit_report_export(text, text, uuid, text, integer)
--   Phase 04 Live Monitoring & Audit Trail (7):
--     7. public.get_executive_metrics(uuid, date)
--     8. public.get_branch_monitoring_cards()
--     9. public.get_department_monitoring(uuid, date)
--    10. public.get_counter_monitoring(uuid)
--    11. public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer)
--    12. public.get_ticket_audit_trail(uuid)
--    13. public.get_counter_history(uuid)
--
-- Security Invariants:
--   - Zero `current_user` or `session_user` authorization checks.
--   - Verified `service_role` requires ALL THREE: JWT role = 'service_role',
--     auth.uid() IS NULL, and current_setting('role', true) = 'service_role'.
--   - Non-service_role callers MUST pass `private.is_aal_sufficient()`
--     (preserving permanent password-only AAL1 authentication).
--   - Authorized non-inactive branch scope (`v_allowed_branch_ids`) is resolved
--     once per call and enforced across EVERY CTE, scalar subquery, count,
--     and returned row.
--   - Exact function signatures, defaults, return types, ownership (`postgres`),
--     `SECURITY DEFINER`, `search_path = ''`, and execute privileges preserved.
-- ============================================================================

begin;

-- 0. Pre-flight ownership & BYPASSRLS assertion
do $$
declare
  v_owner_bypass boolean;
  v_owner_super boolean;
begin
  select r.rolbypassrls, r.rolsuper
  into v_owner_bypass, v_owner_super
  from pg_catalog.pg_roles r
  where r.rolname = 'postgres';

  if not found or not (coalesce(v_owner_bypass, false) or coalesce(v_owner_super, false)) then
    raise exception 'ABORT: Function owner role postgres lacks BYPASSRLS/SUPERUSER required for SECURITY DEFINER over FORCE RLS tables';
  end if;
end;
$$;

-- ============================================================================
-- 1. public.get_analytics_branch_comparison
-- ============================================================================
create or replace function public.get_analytics_branch_comparison(
  p_start_date date default null,
  p_end_date date default null
)
returns table (
  branch_id uuid,
  branch_code text,
  branch_name text,
  total_issued bigint,
  total_completed bigint,
  total_skipped bigint,
  total_held bigint,
  total_transferred bigint,
  total_cancelled bigint,
  completion_rate numeric,
  avg_wait_seconds numeric,
  p90_wait_seconds numeric,
  avg_service_seconds numeric,
  sla_breach_count bigint,
  sla_compliance_rate numeric,
  active_counters bigint,
  peak_hour text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start date := coalesce(p_start_date, (now() at time zone 'Asia/Karachi')::date - interval '29 days');
  v_end date := coalesce(p_end_date, (now() at time zone 'Asia/Karachi')::date);
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  return query
  select
    b.id as branch_id,
    b.code as branch_code,
    b.name as branch_name,
    coalesce(sum(bds.total_tickets_issued), 0)::bigint as total_issued,
    coalesce(sum(bds.total_tickets_completed), 0)::bigint as total_completed,
    coalesce(sum(bds.total_tickets_skipped), 0)::bigint as total_skipped,
    coalesce(sum(bds.total_tickets_held), 0)::bigint as total_held,
    (
      select count(*) from public.ingested_events ie
      where ie.branch_id = b.id
        and ie.branch_id = any(v_allowed_branch_ids)
        and ie.event_type = 'ticket.transferred'
        and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end
    )::bigint as total_transferred,
    (
      select count(*) from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and bct.status = 'cancelled'
        and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    )::bigint as total_cancelled,
    case
      when coalesce(sum(bds.total_tickets_issued), 0) > 0
      then round((coalesce(sum(bds.total_tickets_completed), 0)::numeric * 100.0) / sum(bds.total_tickets_issued), 1)
      else 0.0
    end as completion_rate,
    case
      when coalesce(sum(bds.total_tickets_completed), 0) > 0
      then round((coalesce(sum(bds.total_wait_duration_seconds), 0)::numeric) / sum(bds.total_tickets_completed), 1)
      else 0.0
    end as avg_wait_seconds,
    coalesce((
      select round(percentile_cont(0.90) within group (
        order by extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at))
      )::numeric, 1)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
        and (bct.called_at is not null or bct.served_at is not null or bct.completed_at is not null)
    ), 0.0) as p90_wait_seconds,
    case
      when coalesce(sum(bds.total_tickets_completed), 0) > 0
      then round((coalesce(sum(bds.total_service_duration_seconds), 0)::numeric) / sum(bds.total_tickets_completed), 1)
      else 0.0
    end as avg_service_seconds,
    (
      select count(*) from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
        and extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at)) > 900
    )::bigint as sla_breach_count,
    case
      when coalesce(sum(bds.total_tickets_called), 0) > 0
      then round(
        ((sum(bds.total_tickets_called) - (
          select count(*) from public.branch_current_tickets bct
          where bct.branch_id = b.id
            and bct.branch_id = any(v_allowed_branch_ids)
            and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
            and extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at)) > 900
        ))::numeric * 100.0) / sum(bds.total_tickets_called),
        1
      )
      else 100.0
    end as sla_compliance_rate,
    (
      select count(*) from public.branch_current_counters bcc
      where bcc.branch_id = b.id
        and bcc.branch_id = any(v_allowed_branch_ids)
        and bcc.status in ('online', 'serving', 'paused')
        and bcc.last_seen_at >= now() - interval '15 minutes'
    )::bigint as active_counters,
    coalesce((
      select to_char(date_trunc('hour', bct.issued_at at time zone 'Asia/Karachi'), 'HH24:00') || ' - ' || to_char(date_trunc('hour', bct.issued_at at time zone 'Asia/Karachi') + interval '1 hour', 'HH24:00')
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
      group by date_trunc('hour', bct.issued_at at time zone 'Asia/Karachi')
      order by count(*) desc
      limit 1
    ), 'N/A') as peak_hour
  from public.branches b
  left join public.branch_daily_summaries bds
    on bds.branch_id = b.id
   and bds.branch_id = any(v_allowed_branch_ids)
   and bds.summary_date between v_start and v_end
  where b.id = any(v_allowed_branch_ids)
  group by b.id, b.code, b.name
  order by total_issued desc, b.name asc;
end;
$$;

-- ============================================================================
-- 2. public.get_analytics_counter_utilization
-- ============================================================================
create or replace function public.get_analytics_counter_utilization(
  p_branch_id uuid default null,
  p_start_date date default null,
  p_end_date date default null
)
returns table (
  branch_id uuid,
  branch_name text,
  counter_id uuid,
  counter_number integer,
  counter_name text,
  department_name text,
  department_prefix text,
  operator_username text,
  tickets_served bigint,
  total_service_seconds bigint,
  avg_service_seconds numeric,
  status text,
  is_online boolean,
  last_seen_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start date := coalesce(p_start_date, (now() at time zone 'Asia/Karachi')::date - interval '29 days');
  v_end date := coalesce(p_end_date, (now() at time zone 'Asia/Karachi')::date);
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  return query
  select
    bcc.branch_id,
    b.name as branch_name,
    bcc.counter_id,
    bcc.counter_number,
    bcc.counter_name,
    coalesce(bd.name, 'Unassigned') as department_name,
    coalesce(bd.prefix, '—') as department_prefix,
    coalesce(bcc.operator_username, '—') as operator_username,
    coalesce(count(bct.ticket_id) filter (where bct.status = 'completed'), 0)::bigint as tickets_served,
    coalesce(sum(case when bct.status = 'completed' and bct.served_at is not null and bct.completed_at is not null then extract(epoch from (bct.completed_at - bct.served_at))::bigint else 0 end), 0)::bigint as total_service_seconds,
    round(coalesce(avg(case when bct.status = 'completed' and bct.served_at is not null and bct.completed_at is not null then extract(epoch from (bct.completed_at - bct.served_at)) else null end), 0)::numeric, 1) as avg_service_seconds,
    bcc.status,
    (bcc.status in ('online', 'serving', 'paused') and bcc.last_seen_at >= now() - interval '15 minutes') as is_online,
    bcc.last_seen_at
  from public.branch_current_counters bcc
  join public.branches b on b.id = bcc.branch_id
  left join public.branch_departments bd
    on bd.branch_id = bcc.branch_id
   and bd.department_id = bcc.department_id
  left join public.branch_current_tickets bct
    on bct.branch_id = bcc.branch_id
   and bct.branch_id = any(v_allowed_branch_ids)
   and bct.counter_id = bcc.counter_id
   and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
  where bcc.branch_id = any(v_allowed_branch_ids)
  group by bcc.branch_id, b.name, bcc.counter_id, bcc.counter_number, bcc.counter_name, bd.name, bd.prefix, bcc.operator_username, bcc.status, bcc.last_seen_at
  order by b.name asc, bcc.counter_number asc;
end;
$$;

-- ============================================================================
-- 3. public.get_analytics_ticket_lifecycle
-- ============================================================================
create or replace function public.get_analytics_ticket_lifecycle(
  p_branch_id uuid default null,
  p_department_id uuid default null,
  p_status text default null,
  p_start_date date default null,
  p_end_date date default null,
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  ticket_id uuid,
  branch_id uuid,
  branch_name text,
  ticket_number text,
  department_name text,
  department_prefix text,
  counter_name text,
  counter_number integer,
  status text,
  priority text,
  call_count integer,
  issued_at timestamptz,
  called_at timestamptz,
  served_at timestamptz,
  completed_at timestamptz,
  wait_duration_seconds numeric,
  service_duration_seconds numeric,
  total_duration_seconds numeric,
  total_records bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start date := coalesce(p_start_date, (now() at time zone 'Asia/Karachi')::date - interval '29 days');
  v_end date := coalesce(p_end_date, (now() at time zone 'Asia/Karachi')::date);
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
  v_total bigint;
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  select count(*)
  into v_total
  from public.branch_current_tickets bct
  join public.branches b on b.id = bct.branch_id
  left join public.branch_departments bd on bd.branch_id = bct.branch_id and bd.department_id = bct.department_id
  where bct.branch_id = any(v_allowed_branch_ids)
    and (p_department_id is null or bct.department_id = p_department_id)
    and (p_status is null or p_status = 'all' or bct.status = p_status)
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (
      p_search is null
      or p_search = ''
      or bct.ticket_number ilike '%' || trim(p_search) || '%'
      or coalesce(bd.name, '') ilike '%' || trim(p_search) || '%'
    );

  return query
  select
    bct.ticket_id,
    bct.branch_id,
    b.name as branch_name,
    bct.ticket_number,
    coalesce(bd.name, 'General Department') as department_name,
    coalesce(bd.prefix, '—') as department_prefix,
    coalesce(bcc.counter_name, '—') as counter_name,
    bcc.counter_number,
    bct.status,
    bct.priority,
    bct.call_count,
    bct.issued_at,
    bct.called_at,
    bct.served_at,
    bct.completed_at,
    case
      when bct.called_at is not null or bct.served_at is not null or bct.completed_at is not null
      then round(extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at))::numeric, 1)
      else null
    end as wait_duration_seconds,
    case
      when bct.served_at is not null and bct.completed_at is not null
      then round(extract(epoch from (bct.completed_at - bct.served_at))::numeric, 1)
      else null
    end as service_duration_seconds,
    case
      when bct.completed_at is not null
      then round(extract(epoch from (bct.completed_at - bct.issued_at))::numeric, 1)
      else null
    end as total_duration_seconds,
    v_total as total_records
  from public.branch_current_tickets bct
  join public.branches b on b.id = bct.branch_id
  left join public.branch_departments bd on bd.branch_id = bct.branch_id and bd.department_id = bct.department_id
  left join public.branch_current_counters bcc on bcc.branch_id = bct.branch_id and bcc.counter_id = bct.counter_id
  where bct.branch_id = any(v_allowed_branch_ids)
    and (p_department_id is null or bct.department_id = p_department_id)
    and (p_status is null or p_status = 'all' or bct.status = p_status)
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (
      p_search is null
      or p_search = ''
      or bct.ticket_number ilike '%' || trim(p_search) || '%'
      or coalesce(bd.name, '') ilike '%' || trim(p_search) || '%'
    )
  order by bct.issued_at desc
  limit coalesce(p_limit, 50)
  offset coalesce(p_offset, 0);
end;
$$;

-- ============================================================================
-- 4. public.get_analytics_sequence_reset_activity
-- ============================================================================
create or replace function public.get_analytics_sequence_reset_activity(
  p_branch_id uuid default null,
  p_start_date date default null,
  p_end_date date default null,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  event_id uuid,
  branch_id uuid,
  branch_name text,
  event_type text,
  occurred_at timestamptz,
  ingested_at timestamptz,
  actor_username text,
  actor_type text,
  reset_reason text,
  previous_sequence text,
  new_sequence text,
  client_ip text,
  total_records bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start date := coalesce(p_start_date, (now() at time zone 'Asia/Karachi')::date - interval '29 days');
  v_end date := coalesce(p_end_date, (now() at time zone 'Asia/Karachi')::date);
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
  v_total bigint;
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  select count(*)
  into v_total
  from public.ingested_events ie
  where ie.branch_id = any(v_allowed_branch_ids)
    and ie.event_type in ('sequence.reset', 'sequence.global_reset')
    and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end;

  return query
  select
    ie.event_id,
    ie.branch_id,
    b.name as branch_name,
    ie.event_type,
    ie.occurred_at,
    ie.ingested_at,
    coalesce(ie.actor ->> 'username', 'system') as actor_username,
    coalesce(ie.actor ->> 'type', 'system') as actor_type,
    coalesce(ie.payload ->> 'reset_reason', 'Scheduled daily reset') as reset_reason,
    coalesce(ie.payload ->> 'previous_sequence', '0') as previous_sequence,
    coalesce(ie.payload ->> 'new_sequence', '0') as new_sequence,
    ie.metadata ->> 'client_ip' as client_ip,
    v_total as total_records
  from public.ingested_events ie
  join public.branches b on b.id = ie.branch_id
  where ie.branch_id = any(v_allowed_branch_ids)
    and ie.event_type in ('sequence.reset', 'sequence.global_reset')
    and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end
  order by ie.occurred_at desc
  limit coalesce(p_limit, 50)
  offset coalesce(p_offset, 0);
end;
$$;

-- ============================================================================
-- 5. public.get_analytics_sync_health_history
-- ============================================================================
create or replace function public.get_analytics_sync_health_history(
  p_branch_id uuid default null,
  p_start_date date default null,
  p_end_date date default null
)
returns table (
  branch_id uuid,
  branch_name text,
  branch_code text,
  installation_id uuid,
  installation_code text,
  display_name text,
  status text,
  is_connected boolean,
  last_heartbeat_at timestamptz,
  last_ingested_at timestamptz,
  heartbeat_latency_seconds bigint,
  events_ingested_period bigint,
  last_ip_address text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start date := coalesce(p_start_date, (now() at time zone 'Asia/Karachi')::date - interval '29 days');
  v_end date := coalesce(p_end_date, (now() at time zone 'Asia/Karachi')::date);
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  return query
  select
    b.id as branch_id,
    b.name as branch_name,
    b.code as branch_code,
    bit.installation_id,
    bit.installation_code,
    bit.display_name,
    bit.status::text,
    coalesce(bit.status = 'active' and bit.last_heartbeat_at >= now() - interval '5 minutes', false) as is_connected,
    bit.last_heartbeat_at,
    bit.last_ingested_at,
    case
      when bit.last_heartbeat_at is not null
      then extract(epoch from (now() - bit.last_heartbeat_at))::bigint
      else null
    end as heartbeat_latency_seconds,
    coalesce((
      select count(*)
      from public.ingested_events ie
      where ie.installation_id = bit.installation_id
        and ie.branch_id = b.id
        and ie.branch_id = any(v_allowed_branch_ids)
        and (ie.ingested_at at time zone 'Asia/Karachi')::date between v_start and v_end
    ), 0)::bigint as events_ingested_period,
    bit.last_ip_address
  from public.branches b
  join public.branch_installation_telemetry bit on bit.branch_id = b.id
  where b.id = any(v_allowed_branch_ids)
  order by b.name asc, bit.display_name asc;
end;
$$;

-- ============================================================================
-- 6. public.admin_audit_report_export
-- ============================================================================
create or replace function public.admin_audit_report_export(
  p_report_type text,
  p_format text,
  p_branch_id uuid default null,
  p_date_range text default null,
  p_record_count integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
  v_effective_branch_id uuid := p_branch_id;
  v_actor_type public.audit_actor_type := 'user'::public.audit_actor_type;
  v_audit_id uuid;
begin
  if v_is_service_role then
    v_actor_type := 'system'::public.audit_actor_type;
  else
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;

    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );

    if not v_has_global_access then
      select coalesce(array_agg(b.id), '{}'::uuid[])
      into v_allowed_branch_ids
      from public.branches b
      where b.status <> 'inactive'::public.branch_status
        and v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id));

      if p_branch_id is not null then
        if not (p_branch_id = any(v_allowed_branch_ids)) then
          raise exception 'Permission denied: Not authorized to audit report export for this branch.';
        end if;
        v_effective_branch_id := p_branch_id;
      else
        if coalesce(array_length(v_allowed_branch_ids, 1), 0) = 0 then
          raise exception 'Permission denied: Not authorized to export reports.';
        end if;
        -- Single-branch users exporting without explicit branch_id get attributed to their branch
        if array_length(v_allowed_branch_ids, 1) = 1 then
          v_effective_branch_id := v_allowed_branch_ids[1];
        else
          v_effective_branch_id := null;
        end if;
      end if;
    end if;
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
    v_effective_branch_id,
    case when v_is_service_role then null else v_caller_uid end,
    v_actor_type,
    'report.exported',
    'report',
    left(coalesce(nullif(btrim(p_report_type), ''), 'unspecified'), 160),
    'success',
    jsonb_build_object(
      'report_type', p_report_type,
      'format', p_format,
      'date_range', coalesce(p_date_range, 'unspecified'),
      'record_count', coalesce(p_record_count, 0),
      'exported_at', now()
    )
  )
  returning id into v_audit_id;

  return jsonb_build_object(
    'success', true,
    'audit_id', v_audit_id,
    'logged_at', now()
  );
end;
$$;

-- ============================================================================
-- 7. public.get_executive_metrics
-- ============================================================================
create or replace function public.get_executive_metrics(
  p_branch_id uuid default null,
  p_summary_date date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
  v_res jsonb;
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  with scoped_branches as (
    select
      b.id,
      b.status,
      coalesce(nullif(btrim(b.timezone), ''), 'Asia/Karachi') as effective_timezone,
      coalesce(
        p_summary_date,
        (now() at time zone coalesce(nullif(btrim(b.timezone), ''), 'Asia/Karachi'))::date
      ) as operational_date
    from public.branches b
    where b.id = any(v_allowed_branch_ids)
  ),
  branch_stats as (
    select
      count(*) as total_branches,
      count(*) filter (where sb.status = 'active'::public.branch_status) as active_branches,
      count(*) filter (
        where exists (
          select 1
          from public.branch_installations bi
          where bi.branch_id = sb.id
            and bi.status = 'active'
            and bi.last_heartbeat_at >= now() - interval '5 minutes'
        )
      ) as connected_branches,
      count(*) filter (
        where not exists (
          select 1
          from public.branch_installations bi
          where bi.branch_id = sb.id
            and bi.status = 'active'
            and bi.last_heartbeat_at >= now() - interval '5 minutes'
        )
      ) as offline_branches
    from scoped_branches sb
  ),
  ticket_stats as (
    select
      count(*) filter (
        where (bct.issued_at at time zone sb.effective_timezone)::date = sb.operational_date
          and bct.status in ('waiting', 'called', 'serving', 'held')
      ) as active_tickets,
      count(*) filter (
        where (bct.issued_at at time zone sb.effective_timezone)::date = sb.operational_date
          and bct.status = 'waiting'
      ) as waiting_tickets,
      count(*) filter (
        where (bct.issued_at at time zone sb.effective_timezone)::date = sb.operational_date
          and bct.status = 'serving'
      ) as serving_tickets,
      count(*) filter (
        where (bct.issued_at at time zone sb.effective_timezone)::date = sb.operational_date
          and bct.status = 'held'
      ) as held_tickets,
      count(*) filter (
        where (bct.issued_at at time zone sb.effective_timezone)::date < sb.operational_date
          and bct.status in ('waiting', 'called', 'serving', 'held')
      ) as stale_unresolved_tickets
    from public.branch_current_tickets bct
    join scoped_branches sb on sb.id = bct.branch_id
  ),
  counter_stats as (
    select
      count(*) filter (
        where bcc.status in ('online', 'serving', 'paused')
          and bcc.last_seen_at >= now() - interval '15 minutes'
      ) as active_counters,
      count(*) filter (
        where bcc.status in ('offline', 'closed')
          or bcc.last_seen_at < now() - interval '15 minutes'
      ) as offline_counters
    from public.branch_current_counters bcc
    join scoped_branches sb on sb.id = bcc.branch_id
  ),
  summary_stats as (
    select
      coalesce(sum(bds.total_tickets_completed), 0) as completed_today,
      coalesce(sum(bds.total_tickets_skipped), 0) as skipped_today,
      coalesce(sum(bds.total_tickets_issued), 0) as issued_today,
      coalesce(
        round(
          avg(bds.avg_wait_duration_seconds) filter (where bds.total_tickets_completed > 0)::numeric,
          1
        ),
        0
      ) as avg_wait_seconds
    from public.branch_daily_summaries bds
    join scoped_branches sb on sb.id = bds.branch_id
    where bds.summary_date = sb.operational_date
  )
  select jsonb_build_object(
    'total_branches', bs.total_branches,
    'active_branches', bs.active_branches,
    'connected_branches', bs.connected_branches,
    'offline_branches', bs.offline_branches,
    'active_tickets', ts.active_tickets,
    'waiting_tickets', ts.waiting_tickets,
    'serving_tickets', ts.serving_tickets,
    'held_tickets', ts.held_tickets,
    'stale_unresolved_tickets', ts.stale_unresolved_tickets,
    'active_counters', cs.active_counters,
    'offline_counters', cs.offline_counters,
    'completed_today', ss.completed_today,
    'skipped_today', ss.skipped_today,
    'issued_today', ss.issued_today,
    'avg_wait_seconds', ss.avg_wait_seconds
  )
  into v_res
  from branch_stats bs
  cross join ticket_stats ts
  cross join counter_stats cs
  cross join summary_stats ss;

  return v_res;
end;
$$;

-- ============================================================================
-- 8. public.get_branch_monitoring_cards
-- ============================================================================
create or replace function public.get_branch_monitoring_cards()
returns table (
  branch_id uuid,
  branch_code text,
  branch_name text,
  branch_status public.branch_status,
  timezone text,
  is_connected boolean,
  last_heartbeat_at timestamptz,
  last_ingested_at timestamptz,
  last_ip_address text,
  installation_id uuid,
  installation_code text,
  installation_display_name text,
  total_departments bigint,
  total_counters bigint,
  active_counters bigint,
  active_tickets bigint,
  waiting_tickets bigint,
  serving_tickets bigint,
  completed_today bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  return query
  select
    b.id as branch_id,
    b.code as branch_code,
    b.name as branch_name,
    b.status as branch_status,
    b.timezone,
    coalesce(bi.status = 'active' and bi.last_heartbeat_at >= now() - interval '5 minutes', false) as is_connected,
    bi.last_heartbeat_at,
    bi.last_ingested_at,
    bi.last_ip_address,
    bi.id as installation_id,
    bi.installation_code,
    bi.display_name as installation_display_name,
    (select count(*) from public.branch_departments bd where bd.branch_id = b.id and bd.branch_id = any(v_allowed_branch_ids)) as total_departments,
    (select count(*) from public.branch_current_counters bcc where bcc.branch_id = b.id and bcc.branch_id = any(v_allowed_branch_ids)) as total_counters,
    (select count(*) from public.branch_current_counters bcc where bcc.branch_id = b.id and bcc.branch_id = any(v_allowed_branch_ids) and bcc.status in ('online', 'serving', 'paused') and bcc.last_seen_at >= now() - interval '15 minutes') as active_counters,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and bct.status in ('waiting', 'called', 'serving', 'held')
        and (bct.issued_at at time zone tz.effective_timezone)::date = tz.operational_date
    ) as active_tickets,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and bct.status = 'waiting'
        and (bct.issued_at at time zone tz.effective_timezone)::date = tz.operational_date
    ) as waiting_tickets,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and bct.status = 'serving'
        and (bct.issued_at at time zone tz.effective_timezone)::date = tz.operational_date
    ) as serving_tickets,
    coalesce((
      select sum(bds.total_tickets_completed)
      from public.branch_daily_summaries bds
      where bds.branch_id = b.id
        and bds.branch_id = any(v_allowed_branch_ids)
        and bds.summary_date = tz.operational_date
    ), 0::bigint) as completed_today
  from public.branches b
  cross join lateral (
    select
      coalesce(nullif(btrim(b.timezone), ''), 'Asia/Karachi') as effective_timezone,
      (now() at time zone coalesce(nullif(btrim(b.timezone), ''), 'Asia/Karachi'))::date as operational_date
  ) tz
  left join lateral (
    select * from public.branch_installations i
    where i.branch_id = b.id
      and i.branch_id = any(v_allowed_branch_ids)
    order by i.status = 'active' desc, i.last_heartbeat_at desc nulls last
    limit 1
  ) bi on true
  where b.id = any(v_allowed_branch_ids)
  order by b.name asc;
end;
$$;

-- ============================================================================
-- 9. public.get_department_monitoring
-- ============================================================================
create or replace function public.get_department_monitoring(
  p_branch_id uuid default null,
  p_date date default null
)
returns table (
  branch_id uuid,
  branch_name text,
  department_id uuid,
  department_name text,
  department_prefix text,
  department_code text,
  waiting_tickets bigint,
  serving_tickets bigint,
  completed_tickets bigint,
  skipped_tickets bigint,
  held_tickets bigint,
  active_counters bigint,
  avg_wait_seconds numeric,
  currently_serving_tickets text[]
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_date date := coalesce(p_date, (now() at time zone 'Asia/Karachi')::date);
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  return query
  select
    bd.branch_id,
    b.name as branch_name,
    bd.department_id,
    bd.name as department_name,
    bd.prefix as department_prefix,
    bd.code as department_code,
    coalesce(count(bct.ticket_id) filter (where bct.status = 'waiting'), 0)::bigint as waiting_tickets,
    coalesce(count(bct.ticket_id) filter (where bct.status = 'serving'), 0)::bigint as serving_tickets,
    coalesce(count(bct.ticket_id) filter (where bct.status = 'completed'), 0)::bigint as completed_tickets,
    coalesce(count(bct.ticket_id) filter (where bct.status = 'skipped'), 0)::bigint as skipped_tickets,
    coalesce(count(bct.ticket_id) filter (where bct.status = 'held'), 0)::bigint as held_tickets,
    (
      select count(*) from public.branch_current_counters bcc
      where bcc.branch_id = bd.branch_id
        and bcc.branch_id = any(v_allowed_branch_ids)
        and bcc.department_id = bd.department_id
        and bcc.status in ('online', 'serving', 'paused')
        and bcc.last_seen_at >= now() - interval '15 minutes'
    )::bigint as active_counters,
    coalesce((
      select bds.avg_wait_duration_seconds from public.branch_daily_summaries bds
      where bds.branch_id = bd.branch_id
        and bds.branch_id = any(v_allowed_branch_ids)
        and bds.summary_date = v_date
    ), 0)::numeric as avg_wait_seconds,
    coalesce(
      array_agg(bct.ticket_number order by bct.served_at desc) filter (where bct.status = 'serving'),
      '{}'::text[]
    ) as currently_serving_tickets
  from public.branch_departments bd
  join public.branches b on b.id = bd.branch_id
  left join public.branch_current_tickets bct
    on bct.branch_id = bd.branch_id
   and bct.branch_id = any(v_allowed_branch_ids)
   and bct.department_id = bd.department_id
  where bd.branch_id = any(v_allowed_branch_ids)
  group by bd.branch_id, b.name, bd.department_id, bd.name, bd.prefix, bd.code
  order by b.name asc, bd.name asc;
end;
$$;

-- ============================================================================
-- 10. public.get_counter_monitoring
-- ============================================================================
create or replace function public.get_counter_monitoring(
  p_branch_id uuid default null
)
returns table (
  branch_id uuid,
  branch_name text,
  counter_id uuid,
  counter_number integer,
  counter_name text,
  department_id uuid,
  department_name text,
  department_prefix text,
  operator_username text,
  current_ticket_id uuid,
  current_ticket_number text,
  status text,
  is_online boolean,
  last_seen_at timestamptz,
  offline_duration_seconds bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  return query
  select
    bcc.branch_id,
    b.name as branch_name,
    bcc.counter_id,
    bcc.counter_number,
    bcc.counter_name,
    bcc.department_id,
    coalesce(bd.name, 'Unassigned') as department_name,
    coalesce(bd.prefix, '—') as department_prefix,
    bcc.operator_username,
    bcc.current_ticket_id,
    bcc.current_ticket_number,
    bcc.status,
    (bcc.status in ('online', 'serving', 'paused') and bcc.last_seen_at >= now() - interval '15 minutes') as is_online,
    bcc.last_seen_at,
    case
      when bcc.status in ('offline', 'closed') or bcc.last_seen_at < now() - interval '15 minutes'
      then extract(epoch from (now() - bcc.last_seen_at))::bigint
      else 0::bigint
    end as offline_duration_seconds
  from public.branch_current_counters bcc
  join public.branches b on b.id = bcc.branch_id
  left join public.branch_departments bd
    on bd.branch_id = bcc.branch_id
   and bd.department_id = bcc.department_id
  where bcc.branch_id = any(v_allowed_branch_ids)
  order by b.name asc, bcc.counter_number asc;
end;
$$;

-- ============================================================================
-- 11. public.get_ticket_central_registry
-- ============================================================================
create or replace function public.get_ticket_central_registry(
  p_branch_id uuid default null,
  p_department_id uuid default null,
  p_status text default null,
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  branch_id uuid,
  branch_name text,
  ticket_id uuid,
  ticket_number text,
  department_id uuid,
  department_name text,
  department_prefix text,
  counter_id uuid,
  counter_name text,
  counter_number integer,
  status text,
  priority text,
  call_count integer,
  issued_at timestamptz,
  called_at timestamptz,
  served_at timestamptz,
  completed_at timestamptz,
  total_records bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
  v_total bigint;
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (p_branch_id is null or b.id = p_branch_id)
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  select count(*)
  into v_total
  from public.branch_current_tickets bct
  join public.branches b on b.id = bct.branch_id
  left join public.branch_departments bd on bd.branch_id = bct.branch_id and bd.department_id = bct.department_id
  where bct.branch_id = any(v_allowed_branch_ids)
    and (p_department_id is null or bct.department_id = p_department_id)
    and (p_status is null or p_status = 'all' or bct.status = p_status)
    and (
      p_search is null
      or p_search = ''
      or bct.ticket_number ilike '%' || trim(p_search) || '%'
      or coalesce(bd.name, '') ilike '%' || trim(p_search) || '%'
    );

  return query
  select
    bct.branch_id,
    b.name as branch_name,
    bct.ticket_id,
    bct.ticket_number,
    bct.department_id,
    coalesce(bd.name, 'General Department') as department_name,
    coalesce(bd.prefix, '—') as department_prefix,
    bct.counter_id,
    coalesce(bcc.counter_name, '—') as counter_name,
    bcc.counter_number,
    bct.status,
    bct.priority,
    bct.call_count,
    bct.issued_at,
    bct.called_at,
    bct.served_at,
    bct.completed_at,
    v_total as total_records
  from public.branch_current_tickets bct
  join public.branches b on b.id = bct.branch_id
  left join public.branch_departments bd on bd.branch_id = bct.branch_id and bd.department_id = bct.department_id
  left join public.branch_current_counters bcc on bcc.branch_id = bct.branch_id and bcc.counter_id = bct.counter_id
  where bct.branch_id = any(v_allowed_branch_ids)
    and (p_department_id is null or bct.department_id = p_department_id)
    and (p_status is null or p_status = 'all' or bct.status = p_status)
    and (
      p_search is null
      or p_search = ''
      or bct.ticket_number ilike '%' || trim(p_search) || '%'
      or coalesce(bd.name, '') ilike '%' || trim(p_search) || '%'
    )
  order by bct.updated_at desc
  limit coalesce(p_limit, 50)
  offset coalesce(p_offset, 0);
end;
$$;

-- ============================================================================
-- 12. public.get_ticket_audit_trail
-- ============================================================================
create or replace function public.get_ticket_audit_trail(
  p_ticket_id uuid
)
returns table (
  event_id uuid,
  event_type text,
  occurred_at timestamptz,
  ingested_at timestamptz,
  actor jsonb,
  payload jsonb,
  metadata jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  if p_ticket_id is null then
    return;
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  if not exists (
    select 1
    from public.ingested_events ie
    where ie.aggregate_id = p_ticket_id
      and ie.aggregate_type = 'ticket'
  ) then
    return;
  end if;

  if exists (
    select 1
    from public.ingested_events ie
    where ie.aggregate_id = p_ticket_id
      and ie.aggregate_type = 'ticket'
      and not (ie.branch_id = any(v_allowed_branch_ids))
  ) then
    raise exception 'Permission denied: Not authorized to view audit trail for this branch.';
  end if;

  return query
  select
    ie.event_id,
    ie.event_type,
    ie.occurred_at,
    ie.ingested_at,
    ie.actor,
    ie.payload,
    ie.metadata
  from public.ingested_events ie
  where ie.aggregate_id = p_ticket_id
    and ie.aggregate_type = 'ticket'
    and ie.branch_id = any(v_allowed_branch_ids)
  order by ie.aggregate_sequence asc, ie.occurred_at asc;
end;
$$;

-- ============================================================================
-- 13. public.get_counter_history
-- ============================================================================
create or replace function public.get_counter_history(
  p_counter_id uuid
)
returns table (
  event_id uuid,
  event_type text,
  occurred_at timestamptz,
  ingested_at timestamptz,
  actor jsonb,
  payload jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jwt_role text := coalesce((select auth.jwt() ->> 'role'), '');
  v_caller_uid uuid := (select auth.uid());
  v_is_service_role boolean := (
    v_jwt_role = 'service_role'
    and v_caller_uid is null
    and coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
  );
  v_has_global_access boolean := false;
  v_allowed_branch_ids uuid[];
begin
  if not v_is_service_role then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Authenticated active session is required.';
    end if;
    v_has_global_access := (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
    );
  end if;

  if p_counter_id is null then
    return;
  end if;

  select coalesce(array_agg(b.id), '{}'::uuid[])
  into v_allowed_branch_ids
  from public.branches b
  where b.status <> 'inactive'::public.branch_status
    and (
      v_is_service_role
      or v_has_global_access
      or (
        v_jwt_role = 'authenticated'
        and v_caller_uid is not null
        and (select private.is_active_branch_member(b.id))
      )
    );

  if not exists (
    select 1
    from public.ingested_events ie
    where ie.aggregate_id = p_counter_id
      and ie.aggregate_type = 'counter'
  ) then
    return;
  end if;

  if exists (
    select 1
    from public.ingested_events ie
    where ie.aggregate_id = p_counter_id
      and ie.aggregate_type = 'counter'
      and not (ie.branch_id = any(v_allowed_branch_ids))
  ) then
    raise exception 'Permission denied: Not authorized to view counter history for this branch.';
  end if;

  return query
  select
    ie.event_id,
    ie.event_type,
    ie.occurred_at,
    ie.ingested_at,
    ie.actor,
    ie.payload
  from public.ingested_events ie
  where ie.aggregate_id = p_counter_id
    and ie.aggregate_type = 'counter'
    and ie.branch_id = any(v_allowed_branch_ids)
  order by ie.occurred_at desc
  limit 50;
end;
$$;

-- ============================================================================
-- 14. Ownership & Explicit Execute Privileges (All 13 Functions)
-- ============================================================================
alter function public.get_analytics_branch_comparison(date, date) owner to postgres;
revoke all on function public.get_analytics_branch_comparison(date, date) from public, anon;
grant execute on function public.get_analytics_branch_comparison(date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_analytics_counter_utilization(uuid, date, date) owner to postgres;
revoke all on function public.get_analytics_counter_utilization(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_counter_utilization(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer) owner to postgres;
revoke all on function public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer) from public, anon;
grant execute on function public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_analytics_sequence_reset_activity(uuid, date, date, integer, integer) owner to postgres;
revoke all on function public.get_analytics_sequence_reset_activity(uuid, date, date, integer, integer) from public, anon;
grant execute on function public.get_analytics_sequence_reset_activity(uuid, date, date, integer, integer)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_analytics_sync_health_history(uuid, date, date) owner to postgres;
revoke all on function public.get_analytics_sync_health_history(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_sync_health_history(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.admin_audit_report_export(text, text, uuid, text, integer) owner to postgres;
revoke all on function public.admin_audit_report_export(text, text, uuid, text, integer) from public, anon;
grant execute on function public.admin_audit_report_export(text, text, uuid, text, integer)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_executive_metrics(uuid, date) owner to postgres;
revoke all on function public.get_executive_metrics(uuid, date) from public, anon;
grant execute on function public.get_executive_metrics(uuid, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_branch_monitoring_cards() owner to postgres;
revoke all on function public.get_branch_monitoring_cards() from public, anon;
grant execute on function public.get_branch_monitoring_cards()
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_department_monitoring(uuid, date) owner to postgres;
revoke all on function public.get_department_monitoring(uuid, date) from public, anon;
grant execute on function public.get_department_monitoring(uuid, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_counter_monitoring(uuid) owner to postgres;
revoke all on function public.get_counter_monitoring(uuid) from public, anon;
grant execute on function public.get_counter_monitoring(uuid)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer) owner to postgres;
revoke all on function public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer) from public, anon;
grant execute on function public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_ticket_audit_trail(uuid) owner to postgres;
revoke all on function public.get_ticket_audit_trail(uuid) from public, anon;
grant execute on function public.get_ticket_audit_trail(uuid)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_counter_history(uuid) owner to postgres;
revoke all on function public.get_counter_history(uuid) from public, anon;
grant execute on function public.get_counter_history(uuid)
  to postgres, service_role, authenticated, supabase_read_only_user;

-- ============================================================================
-- 15. Transactional Catalog Security Assertions (All 13 Remediated RPCs)
-- ============================================================================
do $$
declare
  v_sig text;
  v_secdef boolean;
  v_owner text;
  v_config text[];
  v_uses_unsafe_user boolean;
begin
  foreach v_sig in array array[
    'public.get_analytics_branch_comparison(date, date)',
    'public.get_analytics_counter_utilization(uuid, date, date)',
    'public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer)',
    'public.get_analytics_sequence_reset_activity(uuid, date, date, integer, integer)',
    'public.get_analytics_sync_health_history(uuid, date, date)',
    'public.admin_audit_report_export(text, text, uuid, text, integer)',
    'public.get_executive_metrics(uuid, date)',
    'public.get_branch_monitoring_cards()',
    'public.get_department_monitoring(uuid, date)',
    'public.get_counter_monitoring(uuid)',
    'public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer)',
    'public.get_ticket_audit_trail(uuid)',
    'public.get_counter_history(uuid)'
  ] loop
    select
      p.prosecdef,
      pg_get_userbyid(p.proowner),
      p.proconfig,
      (p.prosrc ~* '\m(current_user|session_user)\M')
    into v_secdef, v_owner, v_config, v_uses_unsafe_user
    from pg_catalog.pg_proc p
    where p.oid = v_sig::regprocedure;

    if v_secdef is distinct from true then
      raise exception 'C-1 assertion failed: % is not SECURITY DEFINER', v_sig;
    end if;
    if v_owner is distinct from 'postgres' then
      raise exception 'C-1 assertion failed: % owner is % (expected postgres)', v_sig, coalesce(v_owner, 'NULL');
    end if;
    if not ('search_path=""' = any(coalesce(v_config, '{}'::text[]))) then
      raise exception 'C-1 assertion failed: % missing pinned search_path=""', v_sig;
    end if;
    if v_uses_unsafe_user then
      raise exception 'C-1 assertion failed: % still references current_user or session_user', v_sig;
    end if;
    if has_function_privilege('anon', v_sig, 'EXECUTE') then
      raise exception 'C-1 assertion failed: anon must not have EXECUTE on %', v_sig;
    end if;
    if has_function_privilege('public', v_sig, 'EXECUTE') then
      raise exception 'C-1 assertion failed: PUBLIC must not have EXECUTE on %', v_sig;
    end if;
  end loop;
end;
$$;

commit;
