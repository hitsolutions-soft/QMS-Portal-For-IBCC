-- ============================================================================
-- Migration: 20261214000100_fix_analytics_rpc_tenant_isolation.sql
-- Description: Remediate Finding C-1 (cross-branch analytics data leakage) in
--              public.get_analytics_executive_summary() and
--              public.get_analytics_department_workload().
--
-- Fixes:
--   1. Remove all `current_user`-based authorization inside SECURITY DEFINER
--      functions (where `current_user` is always the definer `postgres`).
--      Resolve caller identity strictly from validated Supabase JWT claims
--      (`auth.jwt()`, `auth.uid()`), explicit `service_role` verification,
--      and trusted `private.has_global_role()` / `private.is_active_branch_member()`.
--   2. Resolve authorized, non-inactive branch IDs once per call enforcing
--      b.status <> 'inactive'::public.branch_status and tenant authorization.
--   3. Enforce branch_id = any(v_allowed_branch_ids) across EVERY query and
--      scalar subquery inside get_analytics_executive_summary() (percentiles,
--      daily summaries, total_cancelled, total_transferred, sla_breach_count,
--      sla_compliance_rate, data_freshness_time, daily_trends).
--   4. Enforce branch_id = any(v_allowed_branch_ids) across EVERY query and
--      scalar subquery inside get_analytics_department_workload() (including
--      v_total_branch_tickets denominator, department rows, p90_wait_seconds,
--      and active_counters).
--
-- Preserves:
--   - Exact function signatures, parameter defaults, and return types
--   - Function ownership (`postgres`), SECURITY DEFINER, and pinned `search_path = ''`
--   - Password-only AAL1 authentication via `private.is_aal_sufficient()`
--   - Super Admin / Head Office global analytics and authorized branch access
-- ============================================================================

begin;

