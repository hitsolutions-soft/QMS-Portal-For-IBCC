-- ============================================================================
-- Phase 04: Live Monitoring, Realtime Projections & Operational Management
-- ============================================================================

begin;

-- 1. Enable Realtime on Operational Tables
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'branch_current_counters') then
    alter publication supabase_realtime add table public.branch_current_counters;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'branch_current_tickets') then
    alter publication supabase_realtime add table public.branch_current_tickets;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'branch_daily_summaries') then
    alter publication supabase_realtime add table public.branch_daily_summaries;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'branch_installations') then
    alter publication supabase_realtime add table public.branch_installations;
  end if;
end $$;

alter table public.branch_current_counters replica identity full;
alter table public.branch_current_tickets replica identity full;
alter table public.branch_daily_summaries replica identity full;
alter table public.branch_installations replica identity full;

-- 2. Branch Departments Operational Projection Table
create table if not exists public.branch_departments (
  branch_id uuid not null references public.branches(id) on delete cascade,
  department_id uuid not null,
  name text not null check (char_length(name) <= 120),
  code text not null check (char_length(code) <= 30),
  prefix text not null check (char_length(prefix) <= 20),
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (branch_id, department_id)
);

create index if not exists branch_departments_branch_idx on public.branch_departments(branch_id);

alter table public.branch_departments enable row level security;
alter table public.branch_departments force row level security;

-- MFA Restrictive Policy
drop policy if exists branch_departments_require_aal on public.branch_departments;
create policy branch_departments_require_aal
on public.branch_departments as restrictive for select to authenticated
using ((select private.is_aal_sufficient()));

-- Permissive Read Policy
drop policy if exists branch_departments_read_authorized_scope on public.branch_departments;
create policy branch_departments_read_authorized_scope
on public.branch_departments for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.is_active_branch_member(branch_id))
);

grant select on public.branch_departments to authenticated;
grant select, insert, update, delete on public.branch_departments to service_role;

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'branch_departments') then
    alter publication supabase_realtime add table public.branch_departments;
  end if;
end $$;
alter table public.branch_departments replica identity full;

-- Seed Lahore Regional Office known operational departments
insert into public.branch_departments (branch_id, department_id, name, code, prefix, active)
values 
  ('4a917d54-a1f8-49b9-b770-afc0bf8736b0', 'bc2c290b-3d35-4553-8984-6a20058d9481', 'Attestation', 'ATT', 'ATT', true),
  ('4a917d54-a1f8-49b9-b770-afc0bf8736b0', '89fabca4-6d70-419d-af09-613353d03721', 'Equivalence', 'EQU', 'EQU', true)
on conflict (branch_id, department_id) do update
set name = excluded.name, code = excluded.code, prefix = excluded.prefix, active = excluded.active, updated_at = now();

-- 3. Enhance ingest_branch_event_batch to project department events & handle counter department reassignment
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
  v_branch_id uuid;
  v_status public.branch_installation_status;
  v_event record;
  v_event_id uuid;
  v_aggregate_type text;
  v_aggregate_id uuid;
  v_aggregate_sequence bigint;
  v_event_type text;
  v_schema_version text;
  v_occurred_at timestamptz;
  v_actor jsonb;
  v_payload jsonb;
  v_metadata jsonb;
  v_accepted_ids uuid[] := '{}';
  v_accepted_count integer := 0;
  v_duplicate_count integer := 0;
  v_inserted boolean;
  v_summary_date date;
  v_wait_sec integer;
  v_serv_sec integer;
  v_dept_id uuid;
