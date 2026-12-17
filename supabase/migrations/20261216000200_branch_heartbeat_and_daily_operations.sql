-- ============================================================================
-- Migration: 20261216000200_branch_heartbeat_and_daily_operations.sql
-- Description: Reliable five-second branch heartbeat telemetry and accurate
--              Asia/Karachi daily operational summaries.
--
-- Changes:
--   1. `private.branch_heartbeat_fresh_interval()` — single source of truth for
--      the branch connectivity window (45 seconds = 9 missed 5-second
--      heartbeats). Replaces the hard-coded 5-minute window in the
--      monitoring RPCs so dashboards detect offline branches quickly.
--   2. `public.record_branch_heartbeat(uuid, text, integer)` — dedicated,
--      service_role-only heartbeat RPC used by `branch-sync-ingest` for empty
--      batches. It never touches the event journal, projections or daily
--      summaries, never bumps `branch_installations.updated_at`, and never
--      waits behind an in-flight event batch (row lock is taken with
--      SKIP LOCKED; an in-flight batch records the contact itself on commit).
--      Lifecycle (revoked / suspended / inactive) and protocol-ratchet checks
--      raise exactly the same SQLSTATEs as `ingest_branch_event_batch`.
--      A protocol *upgrade* heartbeat (v1 -> v2) is delegated to the canonical
--      batch RPC so the ratchet semantics stay in one place.
--   3. Duplicate-proof daily summaries: a BEFORE INSERT/UPDATE trigger on
--      `public.branch_daily_summaries` recomputes the day's ticket totals and
--      durations from `public.branch_current_tickets` (one row per ticket),
--      so replayed, re-ordered, stale or repeated lifecycle events can never
--      double count. Day boundaries are Asia/Karachi midnight.
--      An AFTER trigger on `public.branch_current_tickets` refreshes every
--      Karachi day a ticket touched before and after each lifecycle change,
--      so historical days stay correct when a ticket changes status on a later
--      date or arrives through delayed (offline) synchronization.
--      Existing summaries are rebuilt once, and missing days are created.
--   4. `get_executive_metrics`, `get_branch_monitoring_cards` and
--      `get_analytics_sync_health_history` use the heartbeat interval above
--      and the Asia/Karachi operational date (matching how summaries are
--      keyed). Signatures, tenant isolation and ACLs are unchanged.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Heartbeat freshness window
-- ============================================================================
CREATE OR REPLACE FUNCTION private.branch_heartbeat_fresh_interval()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT interval '45 seconds';
$$;

