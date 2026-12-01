-- ============================================================================
-- Phase 05: Historical Reports, Analytics Engine & Sanitized Realtime Publication
-- ============================================================================

begin;

-- ============================================================================
-- 1. SECURITY HARDENING: Sanitized Realtime Telemetry & Installation Secret Quarantine
-- ============================================================================
-- Remove branch_installations from supabase_realtime publication to eliminate
-- CDC broadcasts of api_key_hash / credentials upon UPDATE or DELETE with FULL replica identity.
do $$
begin
  if exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'branch_installations') then
    alter publication supabase_realtime drop table public.branch_installations;
  end if;
end $$;

alter table public.branch_installations replica identity default;

-- Create Sanitized Installation Telemetry Projection Table (Zero Secrets / Hashes)
create table if not exists public.branch_installation_telemetry (
  installation_id uuid primary key references public.branch_installations(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete cascade,
  installation_code text not null,
  display_name text not null,
  status public.branch_installation_status not null,
  last_heartbeat_at timestamptz,
  last_ingested_at timestamptz,
  last_ip_address text,
  updated_at timestamptz not null default now()
);

create index if not exists branch_installation_telemetry_branch_idx
  on public.branch_installation_telemetry(branch_id);

alter table public.branch_installation_telemetry enable row level security;
alter table public.branch_installation_telemetry force row level security;

-- MFA Restrictive Policy
drop policy if exists branch_installation_telemetry_require_aal on public.branch_installation_telemetry;
create policy branch_installation_telemetry_require_aal
on public.branch_installation_telemetry as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

-- Permissive Read Policy
drop policy if exists branch_installation_telemetry_read_authorized_scope on public.branch_installation_telemetry;
create policy branch_installation_telemetry_read_authorized_scope
on public.branch_installation_telemetry for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.is_active_branch_member(branch_id))
);

grant select on public.branch_installation_telemetry to authenticated, supabase_read_only_user;
grant select, insert, update, delete on public.branch_installation_telemetry to service_role;

-- Synchronize existing installations into sanitized telemetry
insert into public.branch_installation_telemetry (
  installation_id, branch_id, installation_code, display_name, status,
  last_heartbeat_at, last_ingested_at, last_ip_address, updated_at
)
select
  id, branch_id, installation_code, display_name, status,
  last_heartbeat_at, last_ingested_at, last_ip_address, updated_at
from public.branch_installations
on conflict (installation_id) do update
set branch_id = excluded.branch_id,
    installation_code = excluded.installation_code,
    display_name = excluded.display_name,
    status = excluded.status,
    last_heartbeat_at = excluded.last_heartbeat_at,
    last_ingested_at = excluded.last_ingested_at,
    last_ip_address = excluded.last_ip_address,
    updated_at = excluded.updated_at;

-- Trigger to maintain branch_installation_telemetry automatically
create or replace function public.sync_branch_installation_telemetry()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    delete from public.branch_installation_telemetry where installation_id = old.id;
    return old;
  else
    insert into public.branch_installation_telemetry (
      installation_id, branch_id, installation_code, display_name, status,
      last_heartbeat_at, last_ingested_at, last_ip_address, updated_at
    ) values (
      new.id, new.branch_id, new.installation_code, new.display_name, new.status,
      new.last_heartbeat_at, new.last_ingested_at, new.last_ip_address, new.updated_at
    )
    on conflict (installation_id) do update
    set branch_id = excluded.branch_id,
        installation_code = excluded.installation_code,
        display_name = excluded.display_name,
        status = excluded.status,
        last_heartbeat_at = excluded.last_heartbeat_at,
        last_ingested_at = excluded.last_ingested_at,
        last_ip_address = excluded.last_ip_address,
        updated_at = excluded.updated_at;
    return new;
  end if;
end;
$$;

drop trigger if exists sync_branch_installation_telemetry_trg on public.branch_installations;
create trigger sync_branch_installation_telemetry_trg
after insert or update or delete on public.branch_installations
for each row execute function public.sync_branch_installation_telemetry();

-- Enroll sanitized projection into Realtime CDC with FULL replica identity
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'branch_installation_telemetry') then
    alter publication supabase_realtime add table public.branch_installation_telemetry;
  end if;