begin
  -- 1. Validate installation identity
  select branch_id, status
  into v_branch_id, v_status
  from public.branch_installations
  where id = p_installation_id;

  if not found then
    raise exception 'Unauthorized: Installation not found.' using errcode = '40100';
  end if;

  if v_status = 'revoked' then
    raise exception 'Branch installation has been revoked.' using errcode = '40300';
  end if;

  if v_status = 'suspended' then
    raise exception 'Branch installation is suspended.' using errcode = '40301';
  end if;

  -- 2. Process events
  for v_event in select * from jsonb_to_recordset(p_events) as x(
    event_id uuid,
    branch_id uuid,
    installation_id uuid,
    aggregate_type text,
    aggregate_id uuid,
    aggregate_sequence bigint,
    event_type text,
    schema_version text,
    occurred_at timestamptz,
    actor jsonb,
    payload jsonb,
    metadata jsonb
  ) loop
    v_event_id := v_event.event_id;
    v_aggregate_type := lower(trim(coalesce(v_event.aggregate_type, '')));
    v_aggregate_id := v_event.aggregate_id;
    v_aggregate_sequence := coalesce(v_event.aggregate_sequence, 0);
    v_event_type := lower(trim(coalesce(v_event.event_type, '')));
    v_schema_version := coalesce(v_event.schema_version, '1.0.0');
    v_occurred_at := coalesce(v_event.occurred_at, now());
    v_actor := coalesce(v_event.actor, '{}'::jsonb);
    v_payload := coalesce(v_event.payload, '{}'::jsonb);
    v_metadata := coalesce(v_event.metadata, '{}'::jsonb);

    if v_event.branch_id is not null and v_event.branch_id <> v_branch_id then
      raise exception 'Cross-branch spoofing rejected: declared branch % does not match authenticated branch %.',
        v_event.branch_id, v_branch_id using errcode = '40302';
    end if;

    v_inserted := false;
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

    v_accepted_ids := array_append(v_accepted_ids, v_event_id);

    if v_inserted is true then
      v_accepted_count := v_accepted_count + 1;

      -- Department Aggregate projection
      if v_aggregate_type = 'department' then
        insert into public.branch_departments (
          branch_id,
          department_id,
          name,
          code,
          prefix,
          active,
          updated_at
        ) values (
          v_branch_id,
          v_aggregate_id,
          coalesce(v_payload ->> 'name', 'Department ' || v_aggregate_id::text),
          coalesce(v_payload ->> 'code', 'DEP'),
          coalesce(v_payload ->> 'prefix', coalesce(v_payload ->> 'code', 'DEP')),
          coalesce((v_payload ->> 'active')::boolean, true),
          now()
        )
        on conflict (branch_id, department_id) do update
        set name = excluded.name,
            code = excluded.code,
            prefix = excluded.prefix,
            active = excluded.active,
            updated_at = now();

      -- Counter Aggregate projection
      elsif v_aggregate_type = 'counter' then
        v_dept_id := coalesce(
          (v_payload ->> 'department_id')::uuid,
          (v_payload ->> 'new_department_id')::uuid
        );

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
          v_dept_id,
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
          counter_number = coalesce(excluded.counter_number, branch_current_counters.counter_number),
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

      -- Ticket Aggregate projection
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
            department_id = coalesce((v_payload ->> 'to_department_id')::uuid, (v_payload ->> 'department_id')::uuid, department_id),
            counter_id = null,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          where branch_id = v_branch_id
            and ticket_id = v_aggregate_id
            and aggregate_sequence <= v_aggregate_sequence;

        elsif v_event_type = 'ticket.cancelled' then
          update public.branch_current_tickets
          set
            status = 'cancelled',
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

-- 4. High-Performance Server-Side RPC Functions for Monitoring

