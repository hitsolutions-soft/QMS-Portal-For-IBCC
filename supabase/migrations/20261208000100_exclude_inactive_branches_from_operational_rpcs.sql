-- ============================================================================
-- Exclude archived/inactive branches from active operational RPCs, fix
-- Cartesian join multiplication in public.get_executive_metrics(), and scope
-- live ticket KPIs to each branch's current operational date in its configured
-- timezone (reporting prior-day unresolved tickets separately as historical).
--
-- Preserves:
--   - Exact function signatures and return types
--   - SECURITY DEFINER + SET search_path = ''
--   - Existing MFA/AAL and RBAC authorization predicates
--   - Existing REVOKE/GRANT execute privileges
--   - All historical branch, installation, ticket, daily summary, event, and
--     audit records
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
  v_res jsonb;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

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
    where b.status <> 'inactive'::public.branch_status
      and (p_branch_id is null or b.id = p_branch_id)
      and (
        current_user in ('postgres', 'service_role')
        or (select private.has_global_role('super_admin'::public.global_role))
        or (select private.has_global_role('head_office_admin'::public.global_role))
        or (select private.has_global_role('head_office_auditor'::public.global_role))
        or (select private.is_active_branch_member(b.id))
      )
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
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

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
    (select count(*) from public.branch_departments bd where bd.branch_id = b.id) as total_departments,
    (select count(*) from public.branch_current_counters bcc where bcc.branch_id = b.id) as total_counters,
    (select count(*) from public.branch_current_counters bcc where bcc.branch_id = b.id and bcc.status in ('online', 'serving', 'paused') and bcc.last_seen_at >= now() - interval '15 minutes') as active_counters,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.status in ('waiting', 'called', 'serving', 'held')
        and (bct.issued_at at time zone tz.effective_timezone)::date = tz.operational_date
    ) as active_tickets,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.status = 'waiting'
        and (bct.issued_at at time zone tz.effective_timezone)::date = tz.operational_date
    ) as waiting_tickets,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.status = 'serving'
        and (bct.issued_at at time zone tz.effective_timezone)::date = tz.operational_date
    ) as serving_tickets,
    coalesce((
      select sum(bds.total_tickets_completed)
      from public.branch_daily_summaries bds
      where bds.branch_id = b.id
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
    order by i.status = 'active' desc, i.last_heartbeat_at desc nulls last
    limit 1
  ) bi on true
  where b.status <> 'inactive'::public.branch_status
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(b.id))
    )
  order by b.name asc;
end;
$$;

revoke all on function public.get_executive_metrics(uuid, date) from public, anon;
grant execute on function public.get_executive_metrics(uuid, date) to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_branch_monitoring_cards() from public, anon;
grant execute on function public.get_branch_monitoring_cards() to postgres, service_role, authenticated, supabase_read_only_user;
