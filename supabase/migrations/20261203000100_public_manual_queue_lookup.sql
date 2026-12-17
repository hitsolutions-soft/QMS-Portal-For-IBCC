-- ============================================================================
-- Migration: 20261203000100_public_manual_queue_lookup.sql
-- Description: QMS Public Services — Manual Queue Lookup & Dynamic Branch
--              Discovery Hardening (Additive, Idempotent)
--   - Extends public.consume_public_rate_limit with 'queue_manual_lookup' bucket.
--   - Adds composite branch + normalized ticket_number index on
--     public.branch_current_tickets for fast, branch-isolated lookups.
--   - Adds public.public_track_ticket_by_number(p_branch_ref, p_ticket_number)
--     strictly restricted to service_role (Edge-gated), enforcing:
--       * Authoritative Head Office active branch registration check
--         (independent of branch sync online/offline heartbeat status)
--       * Auto-resolution ONLY when exactly 1 active branch exists; explicit
--         branch selection required whenever multiple active branches exist
--       * Strict branch_id isolation (never exposes another branch's ticket)
--       * Branch operational-day scoping, qr_tracking_enabled check,
--         revocation check, terminal-ticket live-queue suppression
--       * Zero internal database UUIDs, zero raw tokens/hashes, zero PII
-- ============================================================================

BEGIN;

-- Pre-flight ownership & BYPASSRLS assertion
DO $$
DECLARE
  v_runner_bypass BOOLEAN;
  v_runner_super BOOLEAN;
  v_tbl TEXT;
  v_owner TEXT;
  v_owner_bypass BOOLEAN;
  v_owner_super BOOLEAN;
BEGIN
  SELECT r.rolbypassrls, r.rolsuper
  INTO v_runner_bypass, v_runner_super
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF NOT (coalesce(v_runner_bypass, false) OR coalesce(v_runner_super, false)) THEN
    RAISE EXCEPTION 'ABORT: Migration role (%) lacks BYPASSRLS required for SECURITY DEFINER RPCs over FORCE RLS tables', current_user;
  END IF;

  FOREACH v_tbl IN ARRAY ARRAY['public.branches', 'public.branch_current_tickets'] LOOP
    SELECT r.rolname, r.rolbypassrls, r.rolsuper
    INTO v_owner, v_owner_bypass, v_owner_super
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = v_tbl::regclass;

    IF NOT (coalesce(v_owner_bypass, false) OR coalesce(v_owner_super, false)) THEN
      RAISE EXCEPTION 'ABORT: Table % owner (%) lacks BYPASSRLS', v_tbl, v_owner;
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 1. Extend Durable Public Rate Limiter Bucket Allowlist
-- ============================================================================

CREATE OR REPLACE FUNCTION public.consume_public_rate_limit(
  p_bucket TEXT,
  p_subject TEXT,
  p_max_requests INTEGER DEFAULT 60,
  p_window_seconds INTEGER DEFAULT 60,
  p_lockout_seconds INTEGER DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bucket TEXT := lower(trim(coalesce(p_bucket, '')));
  v_subject TEXT := left(trim(coalesce(p_subject, '')), 120);
  v_rate_key TEXT;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_count INTEGER := 0;
  v_locked_until TIMESTAMPTZ;
  v_allowed BOOLEAN := false;
  v_retry_after INTEGER := 0;
BEGIN
  IF v_bucket NOT IN (
    'queue_track',
    'queue_manual_lookup',
    'feedback_config',
    'feedback_validate',
    'feedback_submit'
  ) THEN
    RAISE EXCEPTION 'Invalid rate-limit bucket.';
  END IF;
  IF char_length(v_subject) < 1 THEN
    RAISE EXCEPTION 'Invalid rate-limit subject.';
  END IF;
  IF p_max_requests IS NULL OR p_max_requests < 1 OR p_max_requests > 300 THEN
    RAISE EXCEPTION 'Invalid p_max_requests (expected 1..300).';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds < 10 OR p_window_seconds > 3600 THEN
    RAISE EXCEPTION 'Invalid p_window_seconds (expected 10..3600).';
  END IF;
  IF p_lockout_seconds IS NULL OR p_lockout_seconds < 10 OR p_lockout_seconds > 3600 THEN
    RAISE EXCEPTION 'Invalid p_lockout_seconds (expected 10..3600).';
  END IF;

  v_rate_key := left(v_bucket || ':' || v_subject, 160);

  IF random() < 0.02 THEN
    PERFORM private.cleanup_public_rate_limits(50);
  END IF;

  INSERT INTO private.public_rate_limits AS rl (
    rate_key,
    request_count,
    window_started_at,
    locked_until,
    updated_at
  ) VALUES (
    v_rate_key,
    1,
    v_now,
    NULL,
    v_now
  )
  ON CONFLICT (rate_key) DO UPDATE SET
    request_count = CASE
      WHEN rl.locked_until IS NOT NULL AND rl.locked_until > v_now THEN
        LEAST(rl.request_count + 1, p_max_requests + 1)
      WHEN (rl.locked_until IS NOT NULL AND rl.locked_until <= v_now)
        OR (rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now) THEN
        1
      ELSE
        rl.request_count + 1
    END,
    window_started_at = CASE
      WHEN rl.locked_until IS NOT NULL AND rl.locked_until > v_now THEN
        rl.window_started_at
      WHEN (rl.locked_until IS NOT NULL AND rl.locked_until <= v_now)
        OR (rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now) THEN
        v_now
      ELSE
        rl.window_started_at
    END,
    locked_until = CASE
      WHEN rl.locked_until IS NOT NULL AND rl.locked_until > v_now THEN
        rl.locked_until
      WHEN (rl.locked_until IS NOT NULL AND rl.locked_until <= v_now)
        OR (rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now) THEN
        NULL
      WHEN rl.request_count + 1 > p_max_requests THEN
        v_now + make_interval(secs => p_lockout_seconds)
      ELSE
        NULL
    END,
    updated_at = v_now
  RETURNING request_count, locked_until
  INTO v_count, v_locked_until;

  v_allowed := (v_count <= p_max_requests) AND (v_locked_until IS NULL OR v_locked_until <= v_now);

  IF NOT v_allowed THEN
    v_retry_after := GREATEST(
      1,
      ceil(extract(epoch FROM (coalesce(v_locked_until, v_now + make_interval(secs => p_lockout_seconds)) - v_now)))::integer
    );
  END IF;

  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'request_count', v_count,
    'max_requests', p_max_requests,
    'retry_after_seconds', v_retry_after
  );
END;
$$;

REVOKE ALL ON FUNCTION public.consume_public_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_public_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

-- ============================================================================
-- 2. Branch-Scoped Ticket Number Lookup Index
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_branch_current_tickets_branch_number_issued
  ON public.branch_current_tickets (branch_id, upper(trim(ticket_number)), issued_at DESC);

-- ============================================================================
-- 3. Public Manual Queue Lookup RPC (service_role ONLY — Edge-Gated)
--    Allows applicants to look up their current-day queue status by ticket
--    number + branch without exposing internal UUIDs, PII, or other branches.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_track_ticket_by_number(
  p_branch_ref TEXT,
  p_ticket_number TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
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
    'estimated_wait_minutes', v_est_wait_minutes,
    'issued_at', v_ticket.issued_at,
    'called_at', v_ticket.called_at,
    'served_at', v_ticket.served_at,
    'completed_at', v_ticket.completed_at,
    'last_updated_at', v_ticket.updated_at,
    'last_sync_at', v_telemetry.last_ingested_at,
    'branch_is_connected', coalesce(v_telemetry.status = 'active' AND v_telemetry.last_heartbeat_at >= now() - interval '5 minutes', false),
    'qr_tracking_enabled', true,
    'server_time', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_track_ticket_by_number(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_track_ticket_by_number(TEXT, TEXT) TO service_role;

-- Defensive overload privilege sweep for newly added/updated RPCs
DO $$
DECLARE
  v_fn RECORD;
BEGIN
  FOR v_fn IN
    SELECT
      p.oid,
      p.proname,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'public_track_ticket_by_number',
        'consume_public_rate_limit'
      )
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated',
      v_fn.proname,
      v_fn.identity_args
    );
  END LOOP;
END $$;

COMMIT;