end $$;

alter table public.branch_installation_telemetry replica identity full;

-- ============================================================================
-- 2. Department Daily Summaries Projection Table
-- ============================================================================
create table if not exists public.branch_department_daily_summaries (
  branch_id uuid not null references public.branches(id) on delete cascade,
  department_id uuid not null,
  summary_date date not null,
  total_tickets_issued integer not null default 0,
  total_tickets_called integer not null default 0,
  total_tickets_served integer not null default 0,
  total_tickets_completed integer not null default 0,
  total_tickets_skipped integer not null default 0,
  total_tickets_held integer not null default 0,
  total_tickets_transferred integer not null default 0,
  total_wait_duration_seconds bigint not null default 0,
  total_service_duration_seconds bigint not null default 0,
  avg_wait_duration_seconds numeric(10,2) not null default 0.00,
  avg_service_duration_seconds numeric(10,2) not null default 0.00,
  last_event_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (branch_id, department_id, summary_date)
);

create index if not exists idx_branch_dept_daily_date
  on public.branch_department_daily_summaries(summary_date);
create index if not exists idx_branch_dept_daily_branch_dept
  on public.branch_department_daily_summaries(branch_id, department_id);

alter table public.branch_department_daily_summaries enable row level security;
alter table public.branch_department_daily_summaries force row level security;

-- MFA Policy
drop policy if exists branch_dept_daily_require_aal on public.branch_department_daily_summaries;
create policy branch_dept_daily_require_aal
on public.branch_department_daily_summaries as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

-- RBAC Read Policy
drop policy if exists branch_dept_daily_read_authorized_scope on public.branch_department_daily_summaries;
create policy branch_dept_daily_read_authorized_scope
on public.branch_department_daily_summaries for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.is_active_branch_member(branch_id))
);

grant select on public.branch_department_daily_summaries to authenticated, supabase_read_only_user;
grant select, insert, update, delete on public.branch_department_daily_summaries to service_role;

-- Seed existing department daily statistics from branch_current_tickets
insert into public.branch_department_daily_summaries (
  branch_id, department_id, summary_date,
  total_tickets_issued, total_tickets_called, total_tickets_served,
  total_tickets_completed, total_tickets_skipped, total_tickets_held,
  total_wait_duration_seconds, total_service_duration_seconds,
  avg_wait_duration_seconds, avg_service_duration_seconds,
  last_event_at, updated_at
)
select
  bct.branch_id,
  bct.department_id,
  (bct.issued_at at time zone 'Asia/Karachi')::date as summary_date,
  count(*) as total_tickets_issued,
  count(*) filter (where bct.called_at is not null) as total_tickets_called,
  count(*) filter (where bct.served_at is not null) as total_tickets_served,
  count(*) filter (where bct.status = 'completed') as total_tickets_completed,
  count(*) filter (where bct.status = 'skipped') as total_tickets_skipped,
  count(*) filter (where bct.status = 'held') as total_tickets_held,
  coalesce(sum(case when bct.status = 'completed' and bct.called_at is not null then extract(epoch from (bct.called_at - bct.issued_at))::bigint else 0 end), 0) as total_wait_duration_seconds,
  coalesce(sum(case when bct.status = 'completed' and bct.served_at is not null and bct.completed_at is not null then extract(epoch from (bct.completed_at - bct.served_at))::bigint else 0 end), 0) as total_service_duration_seconds,
  round(coalesce(avg(case when bct.status = 'completed' and bct.called_at is not null then extract(epoch from (bct.called_at - bct.issued_at)) else null end), 0)::numeric, 2) as avg_wait_duration_seconds,
  round(coalesce(avg(case when bct.status = 'completed' and bct.served_at is not null and bct.completed_at is not null then extract(epoch from (bct.completed_at - bct.served_at)) else null end), 0)::numeric, 2) as avg_service_duration_seconds,
  max(bct.updated_at) as last_event_at,
  now() as updated_at