create or replace function public.get_analytics_executive_summary(
  p_branch_id uuid default null,
  p_start_date date default null,
  p_end_date date default null
)
returns jsonb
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
  v_total_cancelled bigint := 0;
  v_total_transferred bigint := 0;
  v_sla_breach_count bigint := 0;
  v_summary jsonb;
  v_daily_trends jsonb;
  v_freshness timestamptz;
  v_gen_time timestamptz := now();
  v_p50 numeric;
  v_p75 numeric;
  v_p90 numeric;
  v_p95 numeric;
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

  -- Resolve authorized, non-inactive branch scope once for every query below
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

  -- 1. Compute Percentile Wait Durations from scoped tickets in period
  select
    round(coalesce(percentile_cont(0.50) within group (
      order by extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at))
    ), 0)::numeric, 1),
    round(coalesce(percentile_cont(0.75) within group (
      order by extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at))
    ), 0)::numeric, 1),
    round(coalesce(percentile_cont(0.90) within group (
      order by extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at))
    ), 0)::numeric, 1),
    round(coalesce(percentile_cont(0.95) within group (
      order by extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at))
    ), 0)::numeric, 1)
  into v_p50, v_p75, v_p90, v_p95
  from public.branch_current_tickets bct
  where bct.branch_id = any(v_allowed_branch_ids)
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (bct.called_at is not null or bct.served_at is not null or bct.completed_at is not null);

  -- 1b. Compute scoped cancelled, transferred, and SLA breach counts
  select count(*)
  into v_total_cancelled
  from public.branch_current_tickets bct
  where bct.branch_id = any(v_allowed_branch_ids)
    and bct.status = 'cancelled'
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end;

  select count(*)
  into v_total_transferred
  from public.ingested_events ie
  where ie.branch_id = any(v_allowed_branch_ids)
    and ie.event_type = 'ticket.transferred'
    and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end;

  select count(*)
  into v_sla_breach_count
  from public.branch_current_tickets bct
  where bct.branch_id = any(v_allowed_branch_ids)
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at)) > 900;

  -- 2. Aggregate Summary Metrics from scoped branch_daily_summaries
  select
    jsonb_build_object(
      'start_date', v_start,
      'end_date', v_end,
      'total_issued', coalesce(sum(bds.total_tickets_issued), 0),
      'total_called', coalesce(sum(bds.total_tickets_called), 0),
      'total_served', coalesce(sum(bds.total_tickets_served), 0),
      'total_completed', coalesce(sum(bds.total_tickets_completed), 0),
      'total_skipped', coalesce(sum(bds.total_tickets_skipped), 0),
      'total_held', coalesce(sum(bds.total_tickets_held), 0),
      'total_cancelled', coalesce(v_total_cancelled, 0),
      'total_transferred', coalesce(v_total_transferred, 0),
      'completion_rate', case
        when coalesce(sum(bds.total_tickets_issued), 0) > 0
        then round((coalesce(sum(bds.total_tickets_completed), 0)::numeric * 100.0) / sum(bds.total_tickets_issued), 1)
        else 0.0
      end,
      'avg_wait_seconds', case
        when coalesce(sum(bds.total_tickets_completed), 0) > 0
        then round((coalesce(sum(bds.total_wait_duration_seconds), 0)::numeric) / sum(bds.total_tickets_completed), 1)
        else 0.0
      end,
      'avg_service_seconds', case
        when coalesce(sum(bds.total_tickets_completed), 0) > 0
        then round((coalesce(sum(bds.total_service_duration_seconds), 0)::numeric) / sum(bds.total_tickets_completed), 1)
        else 0.0
      end,
      'p50_wait_seconds', coalesce(v_p50, 0),
      'p75_wait_seconds', coalesce(v_p75, 0),
      'p90_wait_seconds', coalesce(v_p90, 0),
      'p95_wait_seconds', coalesce(v_p95, 0),
      'sla_breach_count', coalesce(v_sla_breach_count, 0),
      'sla_compliance_rate', case
        when coalesce(sum(bds.total_tickets_called), 0) > 0
        then round(
          ((sum(bds.total_tickets_called) - coalesce(v_sla_breach_count, 0))::numeric * 100.0) / sum(bds.total_tickets_called),
          1
        )
        else 100.0
      end
    )
  into v_summary
  from public.branch_daily_summaries bds
  where bds.branch_id = any(v_allowed_branch_ids)
    and bds.summary_date between v_start and v_end;

  -- 3. Calculate scoped data freshness timestamp
  select max(bds.last_event_at)
  into v_freshness
  from public.branch_daily_summaries bds
  where bds.branch_id = any(v_allowed_branch_ids)
    and bds.summary_date between v_start and v_end;

  -- 4. Aggregate scoped Daily Time-Series Trend
  select coalesce(jsonb_agg(d order by d.summary_date asc), '[]'::jsonb)
  into v_daily_trends
  from (
    select
      bds.summary_date,
      sum(bds.total_tickets_issued) as issued,
      sum(bds.total_tickets_called) as called,
      sum(bds.total_tickets_served) as served,
      sum(bds.total_tickets_completed) as completed,
      sum(bds.total_tickets_skipped) as skipped,
      sum(bds.total_tickets_held) as held,
      case
        when sum(bds.total_tickets_completed) > 0
        then round((sum(bds.total_wait_duration_seconds)::numeric / sum(bds.total_tickets_completed)), 1)
        else 0.0
      end as avg_wait_seconds,
      case
        when sum(bds.total_tickets_completed) > 0
        then round((sum(bds.total_service_duration_seconds)::numeric / sum(bds.total_tickets_completed)), 1)
        else 0.0
      end as avg_service_seconds
    from public.branch_daily_summaries bds
    where bds.branch_id = any(v_allowed_branch_ids)
      and bds.summary_date between v_start and v_end
    group by bds.summary_date
  ) d;

  return jsonb_build_object(
    'summary', coalesce(v_summary, '{}'::jsonb),
    'daily_trends', coalesce(v_daily_trends, '[]'::jsonb),
    'generation_time', v_gen_time,
    'data_freshness_time', coalesce(v_freshness, v_gen_time)
  );
end;
$$;