ALTER FUNCTION private.branch_heartbeat_fresh_interval() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.branch_heartbeat_fresh_interval() FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 2. Dedicated heartbeat RPC (separate from event synchronization)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.record_branch_heartbeat(
  p_installation_id UUID,
  p_client_ip TEXT DEFAULT NULL,
  p_protocol_version INTEGER DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_protocol_version INTEGER := coalesce(p_protocol_version, 1);
  v_branch_id UUID;
  v_status public.branch_installation_status;
  v_revoked_at TIMESTAMPTZ;
  v_min_protocol_version INTEGER;
  v_locked_id UUID;
  v_recorded BOOLEAN := false;
  v_now TIMESTAMPTZ := now();
  v_upgrade_result JSONB;
BEGIN
  IF v_protocol_version NOT IN (1, 2) THEN
    RAISE EXCEPTION 'Invalid sync protocol version %. Supported versions: 1, 2.', v_protocol_version
      USING errcode = '22023';
  END IF;

  -- Lock-free lifecycle read (MVCC snapshot); never blocks behind event batches.
  SELECT branch_id, status, revoked_at, coalesce(sync_protocol_version, 1)
  INTO v_branch_id, v_status, v_revoked_at, v_min_protocol_version
  FROM public.branch_installations
  WHERE id = p_installation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: Installation not found.' USING errcode = '40100';
  END IF;

  IF v_status = 'revoked' OR v_revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Branch installation has been revoked.' USING errcode = '40300';
  END IF;

  IF v_status = 'suspended' THEN
    RAISE EXCEPTION 'Branch installation is suspended.' USING errcode = '40301';
  END IF;

  IF v_status <> 'active' THEN
    RAISE EXCEPTION 'Branch installation is not active.' USING errcode = '40301';
  END IF;

  IF v_protocol_version < v_min_protocol_version THEN
    RAISE EXCEPTION 'SYNC_PROTOCOL_DOWNGRADE_REJECTED: Sync protocol v% is rejected after installation upgraded to v%.',
      v_protocol_version, v_min_protocol_version
      USING errcode = '40303';
  END IF;

  -- Protocol upgrade heartbeat: delegate to the canonical batch RPC (rare, one-time).
  IF v_protocol_version > v_min_protocol_version THEN
    v_upgrade_result := public.ingest_branch_event_batch(
      p_installation_id, '[]'::jsonb, p_client_ip, v_protocol_version
    );
    RETURN v_upgrade_result || jsonb_build_object(
      'heartbeat_recorded', true,
      'heartbeat_mode', 'protocol_upgrade'
    );
  END IF;

  -- Non-blocking row lock. If an event batch currently holds the installation
  -- row, that batch records the contact (last_heartbeat_at) when it commits.
  SELECT id
  INTO v_locked_id
  FROM public.branch_installations
  WHERE id = p_installation_id
    AND status = 'active'
    AND revoked_at IS NULL
  FOR NO KEY UPDATE SKIP LOCKED;

  IF v_locked_id IS NOT NULL THEN
    UPDATE public.branch_installations
    SET last_heartbeat_at = GREATEST(coalesce(last_heartbeat_at, v_now), v_now),
        last_ip_address = coalesce(p_client_ip, last_ip_address)
    WHERE id = v_locked_id;
    v_recorded := true;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'protocol_version', v_protocol_version,
    'min_protocol_version', v_min_protocol_version,
    'heartbeat_recorded', v_recorded,
    'heartbeat_mode', CASE WHEN v_recorded THEN 'recorded' ELSE 'coalesced_with_inflight_sync' END,
    'server_time', v_now
  );
END;
$$;