from public.branch_current_tickets bct
group by bct.branch_id, bct.department_id, (bct.issued_at at time zone 'Asia/Karachi')::date
on conflict (branch_id, department_id, summary_date) do update
set total_tickets_issued = excluded.total_tickets_issued,
    total_tickets_called = excluded.total_tickets_called,
    total_tickets_served = excluded.total_tickets_served,
    total_tickets_completed = excluded.total_tickets_completed,
    total_tickets_skipped = excluded.total_tickets_skipped,
    total_tickets_held = excluded.total_tickets_held,
    total_wait_duration_seconds = excluded.total_wait_duration_seconds,
    total_service_duration_seconds = excluded.total_service_duration_seconds,
    avg_wait_duration_seconds = excluded.avg_wait_duration_seconds,
    avg_service_duration_seconds = excluded.avg_service_duration_seconds,
    last_event_at = excluded.last_event_at,
    updated_at = now();

-- ============================================================================
-- 3. Analytical Performance Indexes
-- ============================================================================
create index if not exists idx_ingested_events_branch_type_occurred
  on public.ingested_events(branch_id, event_type, occurred_at);

create index if not exists idx_ingested_events_type_occurred
  on public.ingested_events(event_type, occurred_at desc);

create index if not exists idx_branch_current_tickets_branch_issued
  on public.branch_current_tickets(branch_id, issued_at desc);

create index if not exists idx_branch_current_tickets_issued_status
  on public.branch_current_tickets(issued_at desc, status);

create index if not exists idx_branch_daily_summaries_date_branch
  on public.branch_daily_summaries(summary_date desc, branch_id);

create index if not exists idx_audit_logs_action_created
  on public.audit_logs(action, created_at desc);

-- ============================================================================
-- 4. Server-Side Analytics RPC Functions
-- ============================================================================

-- 4A. Consolidated Executive Summary & Trend Analytics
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
  v_summary jsonb;
  v_daily_trends jsonb;
  v_freshness timestamptz;
  v_gen_time timestamptz := now();
  v_p50 numeric;
  v_p75 numeric;
  v_p90 numeric;
  v_p95 numeric;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

  -- 1. Compute Percentile Wait Durations from tickets in period
  select
    round(coalesce(percentile_cont(0.50) within group (
      order by extract(epoch from (coalesce(called_at, served_at, completed_at) - issued_at))
    ), 0)::numeric, 1),
    round(coalesce(percentile_cont(0.75) within group (
      order by extract(epoch from (coalesce(called_at, served_at, completed_at) - issued_at))
    ), 0)::numeric, 1),
    round(coalesce(percentile_cont(0.90) within group (
      order by extract(epoch from (coalesce(called_at, served_at, completed_at) - issued_at))
    ), 0)::numeric, 1),
    round(coalesce(percentile_cont(0.95) within group (
      order by extract(epoch from (coalesce(called_at, served_at, completed_at) - issued_at))
    ), 0)::numeric, 1)
  into v_p50, v_p75, v_p90, v_p95
  from public.branch_current_tickets
  where (p_branch_id is null or branch_id = p_branch_id)
    and (issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (called_at is not null or served_at is not null or completed_at is not null)
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(branch_id))
    );

  -- 2. Aggregate Summary Metrics from branch_daily_summaries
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
      'total_cancelled', (
        select count(*) from public.branch_current_tickets bct
        where (p_branch_id is null or bct.branch_id = p_branch_id)
          and bct.status = 'cancelled'
          and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
      ),
      'total_transferred', (
        select count(*) from public.ingested_events ie
        where (p_branch_id is null or ie.branch_id = p_branch_id)
          and ie.event_type = 'ticket.transferred'
          and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end
      ),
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
      'sla_breach_count', (
        select count(*) from public.branch_current_tickets bct
        where (p_branch_id is null or bct.branch_id = p_branch_id)
          and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
          and extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at)) > 900
      ),
      'sla_compliance_rate', case
        when coalesce(sum(bds.total_tickets_called), 0) > 0
        then round(
          ((sum(bds.total_tickets_called) - (
            select count(*) from public.branch_current_tickets bct
            where (p_branch_id is null or bct.branch_id = p_branch_id)
              and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
              and extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at)) > 900
          ))::numeric * 100.0) / sum(bds.total_tickets_called),
          1
        )
        else 100.0
      end
    )
  into v_summary
  from public.branch_daily_summaries bds
  where (p_branch_id is null or bds.branch_id = p_branch_id)
    and bds.summary_date between v_start and v_end
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(bds.branch_id))
    );

  -- 3. Calculate data freshness timestamp
  select max(bds.last_event_at)
  into v_freshness
  from public.branch_daily_summaries bds
  where (p_branch_id is null or bds.branch_id = p_branch_id)
    and bds.summary_date between v_start and v_end;

  -- 4. Aggregate Daily Time-Series Trend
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
    where (p_branch_id is null or bds.branch_id = p_branch_id)
      and bds.summary_date between v_start and v_end
      and (
        current_user in ('postgres', 'service_role')
        or (select private.has_global_role('super_admin'::public.global_role))
        or (select private.has_global_role('head_office_admin'::public.global_role))
        or (select private.has_global_role('head_office_auditor'::public.global_role))
        or (select private.is_active_branch_member(bds.branch_id))
      )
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