-- 4A. Consolidated Executive Metrics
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
  v_summary_date date := coalesce(p_summary_date, (now() at time zone 'Asia/Karachi')::date);
  v_res jsonb;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

  select jsonb_build_object(
    'total_branches', count(distinct b.id),
    'active_branches', count(distinct b.id) filter (where b.status = 'active'),
    'connected_branches', count(distinct bi.branch_id) filter (where bi.status = 'active' and bi.last_heartbeat_at >= now() - interval '5 minutes'),
    'offline_branches', count(distinct b.id) filter (where b.id not in (select branch_id from public.branch_installations where status = 'active' and last_heartbeat_at >= now() - interval '5 minutes')),
    'active_tickets', coalesce(sum(case when bct.status in ('waiting', 'called', 'serving', 'held') then 1 else 0 end), 0),
    'waiting_tickets', coalesce(sum(case when bct.status = 'waiting' then 1 else 0 end), 0),
    'serving_tickets', coalesce(sum(case when bct.status = 'serving' then 1 else 0 end), 0),
    'held_tickets', coalesce(sum(case when bct.status = 'held' then 1 else 0 end), 0),
    'active_counters', coalesce((
      select count(*) from public.branch_current_counters bcc
      where (p_branch_id is null or bcc.branch_id = p_branch_id)
        and bcc.status in ('online', 'serving', 'paused')
        and bcc.last_seen_at >= now() - interval '15 minutes'
    ), 0),
    'offline_counters', coalesce((
      select count(*) from public.branch_current_counters bcc
      where (p_branch_id is null or bcc.branch_id = p_branch_id)
        and (bcc.status in ('offline', 'closed') or bcc.last_seen_at < now() - interval '15 minutes')
    ), 0),
    'completed_today', coalesce((
      select sum(total_tickets_completed) from public.branch_daily_summaries bds
      where (p_branch_id is null or bds.branch_id = p_branch_id)
        and bds.summary_date = v_summary_date
    ), 0),
    'skipped_today', coalesce((
      select sum(total_tickets_skipped) from public.branch_daily_summaries bds
      where (p_branch_id is null or bds.branch_id = p_branch_id)
        and bds.summary_date = v_summary_date
    ), 0),
    'issued_today', coalesce((
      select sum(total_tickets_issued) from public.branch_daily_summaries bds
      where (p_branch_id is null or bds.branch_id = p_branch_id)
        and bds.summary_date = v_summary_date
    ), 0),
    'avg_wait_seconds', coalesce((
      select round(avg(avg_wait_duration_seconds)::numeric, 1) from public.branch_daily_summaries bds
      where (p_branch_id is null or bds.branch_id = p_branch_id)
        and bds.summary_date = v_summary_date
        and bds.total_tickets_completed > 0
    ), 0)
  )
  into v_res
  from public.branches b
  left join public.branch_installations bi on bi.branch_id = b.id
  left join public.branch_current_tickets bct on bct.branch_id = b.id
  where (p_branch_id is null or b.id = p_branch_id)
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(b.id))
    );

  return v_res;
end;
$$;

-- 4B. Branch Overview & Connectivity Cards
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
    (select count(*) from public.branch_current_tickets bct where bct.branch_id = b.id and bct.status in ('waiting', 'called', 'serving', 'held')) as active_tickets,
    (select count(*) from public.branch_current_tickets bct where bct.branch_id = b.id and bct.status = 'waiting') as waiting_tickets,
    (select count(*) from public.branch_current_tickets bct where bct.branch_id = b.id and bct.status = 'serving') as serving_tickets,
    coalesce((select sum(bds.total_tickets_completed) from public.branch_daily_summaries bds where bds.branch_id = b.id and bds.summary_date = (now() at time zone 'Asia/Karachi')::date), 0::bigint) as completed_today
  from public.branches b
  left join lateral (
    select * from public.branch_installations i
    where i.branch_id = b.id
    order by i.status = 'active' desc, i.last_heartbeat_at desc nulls last
    limit 1
  ) bi on true
  where (
    current_user in ('postgres', 'service_role')
    or (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
    or (select private.has_global_role('head_office_auditor'::public.global_role))
    or (select private.is_active_branch_member(b.id))
  )
  order by b.name asc;
end;
$$;

-- 4C. Department Monitoring Function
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
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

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
        and bcc.department_id = bd.department_id
        and bcc.status in ('online', 'serving', 'paused')
        and bcc.last_seen_at >= now() - interval '15 minutes'
    )::bigint as active_counters,
    coalesce((
      select avg_wait_duration_seconds from public.branch_daily_summaries bds
      where bds.branch_id = bd.branch_id and bds.summary_date = v_date
    ), 0)::numeric as avg_wait_seconds,
    coalesce(
      array_agg(bct.ticket_number order by bct.served_at desc) filter (where bct.status = 'serving'),
      '{}'::text[]
    ) as currently_serving_tickets
  from public.branch_departments bd
  join public.branches b on b.id = bd.branch_id
  left join public.branch_current_tickets bct on bct.branch_id = bd.branch_id and bct.department_id = bd.department_id
  where (p_branch_id is null or bd.branch_id = p_branch_id)
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(bd.branch_id))
    )
  group by bd.branch_id, b.name, bd.department_id, bd.name, bd.prefix, bd.code
  order by b.name asc, bd.name asc;
