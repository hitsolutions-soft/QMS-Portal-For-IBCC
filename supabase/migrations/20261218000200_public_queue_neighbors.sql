-- Public queue tracking: show who is just before/after the applicant's ticket.
--
-- Re-creates public_track_ticket_by_number and public_track_ticket_by_token from
-- their live definitions with only these additions (same signatures, same checks):
--   * waiting_behind  - waiting tickets after this one in the same department today
--   * tickets_ahead   - up to 3 ticket numbers immediately before this one
--   * tickets_behind  - up to 3 ticket numbers immediately after this one
--   * branch_is_connected uses the shared 45 s heartbeat freshness rule
--     (private.branch_heartbeat_fresh_interval) instead of a 5 minute window.
-- Ticket numbers only; no internal ids, tokens or personal data are added.
-- Additive response keys: existing clients ignore them.

BEGIN;

CREATE OR REPLACE FUNCTION public.public_track_ticket_by_number(p_branch_ref text, p_ticket_number text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_ref TEXT := trim(coalesce(p_branch_ref, ''));
  v_ticket_num TEXT := upper(trim(coalesce(p_ticket_number, '')));
  v_active_branch_count INTEGER := 0;
  v_branch RECORD;
  v_ticket RECORD;
  v_department RECORD;
  v_counter_number INTEGER := NULL;
  v_counter_name TEXT := NULL;
  v_tz TEXT;
  v_branch_today DATE;
  v_is_terminal BOOLEAN := false;
  v_serving_ticket TEXT := NULL;
  v_upcoming_tickets JSONB := '[]'::jsonb;
  v_waiting_ahead INTEGER := 0;
  v_waiting_behind INTEGER := 0;
  v_tickets_ahead JSONB := '[]'::jsonb;
  v_tickets_behind JSONB := '[]'::jsonb;
  v_avg_service_sec NUMERIC := 180;
  v_est_wait_minutes INTEGER := 0;
  v_telemetry RECORD;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF v_ticket_num = '' OR char_length(v_ticket_num) > 30 OR v_ticket_num !~ '^[A-Z0-9][A-Z0-9 _-]{0,29}$' THEN
    RETURN jsonb_build_object(
      'found', false,
      'code', 'INVALID_TICKET_NUMBER',
      'error', 'Please enter a valid ticket or queue number.'
    );
  END IF;

  IF char_length(v_ref) > 64 THEN
    RETURN jsonb_build_object(
      'found', false,
      'code', 'INVALID_BRANCH',
      'error', 'Selected branch is not available.'
    );
  END IF;

  -- Resolve authoritative registered/active branch from public.branches.
  -- When p_branch_ref is omitted, auto-select ONLY if exactly 1 active branch exists;
  -- never guess across multiple branches.
  IF v_ref = '' THEN
    SELECT count(*)
    INTO v_active_branch_count
    FROM public.branches
    WHERE status = 'active';

    IF v_active_branch_count <> 1 THEN
      RETURN jsonb_build_object(
        'found', false,
        'code', 'BRANCH_REQUIRED',
        'error', 'Please select a branch to look up your queue ticket.'
      );
    END IF;

    SELECT id, code, name, status, timezone, coalesce(qr_tracking_enabled, true) AS qr_tracking_enabled
    INTO v_branch
    FROM public.branches
    WHERE status = 'active'
    LIMIT 1;
  ELSE
    SELECT id, code, name, status, timezone, coalesce(qr_tracking_enabled, true) AS qr_tracking_enabled
    INTO v_branch
    FROM public.branches
    WHERE status = 'active'
      AND (
        upper(code) = upper(v_ref)
        OR (v_ref ~ v_uuid_regex AND id = v_ref::uuid)
      )
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'found', false,
        'code', 'INVALID_BRANCH',
        'error', 'Selected branch is not available.'
      );
    END IF;
  END IF;

  IF NOT coalesce(v_branch.qr_tracking_enabled, true) THEN
    RETURN jsonb_build_object(
      'found', false,
      'error', 'Public online queue tracking is currently disabled for this branch.'
    );
  END IF;

  v_tz := coalesce(nullif(trim(v_branch.timezone), ''), 'Asia/Karachi');
  v_branch_today := (now() AT TIME ZONE v_tz)::date;

  -- Strict branch-isolated lookup scoped to the selected branch and its current operational day
  SELECT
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
  INTO v_ticket
  FROM public.branch_current_tickets t
  WHERE t.branch_id = v_branch.id
    AND upper(trim(t.ticket_number)) = v_ticket_num
    AND (t.issued_at AT TIME ZONE v_tz)::date = v_branch_today
  ORDER BY t.issued_at DESC
  LIMIT 1;

  -- Uniform non-enumerating error for missing, cross-branch, historical, or revoked tickets
  IF NOT FOUND OR v_ticket.qr_token_revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'found', false,
      'error', 'Ticket was not found for the selected branch today.'
    );
  END IF;

  v_is_terminal := lower(coalesce(v_ticket.status, '')) IN ('completed', 'cancelled', 'skipped', 'cleared');

  SELECT name, code, prefix
  INTO v_department
  FROM public.branch_departments
  WHERE branch_id = v_ticket.branch_id AND department_id = v_ticket.department_id;

  IF NOT v_is_terminal AND v_ticket.counter_id IS NOT NULL THEN
    SELECT counter_number, counter_name
    INTO v_counter_number, v_counter_name
    FROM public.branch_current_counters
    WHERE branch_id = v_ticket.branch_id AND counter_id = v_ticket.counter_id;
  END IF;

  IF NOT v_is_terminal THEN
    SELECT current_ticket_number
    INTO v_serving_ticket
    FROM public.branch_current_counters
    WHERE branch_id = v_ticket.branch_id
      AND department_id = v_ticket.department_id
      AND current_ticket_number IS NOT NULL
      AND (last_seen_at AT TIME ZONE v_tz)::date = v_branch_today
    ORDER BY last_seen_at DESC
    LIMIT 1;

    IF v_serving_ticket IS NULL THEN
      SELECT ticket_number
      INTO v_serving_ticket
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status IN ('serving', 'called')
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
      ORDER BY coalesce(served_at, called_at, updated_at) DESC
      LIMIT 1;
    END IF;

    SELECT coalesce(jsonb_agg(u.ticket_number), '[]'::jsonb)
    INTO v_upcoming_tickets
    FROM (
      SELECT ticket_number
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
      ORDER BY
        CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END ASC,
        issued_at ASC
      LIMIT 5
    ) u;

    IF v_ticket.status = 'waiting' THEN
      SELECT count(*)
      INTO v_waiting_ahead
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
        AND (
          (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            < CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
          )
          OR (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            AND issued_at < v_ticket.issued_at
          )
        );


      -- Queue neighbours: tickets immediately before/after this one and how many wait behind it
      SELECT count(*)
      INTO v_waiting_behind
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND ticket_id <> v_ticket.ticket_id
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
        AND (
          CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END > CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
          OR (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            AND issued_at >= v_ticket.issued_at
          )
        );

      SELECT coalesce(jsonb_agg(a.ticket_number ORDER BY a.rk ASC, a.issued_at ASC), '[]'::jsonb)
      INTO v_tickets_ahead
      FROM (
        SELECT ticket_number, issued_at, CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END AS rk
        FROM public.branch_current_tickets
        WHERE branch_id = v_ticket.branch_id
          AND department_id = v_ticket.department_id
          AND status = 'waiting'
          AND ticket_id <> v_ticket.ticket_id
          AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
          AND (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END < CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            OR (
              CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
              AND issued_at < v_ticket.issued_at
            )
          )
        ORDER BY rk DESC, issued_at DESC
        LIMIT 3
      ) a;

      SELECT coalesce(jsonb_agg(b.ticket_number ORDER BY b.rk ASC, b.issued_at ASC), '[]'::jsonb)
      INTO v_tickets_behind
      FROM (
        SELECT ticket_number, issued_at, CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END AS rk
        FROM public.branch_current_tickets
        WHERE branch_id = v_ticket.branch_id
          AND department_id = v_ticket.department_id
          AND status = 'waiting'
          AND ticket_id <> v_ticket.ticket_id
          AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
          AND (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END > CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            OR (
              CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
              AND issued_at >= v_ticket.issued_at
            )
          )
        ORDER BY rk ASC, issued_at ASC
        LIMIT 3
      ) b;

      SELECT coalesce(avg_service_duration_seconds, 180)
      INTO v_avg_service_sec
      FROM public.branch_daily_summaries
      WHERE branch_id = v_ticket.branch_id
      ORDER BY summary_date DESC
      LIMIT 1;

      v_avg_service_sec := coalesce(v_avg_service_sec, 180);
      v_est_wait_minutes := round((v_waiting_ahead * v_avg_service_sec) / 60.0);
    END IF;
  END IF;

  SELECT last_heartbeat_at, last_ingested_at, status
  INTO v_telemetry
  FROM public.branch_installation_telemetry
  WHERE branch_id = v_ticket.branch_id
  ORDER BY last_heartbeat_at DESC NULLS LAST
  LIMIT 1;

  -- Sanitized public response: ZERO internal database UUIDs, ZERO raw tokens/hashes, ZERO PII
  RETURN jsonb_build_object(
    'found', true,
    'lookup_mode', 'manual',
    'ticket_number', v_ticket.ticket_number,
    'status', v_ticket.status,
    'priority', v_ticket.priority,
    'branch_name', coalesce(v_branch.name, 'Regional Office'),
    'branch_code', coalesce(v_branch.code, 'BRANCH'),
    'department_name', coalesce(v_department.name, 'General Service'),
    'department_code', coalesce(v_department.code, 'DEP'),
    'counter_number', v_counter_number,
    'counter_name', v_counter_name,
    'currently_serving_ticket', v_serving_ticket,
    'upcoming_tickets', v_upcoming_tickets,
    'queue_position', CASE WHEN v_ticket.status = 'waiting' THEN v_waiting_ahead + 1 ELSE 0 END,
    'waiting_ahead', v_waiting_ahead,
    'waiting_behind', v_waiting_behind,
    'tickets_ahead', v_tickets_ahead,
    'tickets_behind', v_tickets_behind,
    'estimated_wait_minutes', v_est_wait_minutes,
    'issued_at', v_ticket.issued_at,
    'called_at', v_ticket.called_at,
    'served_at', v_ticket.served_at,
    'completed_at', v_ticket.completed_at,
    'last_updated_at', v_ticket.updated_at,
    'last_sync_at', v_telemetry.last_ingested_at,
    'branch_is_connected', coalesce(v_telemetry.status = 'active' AND v_telemetry.last_heartbeat_at >= now() - private.branch_heartbeat_fresh_interval(), false),
    'qr_tracking_enabled', true,
    'server_time', now()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.public_track_ticket_by_number(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_track_ticket_by_number(TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.public_track_ticket_by_token(p_token_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_hash CHAR(64);
  v_ticket RECORD;
  v_branch RECORD;
  v_department RECORD;
  v_counter_number INTEGER := NULL;
  v_counter_name TEXT := NULL;
  v_tz TEXT;
  v_branch_today DATE;
  v_ttl_hours INTEGER := private.get_qr_token_lifetime_hours();
  v_is_terminal BOOLEAN := false;
  v_serving_ticket TEXT := NULL;
  v_upcoming_tickets JSONB := '[]'::jsonb;
  v_waiting_ahead INTEGER := 0;
  v_waiting_behind INTEGER := 0;
  v_tickets_ahead JSONB := '[]'::jsonb;
  v_tickets_behind JSONB := '[]'::jsonb;
  v_avg_service_sec NUMERIC := 180;
  v_est_wait_minutes INTEGER := 0;
  v_feedback_submitted BOOLEAN := false;
  v_telemetry RECORD;
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) <> 64 OR lower(trim(p_token_hash)) !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('found', false, 'error', 'Invalid tracking token format.');
  END IF;

  v_hash := lower(trim(p_token_hash));

  SELECT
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
    t.qr_token_created_at,
    t.qr_token_revoked_at,
    t.updated_at
  INTO v_ticket
  FROM public.branch_current_tickets t
  WHERE t.qr_token_hash = v_hash;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'error', 'Ticket not found or tracking token has expired.');
  END IF;

  -- H-3: Reject revoked tokens
  IF v_ticket.qr_token_revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('found', false, 'error', 'This queue tracking token has been revoked by administration.');
  END IF;

  -- H-3: Require active branch status AND qr_tracking_enabled
  SELECT name, code, status, timezone, coalesce(qr_tracking_enabled, true) AS qr_tracking_enabled
  INTO v_branch
  FROM public.branches
  WHERE id = v_ticket.branch_id;

  IF NOT FOUND OR v_branch.status <> 'active' THEN
    RETURN jsonb_build_object('found', false, 'error', 'Public online queue tracking is currently unavailable for this branch.');
  END IF;

  IF NOT coalesce(v_branch.qr_tracking_enabled, true) THEN
    RETURN jsonb_build_object('found', false, 'error', 'Public online queue tracking is currently disabled for this branch.');
  END IF;

  -- H-4: Enforce configured QR tracking lifetime (default 4 hours)
  IF coalesce(v_ticket.qr_token_created_at, v_ticket.issued_at) < now() - make_interval(hours => v_ttl_hours) THEN
    RETURN jsonb_build_object('found', false, 'error', 'Ticket not found or tracking token has expired.');
  END IF;

  v_tz := coalesce(nullif(trim(v_branch.timezone), ''), 'Asia/Karachi');
  v_branch_today := (now() AT TIME ZONE v_tz)::date;
  v_is_terminal := lower(coalesce(v_ticket.status, '')) IN ('completed', 'cancelled', 'skipped', 'cleared');

  SELECT name, code, prefix
  INTO v_department
  FROM public.branch_departments
  WHERE branch_id = v_ticket.branch_id AND department_id = v_ticket.department_id;

  -- Counter details only for non-terminal called/serving tickets (initialized scalars prevent SQLSTATE 55000)
  IF NOT v_is_terminal AND v_ticket.counter_id IS NOT NULL THEN
    SELECT counter_number, counter_name
    INTO v_counter_number, v_counter_name
    FROM public.branch_current_counters
    WHERE branch_id = v_ticket.branch_id AND counter_id = v_ticket.counter_id;
  END IF;

  -- H-4: Suppress live queue data for terminal tickets; scope active queues strictly to branch operational day
  IF NOT v_is_terminal THEN
    SELECT current_ticket_number
    INTO v_serving_ticket
    FROM public.branch_current_counters
    WHERE branch_id = v_ticket.branch_id
      AND department_id = v_ticket.department_id
      AND current_ticket_number IS NOT NULL
      AND (last_seen_at AT TIME ZONE v_tz)::date = v_branch_today
    ORDER BY last_seen_at DESC
    LIMIT 1;

    IF v_serving_ticket IS NULL THEN
      SELECT ticket_number
      INTO v_serving_ticket
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status IN ('serving', 'called')
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
      ORDER BY coalesce(served_at, called_at, updated_at) DESC
      LIMIT 1;
    END IF;

    SELECT coalesce(jsonb_agg(u.ticket_number), '[]'::jsonb)
    INTO v_upcoming_tickets
    FROM (
      SELECT ticket_number
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
      ORDER BY
        CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END ASC,
        issued_at ASC
      LIMIT 5
    ) u;

    IF v_ticket.status = 'waiting' THEN
      SELECT count(*)
      INTO v_waiting_ahead
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
        AND (
          (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            < CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
          )
          OR (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            AND issued_at < v_ticket.issued_at
          )
        );


      -- Queue neighbours: tickets immediately before/after this one and how many wait behind it
      SELECT count(*)
      INTO v_waiting_behind
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND ticket_id <> v_ticket.ticket_id
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
        AND (
          CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END > CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
          OR (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            AND issued_at >= v_ticket.issued_at
          )
        );

      SELECT coalesce(jsonb_agg(a.ticket_number ORDER BY a.rk ASC, a.issued_at ASC), '[]'::jsonb)
      INTO v_tickets_ahead
      FROM (
        SELECT ticket_number, issued_at, CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END AS rk
        FROM public.branch_current_tickets
        WHERE branch_id = v_ticket.branch_id
          AND department_id = v_ticket.department_id
          AND status = 'waiting'
          AND ticket_id <> v_ticket.ticket_id
          AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
          AND (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END < CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            OR (
              CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
              AND issued_at < v_ticket.issued_at
            )
          )
        ORDER BY rk DESC, issued_at DESC
        LIMIT 3
      ) a;

      SELECT coalesce(jsonb_agg(b.ticket_number ORDER BY b.rk ASC, b.issued_at ASC), '[]'::jsonb)
      INTO v_tickets_behind
      FROM (
        SELECT ticket_number, issued_at, CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END AS rk
        FROM public.branch_current_tickets
        WHERE branch_id = v_ticket.branch_id
          AND department_id = v_ticket.department_id
          AND status = 'waiting'
          AND ticket_id <> v_ticket.ticket_id
          AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
          AND (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END > CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            OR (
              CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
              AND issued_at >= v_ticket.issued_at
            )
          )
        ORDER BY rk ASC, issued_at ASC
        LIMIT 3
      ) b;

      SELECT coalesce(avg_service_duration_seconds, 180)
      INTO v_avg_service_sec
      FROM public.branch_daily_summaries
      WHERE branch_id = v_ticket.branch_id
      ORDER BY summary_date DESC
      LIMIT 1;

      v_avg_service_sec := coalesce(v_avg_service_sec, 180);
      v_est_wait_minutes := round((v_waiting_ahead * v_avg_service_sec) / 60.0);
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.branch_feedback
    WHERE branch_id = v_ticket.branch_id
      AND qr_token_hash = v_hash
  ) INTO v_feedback_submitted;

  SELECT last_heartbeat_at, last_ingested_at, status
  INTO v_telemetry
  FROM public.branch_installation_telemetry
  WHERE branch_id = v_ticket.branch_id
  ORDER BY last_heartbeat_at DESC NULLS LAST
  LIMIT 1;

  RETURN jsonb_build_object(
    'found', true,
    'ticket_number', v_ticket.ticket_number,
    'status', v_ticket.status,
    'priority', v_ticket.priority,
    'branch_name', coalesce(v_branch.name, 'Regional Office'),
    'branch_code', coalesce(v_branch.code, 'BRANCH'),
    'city', NULL,
    'department_name', coalesce(v_department.name, 'General Service'),
    'department_code', coalesce(v_department.code, 'DEP'),
    'counter_number', v_counter_number,
    'counter_name', v_counter_name,
    'currently_serving_ticket', v_serving_ticket,
    'upcoming_tickets', v_upcoming_tickets,
    'queue_position', CASE WHEN v_ticket.status = 'waiting' THEN v_waiting_ahead + 1 ELSE 0 END,
    'waiting_ahead', v_waiting_ahead,
    'waiting_behind', v_waiting_behind,
    'tickets_ahead', v_tickets_ahead,
    'tickets_behind', v_tickets_behind,
    'estimated_wait_minutes', v_est_wait_minutes,
    'issued_at', v_ticket.issued_at,
    'called_at', v_ticket.called_at,
    'served_at', v_ticket.served_at,
    'completed_at', v_ticket.completed_at,
    'last_updated_at', v_ticket.updated_at,
    'last_sync_at', v_telemetry.last_ingested_at,
    'branch_is_connected', coalesce(v_telemetry.status = 'active' AND v_telemetry.last_heartbeat_at >= now() - private.branch_heartbeat_fresh_interval(), false),
    'qr_tracking_enabled', true,
    'feedback_submitted', v_feedback_submitted,
    'server_time', now()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.public_track_ticket_by_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_track_ticket_by_token(TEXT) TO service_role;

COMMIT;