-- 4B. Multi-Branch Performance Comparison Report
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
    coalesce(sum(bds.total_tickets_issued), 0)::bigint as total_issued,
    coalesce(sum(bds.total_tickets_completed), 0)::bigint as total_completed,
    coalesce(sum(bds.total_tickets_skipped), 0)::bigint as total_skipped,
    coalesce(sum(bds.total_tickets_held), 0)::bigint as total_held,
    (
      select count(*) from public.ingested_events ie
      where ie.branch_id = b.id
        and ie.event_type = 'ticket.transferred'
        and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end
    )::bigint as total_transferred,
    (
      select count(*) from public.branch_current_tickets bct
      where bct.branch_id = b.id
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
        and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
        and extract(epoch from (coalesce(bct.called_at, bct.served_at, bct.completed_at) - bct.issued_at)) > 900
    )::bigint as sla_breach_count,
    case
      when coalesce(sum(bds.total_tickets_called), 0) > 0
      then round(
        ((sum(bds.total_tickets_called) - (
          select count(*) from public.branch_current_tickets bct
          where bct.branch_id = b.id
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
        and bcc.status in ('online', 'serving', 'paused')
        and bcc.last_seen_at >= now() - interval '15 minutes'
    )::bigint as active_counters,
    coalesce((
      select to_char(date_trunc('hour', bct.issued_at at time zone 'Asia/Karachi'), 'HH24:00') || ' - ' || to_char(date_trunc('hour', bct.issued_at at time zone 'Asia/Karachi') + interval '1 hour', 'HH24:00')
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
      group by date_trunc('hour', bct.issued_at at time zone 'Asia/Karachi')
      order by count(*) desc
      limit 1
    ), 'N/A') as peak_hour
  from public.branches b
  left join public.branch_daily_summaries bds
    on bds.branch_id = b.id
   and bds.summary_date between v_start and v_end
  where (
    current_user in ('postgres', 'service_role')
    or (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
    or (select private.has_global_role('head_office_auditor'::public.global_role))
    or (select private.is_active_branch_member(b.id))
  )
  group by b.id, b.code, b.name
  order by total_issued desc, b.name asc;
end;
$$;

-- 4C. Department Workload & Wait-Time Analytics Report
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
  v_total_branch_tickets bigint;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

  select count(*)
  into v_total_branch_tickets
  from public.branch_current_tickets bct
  where (p_branch_id is null or bct.branch_id = p_branch_id)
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
  where (p_branch_id is null or bd.branch_id = p_branch_id)
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(bd.branch_id))
    )
  group by bd.branch_id, b.name, bd.department_id, bd.name, bd.prefix, bd.code
  order by total_issued desc, bd.name asc;
end;
$$;

-- 4D. Counter Utilization & Activity Report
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
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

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
  left join public.branch_departments bd on bd.branch_id = bcc.branch_id and bd.department_id = bcc.department_id
  left join public.branch_current_tickets bct
    on bct.branch_id = bcc.branch_id
   and bct.counter_id = bcc.counter_id
   and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
  where (p_branch_id is null or bcc.branch_id = p_branch_id)
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(bcc.branch_id))
    )
  group by bcc.branch_id, b.name, bcc.counter_id, bcc.counter_number, bcc.counter_name, bd.name, bd.prefix, bcc.operator_username, bcc.status, bcc.last_seen_at
  order by b.name asc, bcc.counter_number asc;