end;
$$;

-- 4D. Counter Monitoring Function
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
  left join public.branch_departments bd on bd.branch_id = bcc.branch_id and bd.department_id = bcc.department_id
  where (p_branch_id is null or bcc.branch_id = p_branch_id)
    and (
      current_user in ('postgres', 'service_role')
      or (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(bcc.branch_id))
    )
  order by b.name asc, bcc.counter_number asc;
end;
$$;

-- 4E. Central Searchable Ticket Registry with Pagination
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
  where (p_branch_id is null or bct.branch_id = p_branch_id)
    and (p_department_id is null or bct.department_id = p_department_id)
    and (p_status is null or p_status = 'all' or bct.status = p_status)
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
  order by bct.updated_at desc
  limit coalesce(p_limit, 50)
  offset coalesce(p_offset, 0);
end;
$$;

-- 4F. Ticket Audit Trail Function (Protected Reconstruction from Ingested Journal)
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
  v_branch_id uuid;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

  select branch_id into v_branch_id
  from public.ingested_events
  where aggregate_id = p_ticket_id
  limit 1;

  if not found then
    return;
  end if;

  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(v_branch_id))
    ) then
      raise exception 'Permission denied: Not authorized to view audit trail for this branch.';
    end if;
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
  order by ie.aggregate_sequence asc, ie.occurred_at asc;
end;
$$;

-- 4G. Counter History Detail Function (Status transitions from journal)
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
  v_branch_id uuid;
begin
  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (select private.is_aal_sufficient()) then
      raise exception 'Sufficient MFA / AAL verification is required.';
    end if;
  end if;

  select branch_id into v_branch_id
  from public.ingested_events
  where aggregate_id = p_counter_id
  limit 1;

  if not found then
    return;
  end if;

  if current_user not in ('postgres', 'service_role', 'supabase_read_only_user') then
    if not (
      (select private.has_global_role('super_admin'::public.global_role))
      or (select private.has_global_role('head_office_admin'::public.global_role))
      or (select private.has_global_role('head_office_auditor'::public.global_role))
      or (select private.is_active_branch_member(v_branch_id))
    ) then
      raise exception 'Permission denied: Not authorized to view counter history for this branch.';
    end if;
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
  order by ie.occurred_at desc
  limit 50;
end;
$$;

-- 5. Explicit Grants on Functions
revoke all on function public.get_executive_metrics(uuid, date) from public, anon;
grant execute on function public.get_executive_metrics(uuid, date) to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_branch_monitoring_cards() from public, anon;
grant execute on function public.get_branch_monitoring_cards() to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_department_monitoring(uuid, date) from public, anon;
grant execute on function public.get_department_monitoring(uuid, date) to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_counter_monitoring(uuid) from public, anon;
grant execute on function public.get_counter_monitoring(uuid) to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer) from public, anon;
grant execute on function public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer) to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_ticket_audit_trail(uuid) from public, anon;
grant execute on function public.get_ticket_audit_trail(uuid) to postgres, service_role, authenticated, supabase_read_only_user;

revoke all on function public.get_counter_history(uuid) from public, anon;
grant execute on function public.get_counter_history(uuid) to postgres, service_role, authenticated, supabase_read_only_user;

commit;