create or replace function public.get_analytics_department_workload(
  p_branch_id uuid default null,
  p_start_date date default null,
  p_end_date date default null
)
returns table (
  branch_id uuid,
  branch_name text,
  department_id uuid,
  department_name text,
  department_prefix text,
  department_code text,
  total_issued bigint,
  total_completed bigint,
  total_skipped bigint,
  total_held bigint,
  total_transferred bigint,
  completion_rate numeric,
  avg_wait_seconds numeric,
  p90_wait_seconds numeric,
  avg_service_seconds numeric,
  active_counters bigint,
  workload_percentage numeric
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
  v_total_branch_tickets bigint;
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

  -- Resolve authorized, non-inactive branch scope once for every query below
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
  into v_total_branch_tickets
  from public.branch_current_tickets bct
  where bct.branch_id = any(v_allowed_branch_ids)
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end;

  return query
  select
    bd.branch_id,
    b.name as branch_name,
    bd.department_id,
    bd.name as department_name,
    bd.prefix as department_prefix,
    bd.code as department_code,
    coalesce(sum(bdds.total_tickets_issued), 0)::bigint as total_issued,
    coalesce(sum(bdds.total_tickets_completed), 0)::bigint as total_completed,
    coalesce(sum(bdds.total_tickets_skipped), 0)::bigint as total_skipped,
    coalesce(sum(bdds.total_tickets_held), 0)::bigint as total_held,
    coalesce(sum(bdds.total_tickets_transferred), 0)::bigint as total_transferred,
    case
      when coalesce(sum(bdds.total_tickets_issued), 0) > 0
      then round((coalesce(sum(bdds.total_tickets_completed), 0)::numeric * 100.0) / sum(bdds.total_tickets_issued), 1)
      else 0.0
    end as completion_rate,
    case
      when coalesce(sum(bdds.total_tickets_completed), 0) > 0
      then round((coalesce(sum(bdds.total_wait_duration_seconds), 0)::numeric) / sum(bdds.total_tickets_completed), 1)
      else 0.0
    end as avg_wait_seconds,
    coalesce((
      select round(percentile_cont(0.90) within group (
        order by extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at))
      )::numeric, 1)
      from public.branch_current_tickets bct
      where bct.branch_id = bd.branch_id
        and bct.branch_id = any(v_allowed_branch_ids)
        and bct.department_id = bd.department_id
        and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
        and (bct.called_at is not null or bct.served_at is not null or bct.completed_at is not null)
    ), 0.0) as p90_wait_seconds,
    case
      when coalesce(sum(bdds.total_tickets_completed), 0) > 0
      then round((coalesce(sum(bdds.total_service_duration_seconds), 0)::numeric) / sum(bdds.total_tickets_completed), 1)
      else 0.0
    end as avg_service_seconds,
    (
      select count(*) from public.branch_current_counters bcc
      where bcc.branch_id = bd.branch_id
        and bcc.branch_id = any(v_allowed_branch_ids)
        and bcc.department_id = bd.department_id
        and bcc.status in ('online', 'serving', 'paused')
        and bcc.last_seen_at >= now() - interval '15 minutes'
    )::bigint as active_counters,
    case
      when v_total_branch_tickets > 0
      then round((coalesce(sum(bdds.total_tickets_issued), 0)::numeric * 100.0) / v_total_branch_tickets, 1)
      else 0.0
    end as workload_percentage
  from public.branch_departments bd
  join public.branches b on b.id = bd.branch_id
  left join public.branch_department_daily_summaries bdds
    on bdds.branch_id = bd.branch_id
   and bdds.department_id = bd.department_id
   and bdds.summary_date between v_start and v_end
  where bd.branch_id = any(v_allowed_branch_ids)
  group by bd.branch_id, b.name, bd.department_id, bd.name, bd.prefix, bd.code
  order by total_issued desc, bd.name asc;
end;
$$;

alter function public.get_analytics_executive_summary(uuid, date, date) owner to postgres;
revoke all on function public.get_analytics_executive_summary(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_executive_summary(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_analytics_department_workload(uuid, date, date) owner to postgres;
revoke all on function public.get_analytics_department_workload(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_department_workload(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

commit;