end;
$$;

-- 4E. Detailed Ticket Lifecycle Historical Report with Wait/Service Durations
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
  v_total bigint;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

  select count(*)
  into v_total
  from public.branch_current_tickets bct
  join public.branches b on b.id = bct.branch_id
  left join public.branch_departments bd on bd.branch_id = bct.branch_id and bd.department_id = bct.department_id
  where (p_branch_id is null or bct.branch_id = p_branch_id)
    and (p_department_id is null or bct.department_id = p_department_id)
    and (p_status is null or p_status = 'all' or bct.status = p_status)
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (
      p_search is null
      or p_search = ''
      or bct.ticket_number ilike '%' || trim(p_search) || '%'
      or coalesce(bd.name, '') ilike '%' || trim(p_search) || '%'
    )
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(bct.branch_id))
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
  where (p_branch_id is null or bct.branch_id = p_branch_id)
    and (p_department_id is null or bct.department_id = p_department_id)
    and (p_status is null or p_status = 'all' or bct.status = p_status)
    and (bct.issued_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (
      p_search is null
      or p_search = ''
      or bct.ticket_number ilike '%' || trim(p_search) || '%'
      or coalesce(bd.name, '') ilike '%' || trim(p_search) || '%'
    )
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(bct.branch_id))
    )
  order by bct.issued_at desc
  limit coalesce(p_limit, 50)
  offset coalesce(p_offset, 0);
end;
$$;

-- 4F. Sequence-Reset & Administrative Activity Report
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
  v_total bigint;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

  select count(*)
  into v_total
  from public.ingested_events ie
  where ie.event_type in ('sequence.reset', 'sequence.global_reset')
    and (p_branch_id is null or ie.branch_id = p_branch_id)
    and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(ie.branch_id))
    );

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
  where ie.event_type in ('sequence.reset', 'sequence.global_reset')
    and (p_branch_id is null or ie.branch_id = p_branch_id)
    and (ie.occurred_at at time zone 'Asia/Karachi')::date between v_start and v_end
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(ie.branch_id))
    )
  order by ie.occurred_at desc
  limit coalesce(p_limit, 50)
  offset coalesce(p_offset, 0);
end;
$$;

-- 4G. Branch Synchronization Health & Delivery History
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
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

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
        and (ie.ingested_at at time zone 'Asia/Karachi')::date between v_start and v_end
    ), 0)::bigint as events_ingested_period,
    bit.last_ip_address
  from public.branches b
  join public.branch_installation_telemetry bit on bit.branch_id = b.id
  where (p_branch_id is null or b.id = p_branch_id)
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(b.id))
    )
  order by b.name asc, bit.display_name asc;
end;
$$;

-- 4H. Audit Report Export Function (Immutable Logging of Report Downloads)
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
  v_user_id uuid := auth.uid();
  v_audit_id uuid;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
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
    p_branch_id,
    v_user_id,
    'user',
    'report.exported',
    'report',
    p_report_type,
    'success',
    jsonb_build_object(
      'report_type', p_report_type,
      'format', p_format,
      'date_range', coalesce(p_date_range, 'unspecified'),
      'record_count', p_record_count,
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
-- 5. Explicit Privilege Grants on Analytics RPC Functions
-- ============================================================================
revoke all on function public.get_analytics_executive_summary(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_executive_summary(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_analytics_branch_comparison(date, date) from public, anon;
grant execute on function public.get_analytics_branch_comparison(date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_analytics_department_workload(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_department_workload(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_analytics_counter_utilization(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_counter_utilization(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer) from public, anon;
grant execute on function public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer)
  to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_analytics_sequence_reset_activity(uuid, date, date, integer, integer) from public, anon;
grant execute on function public.get_analytics_sequence_reset_activity(uuid, date, date, integer, integer)
  to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_analytics_sync_health_history(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_sync_health_history(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.admin_audit_report_export(text, text, uuid, text, integer) from public, anon;
grant execute on function public.admin_audit_report_export(text, text, uuid, text, integer)
  to postgres, service_role, authenticated, supabase_read_only_user;

commit;