ALTER FUNCTION public.record_branch_heartbeat(UUID, TEXT, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_branch_heartbeat(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_branch_heartbeat(UUID, TEXT, INTEGER) TO service_role;

-- ============================================================================
-- 3. Duplicate-proof daily summaries (recomputed from the ticket projection)
-- ============================================================================
CREATE INDEX IF NOT EXISTS branch_current_tickets_branch_completed_idx
  ON public.branch_current_tickets (branch_id, completed_at)
  WHERE completed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS branch_current_tickets_branch_called_idx
  ON public.branch_current_tickets (branch_id, called_at)
  WHERE called_at IS NOT NULL;

CREATE OR REPLACE FUNCTION private.recompute_branch_daily_summary_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_day_start TIMESTAMPTZ := (NEW.summary_date::timestamp AT TIME ZONE 'Asia/Karachi');
  v_day_end TIMESTAMPTZ := ((NEW.summary_date + 1)::timestamp AT TIME ZONE 'Asia/Karachi');
  v_issued INTEGER := 0;
  v_skipped INTEGER := 0;
  v_held INTEGER := 0;
  v_called INTEGER := 0;
  v_completed INTEGER := 0;
  v_wait_total BIGINT := 0;
  v_service_total BIGINT := 0;
BEGIN
  -- Tickets printed on this Karachi day (one row per ticket => no double counting)
  SELECT
    count(*),
    count(*) FILTER (WHERE bct.status = 'skipped'),
    count(*) FILTER (WHERE bct.status = 'held')
  INTO v_issued, v_skipped, v_held
  FROM public.branch_current_tickets bct
  WHERE bct.branch_id = NEW.branch_id
    AND bct.issued_at >= v_day_start
    AND bct.issued_at < v_day_end;

  -- Tickets first called on this Karachi day
  SELECT count(*)
  INTO v_called
  FROM public.branch_current_tickets bct
  WHERE bct.branch_id = NEW.branch_id
    AND bct.called_at >= v_day_start
    AND bct.called_at < v_day_end;

  -- Tickets served (completed) on this Karachi day, with wait/service durations
  -- computed exactly like the analytics percentile RPCs.
  SELECT
    count(*),
    coalesce(sum(LEAST(86400, GREATEST(0,
      extract(epoch FROM (coalesce(c.called_at, c.served_at, c.completed_at) - c.issued_at))
    ))::bigint), 0),
    coalesce(sum(LEAST(86400, GREATEST(0,
      coalesce(extract(epoch FROM (c.completed_at - coalesce(c.served_at, c.called_at))), 0)
    ))::bigint), 0)
  INTO v_completed, v_wait_total, v_service_total
  FROM (
    SELECT bct.issued_at, bct.called_at, bct.served_at, bct.completed_at
    FROM public.branch_current_tickets bct
    WHERE bct.branch_id = NEW.branch_id
      AND bct.status = 'completed'
      AND bct.completed_at >= v_day_start
      AND bct.completed_at < v_day_end
    UNION ALL
    SELECT bct.issued_at, bct.called_at, bct.served_at, bct.completed_at
    FROM public.branch_current_tickets bct
    WHERE bct.branch_id = NEW.branch_id
      AND bct.status = 'completed'
      AND bct.completed_at IS NULL
      AND bct.issued_at >= v_day_start
      AND bct.issued_at < v_day_end
  ) c;

  NEW.total_tickets_issued := v_issued;
  NEW.total_tickets_called := v_called;
  NEW.total_tickets_completed := v_completed;
  NEW.total_tickets_skipped := v_skipped;
  NEW.total_tickets_held := v_held;
  NEW.total_wait_duration_seconds := v_wait_total;
  NEW.total_service_duration_seconds := v_service_total;
  NEW.avg_wait_duration_seconds := CASE
    WHEN v_completed > 0 THEN round(v_wait_total::numeric / v_completed, 2) ELSE 0 END;
  NEW.avg_service_duration_seconds := CASE
    WHEN v_completed > 0 THEN round(v_service_total::numeric / v_completed, 2) ELSE 0 END;
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.recompute_branch_daily_summary_row() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.recompute_branch_daily_summary_row() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS recompute_branch_daily_summary_trg ON public.branch_daily_summaries;
CREATE TRIGGER recompute_branch_daily_summary_trg
BEFORE INSERT OR UPDATE ON public.branch_daily_summaries
FOR EACH ROW EXECUTE FUNCTION private.recompute_branch_daily_summary_row();

-- Cross-date consistency: whenever a ticket's lifecycle changes, refresh every
-- Asia/Karachi day the ticket contributed to BEFORE and AFTER the change
-- (issued / first-called / completed days). Example: a ticket printed on day 1,
-- skipped on day 1 and completed on day 2 (or synced late after an outage)
-- immediately removes it from day 1's skipped count and adds it to day 2's
-- completed count. Rows are recomputed from the projection by the trigger
-- above, so repeated refreshes are idempotent and never double count.
-- Duplicate event_ids and stale (lower-sequence) replays do not change the
-- projection row, so they do not fire any refresh.
CREATE OR REPLACE FUNCTION private.refresh_ticket_summary_dates()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_dates DATE[] := '{}';
  v_day DATE;
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.issued_at IS NOT DISTINCT FROM OLD.issued_at
     AND NEW.called_at IS NOT DISTINCT FROM OLD.called_at
     AND NEW.served_at IS NOT DISTINCT FROM OLD.served_at
     AND NEW.completed_at IS NOT DISTINCT FROM OLD.completed_at THEN
    RETURN NULL;
  END IF;

  v_dates := array_append(v_dates, (NEW.issued_at AT TIME ZONE 'Asia/Karachi')::date);
  IF NEW.called_at IS NOT NULL THEN
    v_dates := array_append(v_dates, (NEW.called_at AT TIME ZONE 'Asia/Karachi')::date);
  END IF;
  IF NEW.completed_at IS NOT NULL THEN
    v_dates := array_append(v_dates, (NEW.completed_at AT TIME ZONE 'Asia/Karachi')::date);
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_dates := array_append(v_dates, (OLD.issued_at AT TIME ZONE 'Asia/Karachi')::date);
    IF OLD.called_at IS NOT NULL THEN
      v_dates := array_append(v_dates, (OLD.called_at AT TIME ZONE 'Asia/Karachi')::date);
    END IF;
    IF OLD.completed_at IS NOT NULL THEN
      v_dates := array_append(v_dates, (OLD.completed_at AT TIME ZONE 'Asia/Karachi')::date);
    END IF;
  END IF;

  FOR v_day IN SELECT DISTINCT d FROM unnest(v_dates) AS d WHERE d IS NOT NULL ORDER BY d LOOP
    INSERT INTO public.branch_daily_summaries (branch_id, summary_date, last_event_at, updated_at)
    VALUES (NEW.branch_id, v_day, now(), now())
    ON CONFLICT (branch_id, summary_date) DO UPDATE
    SET updated_at = now();
  END LOOP;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.refresh_ticket_summary_dates() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.refresh_ticket_summary_dates() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS refresh_ticket_summary_dates_trg ON public.branch_current_tickets;
CREATE TRIGGER refresh_ticket_summary_dates_trg
AFTER INSERT OR UPDATE ON public.branch_current_tickets
FOR EACH ROW EXECUTE FUNCTION private.refresh_ticket_summary_dates();

-- Service-only maintenance helper: rebuild summaries for a branch/date window.
CREATE OR REPLACE FUNCTION private.rebuild_branch_daily_summaries(
  p_branch_id UUID DEFAULT NULL,
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count INTEGER := 0;
BEGIN
  WITH ticket_days AS (
    SELECT bct.branch_id, (bct.issued_at AT TIME ZONE 'Asia/Karachi')::date AS d
    FROM public.branch_current_tickets bct
    WHERE p_branch_id IS NULL OR bct.branch_id = p_branch_id
    UNION
    SELECT bct.branch_id, (bct.completed_at AT TIME ZONE 'Asia/Karachi')::date
    FROM public.branch_current_tickets bct
    WHERE bct.completed_at IS NOT NULL
      AND (p_branch_id IS NULL OR bct.branch_id = p_branch_id)
    UNION
    SELECT bds.branch_id, bds.summary_date
    FROM public.branch_daily_summaries bds
    WHERE p_branch_id IS NULL OR bds.branch_id = p_branch_id
  ),
  scoped AS (
    SELECT DISTINCT td.branch_id, td.d
    FROM ticket_days td
    JOIN public.branches b ON b.id = td.branch_id
    WHERE (p_start_date IS NULL OR td.d >= p_start_date)
      AND (p_end_date IS NULL OR td.d <= p_end_date)
  ),
  upserted AS (
    INSERT INTO public.branch_daily_summaries (branch_id, summary_date, last_event_at, updated_at)
    SELECT s.branch_id, s.d, now(), now()
    FROM scoped s
    ON CONFLICT (branch_id, summary_date) DO UPDATE
    SET updated_at = now()
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_count FROM upserted;

  RETURN v_count;
END;
$$;

ALTER FUNCTION private.rebuild_branch_daily_summaries(UUID, DATE, DATE) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.rebuild_branch_daily_summaries(UUID, DATE, DATE) FROM PUBLIC, anon, authenticated;

-- One-time rebuild of all historical summaries from the ticket projection.
SELECT private.rebuild_branch_daily_summaries(NULL, NULL, NULL);

-- ============================================================================
-- 4a. public.get_executive_metrics (heartbeat window + Asia/Karachi date)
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
  v_operational_date date := coalesce(p_summary_date, (now() at time zone 'Asia/Karachi')::date);
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_fresh interval := private.branch_heartbeat_fresh_interval();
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

  v_day_start := (v_operational_date::timestamp at time zone 'Asia/Karachi');
  v_day_end := ((v_operational_date + 1)::timestamp at time zone 'Asia/Karachi');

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
    select b.id, b.status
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
            and bi.last_heartbeat_at >= now() - v_fresh
        )
      ) as connected_branches,
      count(*) filter (
        where not exists (
          select 1
          from public.branch_installations bi
          where bi.branch_id = sb.id
            and bi.status = 'active'
            and bi.last_heartbeat_at >= now() - v_fresh
        )
      ) as offline_branches
    from scoped_branches sb
  ),
  ticket_stats as (
    select
      count(*) filter (
        where bct.issued_at >= v_day_start and bct.issued_at < v_day_end
          and bct.status in ('waiting', 'called', 'serving', 'held')
      ) as active_tickets,
      count(*) filter (
        where bct.issued_at >= v_day_start and bct.issued_at < v_day_end
          and bct.status = 'waiting'
      ) as waiting_tickets,
      count(*) filter (
        where bct.issued_at >= v_day_start and bct.issued_at < v_day_end
          and bct.status = 'serving'
      ) as serving_tickets,
      count(*) filter (
        where bct.issued_at >= v_day_start and bct.issued_at < v_day_end
          and bct.status = 'held'
      ) as held_tickets,
      count(*) filter (
        where bct.issued_at < v_day_start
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
      case
        when coalesce(sum(bds.total_tickets_completed), 0) > 0
        then round(sum(bds.total_wait_duration_seconds)::numeric / sum(bds.total_tickets_completed), 1)
        else 0
      end as avg_wait_seconds
    from public.branch_daily_summaries bds
    join scoped_branches sb on sb.id = bds.branch_id
    where bds.summary_date = v_operational_date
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
    'avg_wait_seconds', ss.avg_wait_seconds,
    'summary_date', v_operational_date,
    'server_time', now()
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
-- 4b. public.get_branch_monitoring_cards (heartbeat window + Asia/Karachi date)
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
  v_operational_date date := (now() at time zone 'Asia/Karachi')::date;
  v_day_start timestamptz := ((now() at time zone 'Asia/Karachi')::date::timestamp at time zone 'Asia/Karachi');
  v_day_end timestamptz := (((now() at time zone 'Asia/Karachi')::date + 1)::timestamp at time zone 'Asia/Karachi');
  v_fresh interval := private.branch_heartbeat_fresh_interval();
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
    coalesce(bi.status = 'active' and bi.last_heartbeat_at >= now() - v_fresh, false) as is_connected,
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
        and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
    ) as active_tickets,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and bct.status = 'waiting'
        and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
    ) as waiting_tickets,
    (
      select count(*)
      from public.branch_current_tickets bct
      where bct.branch_id = b.id
        and bct.branch_id = any(v_allowed_branch_ids)
        and bct.status = 'serving'
        and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
    ) as serving_tickets,
    coalesce((
      select sum(bds.total_tickets_completed)
      from public.branch_daily_summaries bds
      where bds.branch_id = b.id
        and bds.branch_id = any(v_allowed_branch_ids)
        and bds.summary_date = v_operational_date
    ), 0::bigint) as completed_today
  from public.branches b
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
-- 4c. public.get_analytics_sync_health_history (heartbeat window)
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
  v_fresh interval := private.branch_heartbeat_fresh_interval();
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
    coalesce(bit.status = 'active' and bit.last_heartbeat_at >= now() - v_fresh, false) as is_connected,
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
-- 4d. public.get_department_monitoring — scope ticket counts to the Karachi day
--     (previously counted every ticket ever recorded, i.e. lifetime totals,
--     while the UI labels them "today").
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
  v_day_start timestamptz;
  v_day_end timestamptz;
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

  v_day_start := (v_date::timestamp at time zone 'Asia/Karachi');
  v_day_end := ((v_date + 1)::timestamp at time zone 'Asia/Karachi');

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
    coalesce(count(bct.ticket_id) filter (
      where bct.status = 'waiting' and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
    ), 0)::bigint as waiting_tickets,
    coalesce(count(bct.ticket_id) filter (
      where bct.status = 'serving' and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
    ), 0)::bigint as serving_tickets,
    coalesce(count(bct.ticket_id) filter (
      where bct.status = 'completed'
        and (
          (bct.completed_at >= v_day_start and bct.completed_at < v_day_end)
          or (bct.completed_at is null and bct.issued_at >= v_day_start and bct.issued_at < v_day_end)
        )
    ), 0)::bigint as completed_tickets,
    coalesce(count(bct.ticket_id) filter (
      where bct.status = 'skipped' and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
    ), 0)::bigint as skipped_tickets,
    coalesce(count(bct.ticket_id) filter (
      where bct.status = 'held' and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
    ), 0)::bigint as held_tickets,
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
      array_agg(bct.ticket_number order by bct.served_at desc) filter (
        where bct.status = 'serving' and bct.issued_at >= v_day_start and bct.issued_at < v_day_end
      ),
      '{}'::text[]
    ) as currently_serving_tickets
  from public.branch_departments bd
  join public.branches b on b.id = bd.branch_id
  left join public.branch_current_tickets bct
    on bct.branch_id = bd.branch_id
   and bct.branch_id = any(v_allowed_branch_ids)
   and bct.department_id = bd.department_id
   and (
     (bct.issued_at >= v_day_start and bct.issued_at < v_day_end)
     or (bct.completed_at >= v_day_start and bct.completed_at < v_day_end)
   )
  where bd.branch_id = any(v_allowed_branch_ids)
  group by bd.branch_id, b.name, bd.department_id, bd.name, bd.prefix, bd.code
  order by b.name asc, bd.name asc;
end;
$$;

-- ============================================================================
-- 5. Ownership & ACLs (unchanged contract)
-- ============================================================================
alter function public.get_department_monitoring(uuid, date) owner to postgres;
revoke all on function public.get_department_monitoring(uuid, date) from public, anon;
grant execute on function public.get_department_monitoring(uuid, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_executive_metrics(uuid, date) owner to postgres;
revoke all on function public.get_executive_metrics(uuid, date) from public, anon;
grant execute on function public.get_executive_metrics(uuid, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_branch_monitoring_cards() owner to postgres;
revoke all on function public.get_branch_monitoring_cards() from public, anon;
grant execute on function public.get_branch_monitoring_cards()
  to postgres, service_role, authenticated, supabase_read_only_user;

alter function public.get_analytics_sync_health_history(uuid, date, date) owner to postgres;
revoke all on function public.get_analytics_sync_health_history(uuid, date, date) from public, anon;
grant execute on function public.get_analytics_sync_health_history(uuid, date, date)
  to postgres, service_role, authenticated, supabase_read_only_user;

-- ============================================================================
-- 6. Transactional catalog assertions
-- ============================================================================
DO $$
DECLARE
  v_sig TEXT;
  v_secdef BOOLEAN;
  v_owner TEXT;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.record_branch_heartbeat(uuid, text, integer)',
    'public.get_executive_metrics(uuid, date)',
    'public.get_branch_monitoring_cards()',
    'public.get_analytics_sync_health_history(uuid, date, date)',
    'public.get_department_monitoring(uuid, date)'
  ] LOOP
    SELECT p.prosecdef, pg_get_userbyid(p.proowner)
    INTO v_secdef, v_owner
    FROM pg_catalog.pg_proc p
    WHERE p.oid = v_sig::regprocedure;

    IF v_secdef IS DISTINCT FROM true OR v_owner IS DISTINCT FROM 'postgres' THEN
      RAISE EXCEPTION 'Heartbeat migration assertion failed for %', v_sig;
    END IF;
  END LOOP;

  IF has_function_privilege('anon', 'public.record_branch_heartbeat(uuid, text, integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.record_branch_heartbeat(uuid, text, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'record_branch_heartbeat must be service_role only';
  END IF;
END;
$$;

COMMIT;
