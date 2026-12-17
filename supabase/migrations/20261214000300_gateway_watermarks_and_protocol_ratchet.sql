-- ============================================================================
-- Migration: 20261214000300_gateway_watermarks_and_protocol_ratchet.sql
-- Finding:   C-4 Remediation Phase 1 — Gateway Watermarks & Protocol Protection
--
-- Description:
--   Implements the cloud-side database foundation required for QMS Universal
--   Migration 054 watermark bootstrap and protocol protection:
--   1. Ensures ALL cloud aggregate sequence columns use BIGINT (adds additive
--      `aggregate_sequence BIGINT NOT NULL DEFAULT 0` to `branch_departments`
--      and `branch_feedback`, and backfills from `ingested_events`).
--   2. Expands `ingested_events.aggregate_type` to include `feedback_complaint`
--      and adds additive `complaint_status TEXT` on `branch_feedback`.
--   3. Adds per-installation sync protocol ratchet columns on
--      `public.branch_installations` (`sync_protocol_version` DEFAULT 1,
--      `sync_protocol_upgraded_at`), preserving all existing v1 installations.
--   4. Adds read-only `STABLE` RPC `public.get_branch_sync_watermarks(UUID)`
--      returning authoritative per-aggregate BIGINT watermarks scoped strictly
--      to the verified installation's branch for counters, departments, tickets,
--      questionnaires, and feedback complaints.
--   5. Upgrades `public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER)`
--      (backward-compatible default `p_protocol_version = 1`) with:
--      - Atomic protocol version ratchet (accepts v1 until installation
--        successfully uses v2; afterward rejects downgraded v1 with SQLSTATE
--        40303 without revoking credentials or quarantining events).
--      - Safe v2 stale-sequence detection BEFORE `ingested_events` insert so
--        stale events are NEVER lost through `ingested_events(event_id)`
--        idempotency, while exact duplicate replays remain idempotent.
--      - Full preservation of C-1/C-2/C-3 protections, C-4 ticket projections,
--        H-6 safe questionnaire handling, and password-only auth.
-- ============================================================================

BEGIN;

-- 0. Pre-flight ownership & BYPASSRLS assertion
DO $$
DECLARE
  v_owner_bypass BOOLEAN;
  v_owner_super BOOLEAN;
BEGIN
  SELECT r.rolbypassrls, r.rolsuper
  INTO v_owner_bypass, v_owner_super
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = 'postgres';

  IF NOT FOUND OR NOT (coalesce(v_owner_bypass, false) OR coalesce(v_owner_super, false)) THEN
    RAISE EXCEPTION 'ABORT: Function owner role postgres lacks BYPASSRLS/SUPERUSER required for SECURITY DEFINER over FORCE RLS tables';
  END IF;
END;
$$;

-- ============================================================================
-- 1. Sync Protocol Version Ratchet Columns on public.branch_installations
-- ============================================================================

ALTER TABLE public.branch_installations
  ADD COLUMN IF NOT EXISTS sync_protocol_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS sync_protocol_upgraded_at TIMESTAMPTZ;

ALTER TABLE public.branch_installations
  DROP CONSTRAINT IF EXISTS branch_installations_sync_protocol_version_check;

ALTER TABLE public.branch_installations
  ADD CONSTRAINT branch_installations_sync_protocol_version_check
  CHECK (sync_protocol_version >= 1 AND sync_protocol_version <= 100);

-- ============================================================================
-- 2. BIGINT Aggregate Sequence Alignment & Feedback Complaint Support
-- ============================================================================

ALTER TABLE public.branch_departments
  ADD COLUMN IF NOT EXISTS aggregate_sequence BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.branch_departments
  DROP CONSTRAINT IF EXISTS branch_departments_aggregate_sequence_check;

ALTER TABLE public.branch_departments
  ADD CONSTRAINT branch_departments_aggregate_sequence_check
  CHECK (aggregate_sequence >= 0);

ALTER TABLE public.branch_feedback
  ADD COLUMN IF NOT EXISTS aggregate_sequence BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS complaint_status TEXT;

ALTER TABLE public.branch_feedback
  DROP CONSTRAINT IF EXISTS branch_feedback_aggregate_sequence_check;

ALTER TABLE public.branch_feedback
  ADD CONSTRAINT branch_feedback_aggregate_sequence_check
  CHECK (aggregate_sequence >= 0);

ALTER TABLE public.ingested_events
  DROP CONSTRAINT IF EXISTS ingested_events_aggregate_type_check;

ALTER TABLE public.ingested_events
  ADD CONSTRAINT ingested_events_aggregate_type_check
  CHECK (
    aggregate_type IN (
      'ticket',
      'counter',
      'department',
      'dispenser',
      'sequence_reset',
      'branch_sync',
      'feedback',
      'feedback_submission',
      'feedback_questionnaire',
      'feedback_complaint'
    )
  );

-- Composite index for fast per-branch / per-aggregate watermark lookups
CREATE INDEX IF NOT EXISTS ingested_events_branch_aggregate_seq_idx
  ON public.ingested_events (branch_id, aggregate_type, aggregate_id, aggregate_sequence DESC);

CREATE INDEX IF NOT EXISTS idx_branch_feedback_branch_complaint_seq
  ON public.branch_feedback (branch_id, idempotency_key)
  WHERE is_complaint = true OR complaint_status IS NOT NULL;

-- Backfill department watermarks from existing immutable event journal
UPDATE public.branch_departments bd
SET aggregate_sequence = src.max_seq
FROM (
  SELECT branch_id, aggregate_id, MAX(aggregate_sequence) AS max_seq
  FROM public.ingested_events
  WHERE aggregate_type = 'department'
  GROUP BY branch_id, aggregate_id
) src
WHERE bd.branch_id = src.branch_id
  AND bd.department_id = src.aggregate_id
  AND bd.aggregate_sequence < src.max_seq;

-- Backfill feedback/complaint watermarks from existing immutable event journal
UPDATE public.branch_feedback bf
SET aggregate_sequence = src.max_seq
FROM (
  SELECT branch_id, aggregate_id, MAX(aggregate_sequence) AS max_seq
  FROM public.ingested_events
  WHERE aggregate_type IN ('feedback', 'feedback_submission', 'feedback_complaint')
  GROUP BY branch_id, aggregate_id
) src
WHERE bf.branch_id = src.branch_id
  AND (bf.idempotency_key = src.aggregate_id OR bf.id = src.aggregate_id)
  AND bf.aggregate_sequence < src.max_seq;

-- ============================================================================
-- 3. Authoritative Single-Aggregate Watermark Lookup (Private Helper)
-- ============================================================================

CREATE OR REPLACE FUNCTION private.get_aggregate_watermark(
  p_branch_id UUID,
  p_aggregate_type TEXT,
  p_aggregate_id UUID
)
RETURNS BIGINT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_type TEXT := lower(trim(coalesce(p_aggregate_type, '')));
  v_proj_seq BIGINT;
  v_event_seq BIGINT;
BEGIN
  IF p_branch_id IS NULL OR p_aggregate_id IS NULL OR v_type = '' THEN
    RETURN NULL;
  END IF;

  IF v_type = 'counter' THEN
    SELECT aggregate_sequence INTO v_proj_seq
    FROM public.branch_current_counters
    WHERE branch_id = p_branch_id AND counter_id = p_aggregate_id;

    SELECT MAX(aggregate_sequence) INTO v_event_seq
    FROM public.ingested_events
    WHERE branch_id = p_branch_id AND aggregate_type = 'counter' AND aggregate_id = p_aggregate_id;

    RETURN GREATEST(v_proj_seq, v_event_seq);

  ELSIF v_type = 'department' THEN
    SELECT aggregate_sequence INTO v_proj_seq
    FROM public.branch_departments
    WHERE branch_id = p_branch_id AND department_id = p_aggregate_id;

    SELECT MAX(aggregate_sequence) INTO v_event_seq
    FROM public.ingested_events
    WHERE branch_id = p_branch_id AND aggregate_type = 'department' AND aggregate_id = p_aggregate_id;

    RETURN GREATEST(v_proj_seq, v_event_seq);

  ELSIF v_type = 'ticket' THEN
    SELECT aggregate_sequence INTO v_proj_seq
    FROM public.branch_current_tickets
    WHERE branch_id = p_branch_id AND ticket_id = p_aggregate_id;

    SELECT MAX(aggregate_sequence) INTO v_event_seq
    FROM public.ingested_events
    WHERE branch_id = p_branch_id AND aggregate_type = 'ticket' AND aggregate_id = p_aggregate_id;

    RETURN GREATEST(v_proj_seq, v_event_seq);

  ELSIF v_type = 'feedback_questionnaire' THEN
    SELECT aggregate_sequence INTO v_proj_seq
    FROM public.branch_feedback_questionnaires
    WHERE branch_id = p_branch_id AND questionnaire_id = p_aggregate_id;

    SELECT MAX(aggregate_sequence) INTO v_event_seq
    FROM public.ingested_events
    WHERE branch_id = p_branch_id
      AND (
        aggregate_type = 'feedback_questionnaire'
        OR (aggregate_type = 'feedback' AND event_type = 'feedback.questionnaire_published')
      )
      AND aggregate_id = p_aggregate_id;

    RETURN GREATEST(v_proj_seq, v_event_seq);

  ELSIF v_type IN ('feedback_complaint', 'feedback_submission', 'feedback') THEN
    SELECT MAX(aggregate_sequence) INTO v_proj_seq
    FROM public.branch_feedback
    WHERE branch_id = p_branch_id
      AND (idempotency_key = p_aggregate_id OR id = p_aggregate_id)
      AND aggregate_sequence > 0;

    SELECT MAX(aggregate_sequence) INTO v_event_seq
    FROM public.ingested_events
    WHERE branch_id = p_branch_id
      AND aggregate_type IN ('feedback_complaint', 'feedback_submission', 'feedback')
      AND aggregate_id = p_aggregate_id;

    RETURN GREATEST(v_proj_seq, v_event_seq);

  ELSE
    SELECT MAX(aggregate_sequence) INTO v_event_seq
    FROM public.ingested_events
    WHERE branch_id = p_branch_id
      AND aggregate_type = v_type
      AND aggregate_id = p_aggregate_id;

    RETURN v_event_seq;
  END IF;
END;
$$;

ALTER FUNCTION private.get_aggregate_watermark(UUID, TEXT, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.get_aggregate_watermark(UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.get_aggregate_watermark(UUID, TEXT, UUID) TO service_role;

-- ============================================================================
-- 4. Read-Only Authoritative Branch Watermarks RPC (STABLE, service_role only)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_branch_sync_watermarks(
  p_installation_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_branch_id UUID;
  v_status public.branch_installation_status;
  v_sync_protocol_version INTEGER;
  v_sync_protocol_upgraded_at TIMESTAMPTZ;
  v_counters JSONB := '{}'::jsonb;
  v_departments JSONB := '{}'::jsonb;
  v_tickets JSONB := '{}'::jsonb;
  v_questionnaires JSONB := '{}'::jsonb;
  v_feedback_complaints JSONB := '{}'::jsonb;
  v_counters_count INTEGER := 0;
  v_departments_count INTEGER := 0;
  v_tickets_count INTEGER := 0;
  v_questionnaires_count INTEGER := 0;
  v_feedback_complaints_count INTEGER := 0;
  v_global_max BIGINT := 0;
  v_cat_max BIGINT := 0;
BEGIN
  SELECT branch_id, status, sync_protocol_version, sync_protocol_upgraded_at
  INTO v_branch_id, v_status, v_sync_protocol_version, v_sync_protocol_upgraded_at
  FROM public.branch_installations
  WHERE id = p_installation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: Installation not found.' USING errcode = '40100';
  END IF;

  IF v_status = 'revoked' THEN
    RAISE EXCEPTION 'Branch installation has been revoked.' USING errcode = '40300';
  END IF;

  IF v_status = 'suspended' THEN
    RAISE EXCEPTION 'Branch installation is suspended.' USING errcode = '40301';
  END IF;

  IF v_status <> 'active' THEN
    RAISE EXCEPTION 'Branch installation is not active.' USING errcode = '40301';
  END IF;

  -- 1. Counters
  WITH agg AS (
    SELECT aggregate_id, MAX(aggregate_sequence)::bigint AS max_seq
    FROM (
      SELECT counter_id AS aggregate_id, aggregate_sequence
      FROM public.branch_current_counters
      WHERE branch_id = v_branch_id
      UNION ALL
      SELECT aggregate_id, aggregate_sequence
      FROM public.ingested_events
      WHERE branch_id = v_branch_id
        AND aggregate_type = 'counter'
    ) s
    GROUP BY aggregate_id
  )
  SELECT
    coalesce(jsonb_object_agg(aggregate_id::text, max_seq), '{}'::jsonb),
    count(*)::integer,
    coalesce(MAX(max_seq), 0)::bigint
  INTO v_counters, v_counters_count, v_cat_max
  FROM agg;
  v_global_max := GREATEST(v_global_max, v_cat_max);

  -- 2. Departments
  WITH agg AS (
    SELECT aggregate_id, MAX(aggregate_sequence)::bigint AS max_seq
    FROM (
      SELECT department_id AS aggregate_id, aggregate_sequence
      FROM public.branch_departments
      WHERE branch_id = v_branch_id
      UNION ALL
      SELECT aggregate_id, aggregate_sequence
      FROM public.ingested_events
      WHERE branch_id = v_branch_id
        AND aggregate_type = 'department'
    ) s
    GROUP BY aggregate_id
  )
  SELECT
    coalesce(jsonb_object_agg(aggregate_id::text, max_seq), '{}'::jsonb),
    count(*)::integer,
    coalesce(MAX(max_seq), 0)::bigint
  INTO v_departments, v_departments_count, v_cat_max
  FROM agg;
  v_global_max := GREATEST(v_global_max, v_cat_max);

  -- 3. Tickets
  WITH agg AS (
    SELECT aggregate_id, MAX(aggregate_sequence)::bigint AS max_seq
    FROM (
      SELECT ticket_id AS aggregate_id, aggregate_sequence
      FROM public.branch_current_tickets
      WHERE branch_id = v_branch_id
      UNION ALL
      SELECT aggregate_id, aggregate_sequence
      FROM public.ingested_events
      WHERE branch_id = v_branch_id
        AND aggregate_type = 'ticket'
    ) s
    GROUP BY aggregate_id
  )
  SELECT
    coalesce(jsonb_object_agg(aggregate_id::text, max_seq), '{}'::jsonb),
    count(*)::integer,
    coalesce(MAX(max_seq), 0)::bigint
  INTO v_tickets, v_tickets_count, v_cat_max
  FROM agg;
  v_global_max := GREATEST(v_global_max, v_cat_max);

  -- 4. Questionnaires
  WITH agg AS (
    SELECT aggregate_id, MAX(aggregate_sequence)::bigint AS max_seq
    FROM (
      SELECT questionnaire_id AS aggregate_id, aggregate_sequence
      FROM public.branch_feedback_questionnaires
      WHERE branch_id = v_branch_id
      UNION ALL
      SELECT aggregate_id, aggregate_sequence
      FROM public.ingested_events
      WHERE branch_id = v_branch_id
        AND (
          aggregate_type = 'feedback_questionnaire'
          OR (aggregate_type = 'feedback' AND event_type = 'feedback.questionnaire_published')
        )
    ) s
    GROUP BY aggregate_id
  )
  SELECT
    coalesce(jsonb_object_agg(aggregate_id::text, max_seq), '{}'::jsonb),
    count(*)::integer,
    coalesce(MAX(max_seq), 0)::bigint
  INTO v_questionnaires, v_questionnaires_count, v_cat_max
  FROM agg;
  v_global_max := GREATEST(v_global_max, v_cat_max);

  -- 5. Feedback Complaints
  WITH agg AS (
    SELECT aggregate_id, MAX(aggregate_sequence)::bigint AS max_seq
    FROM (
      SELECT coalesce(idempotency_key, id) AS aggregate_id, aggregate_sequence
      FROM public.branch_feedback
      WHERE branch_id = v_branch_id
        AND (is_complaint = true OR complaint_status IS NOT NULL)
        AND aggregate_sequence > 0
      UNION ALL
      SELECT aggregate_id, aggregate_sequence
      FROM public.ingested_events
      WHERE branch_id = v_branch_id
        AND (
          aggregate_type = 'feedback_complaint'
          OR (
            aggregate_type IN ('feedback_submission', 'feedback')
            AND (
              event_type LIKE 'feedback.complaint%'
              OR lower(trim(coalesce(payload ->> 'is_complaint', ''))) = 'true'
            )
          )
        )
    ) s
    GROUP BY aggregate_id
  )
  SELECT
    coalesce(jsonb_object_agg(aggregate_id::text, max_seq), '{}'::jsonb),
    count(*)::integer,
    coalesce(MAX(max_seq), 0)::bigint
  INTO v_feedback_complaints, v_feedback_complaints_count, v_cat_max
  FROM agg;
  v_global_max := GREATEST(v_global_max, v_cat_max);

  RETURN jsonb_build_object(
    'success', true,
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'sync_protocol_version', v_sync_protocol_version,
    'sync_protocol_upgraded_at', v_sync_protocol_upgraded_at,
    'watermarks', jsonb_build_object(
      'counters', v_counters,
      'departments', v_departments,
      'tickets', v_tickets,
      'questionnaires', v_questionnaires,
      'feedback_complaints', v_feedback_complaints
    ),
    'summary', jsonb_build_object(
      'counters_count', v_counters_count,
      'departments_count', v_departments_count,
      'tickets_count', v_tickets_count,
      'questionnaires_count', v_questionnaires_count,
      'feedback_complaints_count', v_feedback_complaints_count,
      'global_max_sequence', v_global_max
    ),
    'server_time', now()
  );
END;
$$;

ALTER FUNCTION public.get_branch_sync_watermarks(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_branch_sync_watermarks(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_branch_sync_watermarks(UUID) TO service_role;

-- ============================================================================
-- 5. Upgraded public.ingest_branch_event_batch with Protocol Ratchet & Safe
--    Stale-Sequence Reporting/Recovery (Non-Loss via Pre-Insert Watermark Check)
-- ============================================================================

-- Replace prior 3-argument signature with single backward-compatible 4-argument
-- signature (p_protocol_version DEFAULT 1) so 3-arg and 4-arg callers resolve
-- unambiguously without overload conflict.
DROP FUNCTION IF EXISTS public.ingest_branch_event_batch(UUID, JSONB, TEXT);

CREATE OR REPLACE FUNCTION public.ingest_branch_event_batch(
  p_installation_id UUID,
  p_events JSONB,
  p_client_ip TEXT DEFAULT NULL,
  p_protocol_version INTEGER DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_branch_id UUID;
  v_status public.branch_installation_status;
  v_min_protocol_version INTEGER;
  v_effective_protocol_version INTEGER;
  v_protocol_version INTEGER := coalesce(p_protocol_version, 1);
  v_events JSONB := coalesce(p_events, '[]'::jsonb);
  v_batch_size INTEGER := 0;
  v_event RECORD;
  v_event_id UUID;
  v_aggregate_type TEXT;
  v_aggregate_id UUID;
  v_aggregate_sequence BIGINT;
  v_event_type TEXT;
  v_schema_version TEXT;
  v_occurred_at TIMESTAMPTZ;
  v_actor JSONB;
  v_payload JSONB;
  v_metadata JSONB;
  v_existing_event_branch UUID;
  v_current_watermark BIGINT;
  v_agg_key TEXT;
  v_is_ticket_placeholder BOOLEAN;
  v_stale_aggregates TEXT[] := '{}';
  v_accepted_ids UUID[] := '{}';
  v_accepted_count INTEGER := 0;
  v_duplicate_count INTEGER := 0;
  v_stale_count INTEGER := 0;
  v_stale_events JSONB := '[]'::jsonb;
  v_inserted BOOLEAN;
  v_summary_date DATE;
  v_wait_sec INTEGER;
  v_serv_sec INTEGER;
  v_dept_id UUID;
  v_counter_id UUID;
  v_ticket_number TEXT;
  v_has_ticket_number BOOLEAN;
  v_ticket_priority TEXT;
  v_ticket_call_count INTEGER;
  v_raw_ticket_status TEXT;
  v_ticket_status TEXT;
  v_issued_at TIMESTAMPTZ;
  v_called_at TIMESTAMPTZ;
  v_served_at TIMESTAMPTZ;
  v_completed_at TIMESTAMPTZ;
  v_qr_hash CHAR(64);
  v_fb_dept_id UUID;
  v_fb_ticket_id UUID;
  v_fb_idempotency UUID;
  v_fb_rating INTEGER;
  v_fb_categories TEXT[];
  v_fb_comments TEXT;
  v_fb_channel TEXT;
  v_fb_submitted_at TIMESTAMPTZ;
  v_fb_is_complaint BOOLEAN;
  v_fb_complaint_status TEXT;
  v_fb_target_id UUID;
  v_q_obj JSONB;
  v_v_obj JSONB;
  v_q_questions JSONB;
  v_q_ver INTEGER;
  v_q_supported_langs TEXT[];
  v_q_channels TEXT[];
  v_sentinel_dept CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::uuid;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF v_protocol_version NOT IN (1, 2) THEN
    RAISE EXCEPTION 'Invalid sync protocol version %. Supported versions: 1, 2.', v_protocol_version
      USING errcode = '22023';
  END IF;

  IF jsonb_typeof(v_events) <> 'array' THEN
    RAISE EXCEPTION 'p_events must be a JSON array.' USING errcode = '22023';
  END IF;

  v_batch_size := jsonb_array_length(v_events);

  -- Lock installation row to serialize protocol ratchet transitions atomically
  SELECT branch_id, status, sync_protocol_version
  INTO v_branch_id, v_status, v_min_protocol_version
  FROM public.branch_installations
  WHERE id = p_installation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: Installation not found.' USING errcode = '40100';
  END IF;

  IF v_status = 'revoked' THEN
    RAISE EXCEPTION 'Branch installation has been revoked.' USING errcode = '40300';
  END IF;

  IF v_status = 'suspended' THEN
    RAISE EXCEPTION 'Branch installation is suspended.' USING errcode = '40301';
  END IF;

  IF v_status <> 'active' THEN
    RAISE EXCEPTION 'Branch installation is not active.' USING errcode = '40301';
  END IF;

  -- Protocol version ratchet: once upgraded to v2, reject downgraded v1 without
  -- revoking credentials or modifying installation status.
  IF v_protocol_version < v_min_protocol_version THEN
    RAISE EXCEPTION 'SYNC_PROTOCOL_DOWNGRADE_REJECTED: Sync protocol v% is rejected after installation upgraded to v%.',
      v_protocol_version, v_min_protocol_version
      USING errcode = '40303';
  END IF;

  FOR v_event IN SELECT * FROM jsonb_to_recordset(v_events) AS x(
    event_id UUID,
    branch_id UUID,
    installation_id UUID,
    aggregate_type TEXT,
    aggregate_id UUID,
    aggregate_sequence BIGINT,
    event_type TEXT,
    schema_version TEXT,
    occurred_at TIMESTAMPTZ,
    actor JSONB,
    payload JSONB,
    metadata JSONB
  ) LOOP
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

    -- C-1: Cross-branch spoofing check
    IF v_event.branch_id IS NOT NULL AND v_event.branch_id <> v_branch_id THEN
      RAISE EXCEPTION 'Cross-branch spoofing rejected: declared branch % does not match authenticated branch %.',
        v_event.branch_id, v_branch_id USING errcode = '40302';
    END IF;

    -- Idempotency check BEFORE stale-sequence evaluation so retries of already
    -- committed events are acknowledged as duplicates rather than flagged stale.
    SELECT branch_id
    INTO v_existing_event_branch
    FROM public.ingested_events
    WHERE event_id = v_event_id;

    IF FOUND THEN
      IF v_existing_event_branch <> v_branch_id THEN
        RAISE EXCEPTION 'Cross-branch event_id collision rejected for event %.', v_event_id
          USING errcode = '40302';
      END IF;
      v_accepted_ids := array_append(v_accepted_ids, v_event_id);
      v_duplicate_count := v_duplicate_count + 1;
      CONTINUE;
    END IF;

    -- Protocol v2 safe stale-sequence guard: check authoritative watermark BEFORE
    -- writing to public.ingested_events so stale events are NOT permanently burned
    -- by ingested_events(event_id) idempotency and can be re-sequenced and retried.
    IF v_protocol_version >= 2
      AND v_aggregate_type IN (
        'counter',
        'department',
        'ticket',
        'feedback_questionnaire',
        'feedback_complaint',
        'feedback_submission',
        'feedback'
      )
    THEN
      v_agg_key := v_aggregate_type || ':' || v_aggregate_id::text;
      v_current_watermark := private.get_aggregate_watermark(v_branch_id, v_aggregate_type, v_aggregate_id);

      v_is_ticket_placeholder := false;
      IF v_aggregate_type = 'ticket' AND v_event_type = 'ticket.created' THEN
        SELECT (ticket_number = 'UNKNOWN' OR department_id = v_sentinel_dept)
        INTO v_is_ticket_placeholder
        FROM public.branch_current_tickets
        WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id;
        v_is_ticket_placeholder := coalesce(v_is_ticket_placeholder, false);
      END IF;

      IF (
        (v_current_watermark IS NOT NULL AND v_aggregate_sequence <= v_current_watermark AND NOT v_is_ticket_placeholder)
        OR (v_agg_key = ANY(v_stale_aggregates))
      ) THEN
        IF NOT (v_agg_key = ANY(v_stale_aggregates)) THEN
          v_stale_aggregates := array_append(v_stale_aggregates, v_agg_key);
        END IF;

        v_stale_count := v_stale_count + 1;
        v_stale_events := v_stale_events || jsonb_build_array(
          jsonb_build_object(
            'event_id', v_event_id,
            'aggregate_type', v_aggregate_type,
            'aggregate_id', v_aggregate_id,
            'event_type', v_event_type,
            'incoming_sequence', v_aggregate_sequence,
            'current_watermark', coalesce(v_current_watermark, 0),
            'required_min_sequence', coalesce(v_current_watermark, 0) + 1,
            'code', CASE
              WHEN v_current_watermark IS NOT NULL AND v_aggregate_sequence <= v_current_watermark
                THEN 'STALE_AGGREGATE_SEQUENCE'
              ELSE 'STALE_AGGREGATE_FIFO_DEFERRED'
            END,
            'reason', CASE
              WHEN v_current_watermark IS NOT NULL AND v_aggregate_sequence <= v_current_watermark
                THEN format(
                  'Incoming aggregate_sequence (%s) is not greater than authoritative cloud watermark (%s). Advance local sequence and retry without quarantining.',
                  v_aggregate_sequence,
                  v_current_watermark
                )
              ELSE 'Event deferred behind an earlier stale-sequence event for the same aggregate. Refresh watermarks and retry in order.'
            END,
            'permanent', false,
            'retryable', true
          )
        );
        CONTINUE;
      END IF;
    END IF;

    v_inserted := false;
    INSERT INTO public.ingested_events (
      event_id, branch_id, installation_id, aggregate_type, aggregate_id,
      aggregate_sequence, event_type, schema_version, occurred_at, actor, payload, metadata
    ) VALUES (
      v_event_id, v_branch_id, p_installation_id, v_aggregate_type, v_aggregate_id,
      v_aggregate_sequence, v_event_type, v_schema_version, v_occurred_at, v_actor, v_payload, v_metadata
    )
    ON CONFLICT (event_id) DO NOTHING
    RETURNING true INTO v_inserted;

    v_accepted_ids := array_append(v_accepted_ids, v_event_id);

    IF v_inserted IS TRUE THEN
      v_accepted_count := v_accepted_count + 1;

      -- Department Aggregate projection (with BIGINT aggregate_sequence & safe delete)
      IF v_aggregate_type = 'department' THEN
        IF v_event_type = 'department.deleted' THEN
          INSERT INTO public.branch_departments (
            branch_id, department_id, name, code, prefix, active, aggregate_sequence, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            left(coalesce(nullif(trim(v_payload ->> 'name'), ''), nullif(trim(v_payload ->> 'department_name'), ''), 'Department ' || left(v_aggregate_id::text, 8)), 120),
            left(coalesce(nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 30),
            left(coalesce(nullif(trim(v_payload ->> 'prefix'), ''), nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 20),
            false,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, department_id) DO UPDATE
          SET active = false,
              aggregate_sequence = excluded.aggregate_sequence,
              updated_at = now()
          WHERE public.branch_departments.aggregate_sequence <= excluded.aggregate_sequence;
        ELSE
          INSERT INTO public.branch_departments (
            branch_id, department_id, name, code, prefix, active, aggregate_sequence, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            left(coalesce(nullif(trim(v_payload ->> 'name'), ''), nullif(trim(v_payload ->> 'department_name'), ''), 'Department ' || v_aggregate_id::text), 120),
            left(coalesce(nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 30),
            left(coalesce(nullif(trim(v_payload ->> 'prefix'), ''), nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 20),
            CASE WHEN lower(trim(coalesce(v_payload ->> 'active', ''))) IN ('true', 'false') THEN (v_payload ->> 'active')::boolean ELSE true END,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, department_id) DO UPDATE
          SET name = CASE
                WHEN nullif(trim(coalesce(v_payload ->> 'name', v_payload ->> 'department_name', '')), '') IS NOT NULL
                  THEN excluded.name
                ELSE public.branch_departments.name
              END,
              code = CASE
                WHEN nullif(trim(coalesce(v_payload ->> 'code', '')), '') IS NOT NULL
                  THEN excluded.code
                ELSE public.branch_departments.code
              END,
              prefix = CASE
                WHEN nullif(trim(coalesce(v_payload ->> 'prefix', v_payload ->> 'code', '')), '') IS NOT NULL
                  THEN excluded.prefix
                ELSE public.branch_departments.prefix
              END,
              active = CASE
                WHEN lower(trim(coalesce(v_payload ->> 'active', ''))) IN ('true', 'false')
                  THEN excluded.active
                ELSE public.branch_departments.active
              END,
              aggregate_sequence = excluded.aggregate_sequence,
              updated_at = now()
          WHERE public.branch_departments.aggregate_sequence <= excluded.aggregate_sequence;
        END IF;

      -- Counter Aggregate projection
      ELSIF v_aggregate_type = 'counter' THEN
        v_dept_id := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'new_department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'new_department_id')::uuid ELSE NULL END
        );

        INSERT INTO public.branch_current_counters (
          branch_id, counter_id, counter_number, counter_name, department_id,
          operator_username, current_ticket_id, current_ticket_number, status,
          last_seen_at, aggregate_sequence, updated_at
        ) VALUES (
          v_branch_id,
          v_aggregate_id,
          CASE WHEN trim(coalesce(v_payload ->> 'counter_number', '')) ~ '^[0-9]{1,6}$' THEN (v_payload ->> 'counter_number')::int ELSE 0 END,
          coalesce(v_payload ->> 'counter_name', 'Counter ' || coalesce(v_payload ->> 'counter_number', '0')),
          v_dept_id,
          v_payload ->> 'operator_username',
          CASE WHEN trim(coalesce(v_payload ->> 'current_ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'current_ticket_id')::uuid ELSE NULL END,
          v_payload ->> 'current_ticket_number',
          coalesce(v_payload ->> 'status', 'online'),
          v_occurred_at,
          v_aggregate_sequence,
          now()
        )
        ON CONFLICT (branch_id, counter_id) DO UPDATE
        SET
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
        WHERE branch_current_counters.aggregate_sequence <= excluded.aggregate_sequence;

      -- Ticket Aggregate projection (C-4: strict sequence ordering, safe UPSERTs, ticket.updated support)
      ELSIF v_aggregate_type = 'ticket' THEN
        v_summary_date := (v_occurred_at AT TIME ZONE 'Asia/Karachi')::date;

        v_has_ticket_number := nullif(trim(coalesce(v_payload ->> 'ticket_number', '')), '') IS NOT NULL;
        v_ticket_number := left(coalesce(nullif(trim(coalesce(v_payload ->> 'ticket_number', '')), ''), 'UNKNOWN'), 30);

        v_dept_id := CASE
          WHEN v_event_type = 'ticket.transferred' THEN coalesce(
            CASE WHEN trim(coalesce(v_payload ->> 'to_department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'to_department_id')::uuid ELSE NULL END,
            CASE WHEN trim(coalesce(v_payload ->> 'transferred_to', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'transferred_to')::uuid ELSE NULL END,
            CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END
          )
          ELSE CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END
        END;

        v_counter_id := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'counter_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'assigned_counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'assigned_counter_id')::uuid ELSE NULL END
        );

        v_ticket_priority := nullif(left(trim(coalesce(v_payload ->> 'priority', '')), 30), '');
        v_ticket_call_count := CASE
          WHEN trim(coalesce(v_payload ->> 'call_count', '')) ~ '^[0-9]{1,6}$' THEN (v_payload ->> 'call_count')::int
          ELSE NULL
        END;

        v_qr_hash := CASE
          WHEN nullif(trim(coalesce(v_payload ->> 'qr_token_hash', '')), '') IS NOT NULL
            AND char_length(trim(v_payload ->> 'qr_token_hash')) <= 64
            THEN trim(v_payload ->> 'qr_token_hash')
          ELSE NULL
        END;

        v_issued_at := private.safe_parse_timestamptz(v_payload ->> 'issued_at', v_occurred_at);
        v_called_at := private.safe_parse_timestamptz(coalesce(v_payload ->> 'called_at', v_payload ->> 'recalled_at'), v_occurred_at);
        v_served_at := private.safe_parse_timestamptz(v_payload ->> 'served_at', v_occurred_at);
        v_completed_at := private.safe_parse_timestamptz(v_payload ->> 'completed_at', v_occurred_at);

        IF v_event_type = 'ticket.created' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            'waiting',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            ticket_number = CASE
              WHEN branch_current_tickets.aggregate_sequence < excluded.aggregate_sequence AND v_has_ticket_number THEN excluded.ticket_number
              WHEN branch_current_tickets.ticket_number = 'UNKNOWN' AND v_has_ticket_number THEN excluded.ticket_number
              ELSE branch_current_tickets.ticket_number
            END,
            department_id = CASE
              WHEN branch_current_tickets.aggregate_sequence < excluded.aggregate_sequence AND v_dept_id IS NOT NULL THEN v_dept_id
              WHEN branch_current_tickets.department_id = v_sentinel_dept AND v_dept_id IS NOT NULL THEN v_dept_id
              ELSE branch_current_tickets.department_id
            END,
            priority = CASE
              WHEN branch_current_tickets.aggregate_sequence < excluded.aggregate_sequence AND v_ticket_priority IS NOT NULL THEN v_ticket_priority
              WHEN branch_current_tickets.priority = 'normal' AND v_ticket_priority IS NOT NULL THEN v_ticket_priority
              ELSE branch_current_tickets.priority
            END,
            issued_at = LEAST(branch_current_tickets.issued_at, excluded.issued_at),
            qr_token_hash = coalesce(branch_current_tickets.qr_token_hash, excluded.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = GREATEST(branch_current_tickets.aggregate_sequence, excluded.aggregate_sequence),
            updated_at = now();

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_issued, last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_issued = branch_daily_summaries.total_tickets_issued + 1,
              last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
              updated_at = now();

        ELSIF v_event_type IN ('ticket.called', 'ticket.recalled') THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'called',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 1),
            v_issued_at,
            v_called_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'called',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = CASE
              WHEN v_ticket_call_count IS NOT NULL THEN v_ticket_call_count
              ELSE branch_current_tickets.call_count + 1
            END,
            called_at = excluded.called_at,
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

          IF v_event_type = 'ticket.called' THEN
            INSERT INTO public.branch_daily_summaries (
              branch_id, summary_date, total_tickets_called, last_event_at, updated_at
            ) VALUES (
              v_branch_id, v_summary_date, 1, v_occurred_at, now()
            )
            ON CONFLICT (branch_id, summary_date) DO UPDATE
            SET total_tickets_called = branch_daily_summaries.total_tickets_called + 1,
                last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
                updated_at = now();
          END IF;

        ELSIF v_event_type = 'ticket.serving' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'serving',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 1),
            v_issued_at,
            private.safe_parse_timestamptz(v_payload ->> 'called_at', NULL),
            v_served_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'serving',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            called_at = coalesce(excluded.called_at, branch_current_tickets.called_at),
            served_at = excluded.served_at,
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.completed' THEN
          v_wait_sec := CASE
            WHEN trim(coalesce(v_payload ->> 'wait_duration_seconds', '')) ~ '^[0-9]+(\.[0-9]+)?$'
              THEN LEAST(86400, GREATEST(0, round((v_payload ->> 'wait_duration_seconds')::numeric)::int))
            ELSE 0
          END;
          v_serv_sec := CASE
            WHEN trim(coalesce(v_payload ->> 'service_duration_seconds', '')) ~ '^[0-9]+(\.[0-9]+)?$'
              THEN LEAST(86400, GREATEST(0, round((v_payload ->> 'service_duration_seconds')::numeric)::int))
            ELSE 0
          END;

          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, completed_at, aggregate_sequence,
            qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'completed',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 1),
            v_issued_at,
            private.safe_parse_timestamptz(v_payload ->> 'called_at', NULL),
            private.safe_parse_timestamptz(v_payload ->> 'served_at', NULL),
            v_completed_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'completed',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            called_at = coalesce(excluded.called_at, branch_current_tickets.called_at),
            served_at = coalesce(excluded.served_at, branch_current_tickets.served_at),
            completed_at = excluded.completed_at,
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_completed,
            total_wait_duration_seconds, total_service_duration_seconds,
            avg_wait_duration_seconds, avg_service_duration_seconds,
            last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1,
            v_wait_sec, v_serv_sec,
            v_wait_sec, v_serv_sec,
            v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_completed = branch_daily_summaries.total_tickets_completed + 1,
              total_wait_duration_seconds = branch_daily_summaries.total_wait_duration_seconds + v_wait_sec,
              total_service_duration_seconds = branch_daily_summaries.total_service_duration_seconds + v_serv_sec,
              avg_wait_duration_seconds = round((branch_daily_summaries.total_wait_duration_seconds + v_wait_sec)::numeric / greatest(1, branch_daily_summaries.total_tickets_completed + 1), 2),
              avg_service_duration_seconds = round((branch_daily_summaries.total_service_duration_seconds + v_serv_sec)::numeric / greatest(1, branch_daily_summaries.total_tickets_completed + 1), 2),
              last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
              updated_at = now();

        ELSIF v_event_type = 'ticket.skipped' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'skipped',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'skipped',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_skipped, last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_skipped = branch_daily_summaries.total_tickets_skipped + 1,
              last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
              updated_at = now();

        ELSIF v_event_type = 'ticket.held' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'held',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'held',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = v_counter_id,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.resumed' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            NULL,
            'waiting',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'waiting',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = NULL,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.transferred' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, completed_at, aggregate_sequence,
            qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            NULL,
            'waiting',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            NULL,
            NULL,
            NULL,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'waiting',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = NULL,
            called_at = NULL,
            served_at = NULL,
            completed_at = NULL,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.cancelled' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'cancelled',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'cancelled',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.cleared_pending' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            NULL,
            'cleared',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'cleared',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = NULL,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.updated' THEN
          v_raw_ticket_status := lower(trim(coalesce(v_payload ->> 'status', '')));
          v_ticket_status := CASE
            WHEN v_raw_ticket_status = 'hold' THEN 'held'
            WHEN v_raw_ticket_status = 'resumed' THEN 'waiting'
            WHEN v_raw_ticket_status IN (
              'waiting', 'called', 'serving', 'completed', 'skipped',
              'held', 'transferred', 'pending', 'cleared', 'cancelled'
            ) THEN v_raw_ticket_status
            ELSE NULL
          END;

          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, completed_at, aggregate_sequence,
            qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            coalesce(v_ticket_status, 'waiting'),
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            private.safe_parse_timestamptz(v_payload ->> 'called_at', NULL),
            private.safe_parse_timestamptz(v_payload ->> 'served_at', NULL),
            private.safe_parse_timestamptz(v_payload ->> 'completed_at', NULL),
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = coalesce(v_ticket_status, branch_current_tickets.status),
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = CASE
              WHEN (v_payload ? 'counter_id') OR (v_payload ? 'assigned_counter_id') THEN v_counter_id
              WHEN v_ticket_status IN ('waiting', 'held', 'cleared') THEN NULL
              ELSE branch_current_tickets.counter_id
            END,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            called_at = coalesce(excluded.called_at, branch_current_tickets.called_at),
            served_at = coalesce(excluded.served_at, branch_current_tickets.served_at),
            completed_at = coalesce(excluded.completed_at, branch_current_tickets.completed_at),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;
        END IF;

      -- Legacy Feedback Aggregate projection (v1 feedback.submitted)
      ELSIF v_aggregate_type = 'feedback' AND v_event_type = 'feedback.submitted' THEN
        v_fb_channel := lower(trim(coalesce(v_payload ->> 'channel', 'dispenser_kiosk')));
        IF v_fb_channel = 'dispenser' THEN
          v_fb_channel := 'dispenser_kiosk';
        ELSIF v_fb_channel NOT IN ('dispenser', 'dispenser_kiosk', 'tablet_kiosk', 'counter_tablet', 'mobile_qr', 'web_portal', 'public_web', 'branch_desk') THEN
          v_fb_channel := 'dispenser_kiosk';
        END IF;

        v_fb_comments := private.redact_public_pii(v_payload ->> 'comments', 1000);

        INSERT INTO public.branch_feedback (
          branch_id, installation_id, department_id, ticket_id, qr_token_hash,
          ticket_number_snapshot, rating, categories, comments, channel,
          idempotency_key, submitted_at, client_ip, created_at, aggregate_sequence
        ) VALUES (
          v_branch_id,
          p_installation_id,
          CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'ticket_id')::uuid ELSE NULL END,
          v_payload ->> 'qr_token_hash',
          v_payload ->> 'ticket_number_snapshot',
          CASE WHEN trim(coalesce(v_payload ->> 'rating', '')) ~ '^[1-5]$' THEN (v_payload ->> 'rating')::int ELSE 5 END,
          CASE
            WHEN jsonb_typeof(v_payload -> 'categories') = 'array'
              THEN ARRAY(SELECT left(lower(trim(x)), 64) FROM jsonb_array_elements_text(v_payload -> 'categories') AS x WHERE trim(x) <> '')
            ELSE '{}'::text[]
          END,
          v_fb_comments,
          v_fb_channel,
          coalesce(
            CASE WHEN trim(coalesce(v_payload ->> 'idempotency_key', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'idempotency_key')::uuid ELSE NULL END,
            v_event_id
          ),
          v_occurred_at,
          p_client_ip,
          now(),
          v_aggregate_sequence
        )
        ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

      -- Universal Feedback v2 submission projection (feedback.submission_created)
      ELSIF v_aggregate_type = 'feedback_submission' AND v_event_type = 'feedback.submission_created' THEN
        v_fb_dept_id := CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END;
        v_fb_ticket_id := CASE WHEN trim(coalesce(v_payload ->> 'ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'ticket_id')::uuid ELSE NULL END;
        v_fb_idempotency := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'idempotency_key', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'idempotency_key')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'submission_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'submission_id')::uuid ELSE NULL END,
          v_aggregate_id,
          v_event_id
        );

        v_fb_rating := NULL;
        IF trim(coalesce(v_payload ->> 'rating_equivalent', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN
          v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'rating_equivalent')::numeric)::int));
        ELSIF trim(coalesce(v_payload ->> 'overall_score', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN
          IF (v_payload ->> 'overall_score')::numeric <= 5 THEN
            v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'overall_score')::numeric)::int));
          ELSE
            v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'overall_score')::numeric / 20.0)::int));
          END IF;
        ELSIF jsonb_typeof(v_payload -> 'answers') = 'array' THEN
          SELECT LEAST(5, GREATEST(1, round(avg(
            CASE
              WHEN trim(coalesce(a ->> 'numeric_value', '')) ~ '^[0-9]+(\.[0-9]+)?$' AND (a ->> 'numeric_value')::numeric BETWEEN 1 AND 5
                THEN (a ->> 'numeric_value')::numeric
              WHEN trim(coalesce(a ->> 'normalized_score', '')) ~ '^[0-9]+(\.[0-9]+)?$' AND (a ->> 'normalized_score')::numeric <= 5
                THEN (a ->> 'normalized_score')::numeric
              WHEN trim(coalesce(a ->> 'normalized_score', '')) ~ '^[0-9]+(\.[0-9]+)?$'
                THEN (a ->> 'normalized_score')::numeric / 20.0
              ELSE NULL
            END
          ))::int))
          INTO v_fb_rating
          FROM jsonb_array_elements(v_payload -> 'answers') AS a;
        END IF;

        SELECT coalesce(array_agg(DISTINCT cat) FILTER (WHERE cat IS NOT NULL AND cat <> ''), ARRAY['overall_experience']::text[])
        INTO v_fb_categories
        FROM (
          SELECT left(lower(trim(r)), 64) AS cat
          FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(v_payload -> 'complaint_reasons') = 'array' THEN v_payload -> 'complaint_reasons' ELSE '[]'::jsonb END) AS r
          UNION ALL
          SELECT left(lower(trim(a ->> 'question_key')), 64) AS cat
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE '[]'::jsonb END) AS a
          WHERE coalesce(trim(a ->> 'question_key'), '') <> ''
        ) cats;

        IF v_fb_categories IS NULL OR array_length(v_fb_categories, 1) IS NULL THEN
          v_fb_categories := ARRAY['overall_experience']::text[];
        END IF;

        SELECT nullif(trim(string_agg(trim(a ->> 'text_value'), '; ')), '')
        INTO v_fb_comments
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE '[]'::jsonb END) AS a
        WHERE coalesce(trim(a ->> 'text_value'), '') <> '';

        IF v_fb_comments IS NULL AND jsonb_typeof(v_payload -> 'complaint_reasons') = 'array' AND jsonb_array_length(v_payload -> 'complaint_reasons') > 0 THEN
          SELECT nullif(trim(string_agg(trim(r), ', ')), '')
          INTO v_fb_comments
          FROM jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r;
        END IF;

        v_fb_comments := private.redact_public_pii(v_fb_comments, 1000);

        v_fb_channel := lower(trim(coalesce(v_payload ->> 'channel', 'dispenser_kiosk')));
        IF v_fb_channel = 'dispenser' THEN
          v_fb_channel := 'dispenser_kiosk';
        ELSIF v_fb_channel NOT IN ('dispenser', 'dispenser_kiosk', 'tablet_kiosk', 'counter_tablet', 'mobile_qr', 'web_portal', 'public_web', 'branch_desk') THEN
          v_fb_channel := 'dispenser_kiosk';
        END IF;

        v_fb_submitted_at := private.safe_parse_timestamptz(v_payload ->> 'submitted_at', v_occurred_at);
        v_fb_is_complaint := CASE
          WHEN lower(trim(coalesce(v_payload ->> 'is_complaint', ''))) IN ('true', 'false')
            THEN (v_payload ->> 'is_complaint')::boolean
          ELSE false
        END;
        v_fb_complaint_status := CASE
          WHEN v_fb_is_complaint THEN left(lower(trim(coalesce(nullif(v_payload ->> 'complaint_status', ''), 'open'))), 40)
          ELSE NULL
        END;

        INSERT INTO public.branch_feedback (
          branch_id, installation_id, department_id, ticket_id, qr_token_hash,
          ticket_number_snapshot, rating, categories, comments, channel,
          idempotency_key, submitted_at, client_ip, created_at,
          questionnaire_id, language, answers, overall_score, is_complaint, complaint_reasons,
          complaint_status, aggregate_sequence
        ) VALUES (
          v_branch_id,
          p_installation_id,
          v_fb_dept_id,
          v_fb_ticket_id,
          NULL,
          v_payload ->> 'ticket_number_snapshot',
          v_fb_rating,
          v_fb_categories,
          v_fb_comments,
          v_fb_channel,
          v_fb_idempotency,
          v_fb_submitted_at,
          p_client_ip,
          now(),
          CASE WHEN trim(coalesce(v_payload ->> 'questionnaire_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'questionnaire_id')::uuid ELSE NULL END,
          left(coalesce(nullif(trim(v_payload ->> 'language'), ''), 'en'), 16),
          CASE WHEN jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'overall_score', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN LEAST(100, GREATEST(0, (v_payload ->> 'overall_score')::numeric))::numeric(5,2) ELSE NULL END,
          v_fb_is_complaint,
          CASE
            WHEN jsonb_typeof(v_payload -> 'complaint_reasons') = 'array'
              THEN ARRAY(SELECT left(trim(r), 64) FROM jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r WHERE trim(r) <> '')
            ELSE '{}'::text[]
          END,
          v_fb_complaint_status,
          v_aggregate_sequence
        )
        ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

      -- Universal Feedback v2 complaint lifecycle updates
      ELSIF v_aggregate_type = 'feedback_complaint'
        OR (v_aggregate_type IN ('feedback_submission', 'feedback') AND v_event_type LIKE 'feedback.complaint%')
      THEN
        v_fb_target_id := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'submission_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'submission_id')::uuid ELSE NULL END,
          v_aggregate_id
        );
        v_fb_complaint_status := left(
          lower(trim(coalesce(
            nullif(v_payload ->> 'complaint_status', ''),
            nullif(v_payload ->> 'status', ''),
            'open'
          ))),
          40
        );

        UPDATE public.branch_feedback
        SET is_complaint = true,
            complaint_status = v_fb_complaint_status,
            aggregate_sequence = v_aggregate_sequence
        WHERE branch_id = v_branch_id
          AND (idempotency_key = v_fb_target_id OR id = v_fb_target_id)
          AND aggregate_sequence <= v_aggregate_sequence;

      -- Universal Feedback v2 Questionnaire projection (H-6: safe casts + subtransaction isolation)
      ELSIF v_aggregate_type = 'feedback_questionnaire' AND v_event_type = 'feedback.questionnaire_published' THEN
        BEGIN
          v_q_obj := CASE WHEN jsonb_typeof(v_payload -> 'questionnaire') = 'object' THEN v_payload -> 'questionnaire' ELSE '{}'::jsonb END;
          v_v_obj := CASE WHEN jsonb_typeof(v_payload -> 'version') = 'object' THEN v_payload -> 'version' ELSE '{}'::jsonb END;

          v_q_questions := CASE
            WHEN jsonb_typeof(v_payload -> 'questions') = 'array' AND jsonb_array_length(v_payload -> 'questions') > 0
              THEN v_payload -> 'questions'
            WHEN jsonb_typeof(v_v_obj -> 'schema_snapshot' -> 'questions') = 'array'
              THEN v_v_obj -> 'schema_snapshot' -> 'questions'
            ELSE '[]'::jsonb
          END;

          v_q_ver := CASE
            WHEN trim(coalesce(v_v_obj ->> 'version_number', '')) ~ '^[0-9]{1,9}$'
              THEN greatest(1, trim(v_v_obj ->> 'version_number')::integer)
            WHEN v_aggregate_sequence BETWEEN 1 AND 2147483647
              THEN v_aggregate_sequence::integer
            ELSE 1
          END;

          v_q_supported_langs := CASE
            WHEN jsonb_typeof(v_q_obj -> 'supported_languages') = 'array' AND jsonb_array_length(v_q_obj -> 'supported_languages') > 0
              THEN ARRAY(SELECT left(trim(x), 16) FROM jsonb_array_elements_text(v_q_obj -> 'supported_languages') AS x WHERE trim(x) <> '')
            ELSE ARRAY['en', 'ur']::text[]
          END;
          IF array_length(v_q_supported_langs, 1) IS NULL THEN
            v_q_supported_langs := ARRAY['en', 'ur']::text[];
          END IF;

          v_q_channels := CASE
            WHEN jsonb_typeof(v_q_obj -> 'channels') = 'array' AND jsonb_array_length(v_q_obj -> 'channels') > 0
              THEN ARRAY(SELECT left(trim(x), 32) FROM jsonb_array_elements_text(v_q_obj -> 'channels') AS x WHERE trim(x) <> '')
            ELSE ARRAY['qr', 'dispenser']::text[]
          END;
          IF array_length(v_q_channels, 1) IS NULL THEN
            v_q_channels := ARRAY['qr', 'dispenser']::text[];
          END IF;

          INSERT INTO public.branch_feedback_questionnaires (
            branch_id, questionnaire_id, code, version_number, status,
            is_default, is_active, default_language, supported_languages,
            title, description, welcome_text, thank_you_text, submission_rules,
            questions, channels, published_at, aggregate_sequence, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            left(coalesce(nullif(trim(v_q_obj ->> 'code'), ''), 'questionnaire-' || left(v_aggregate_id::text, 8)), 120),
            v_q_ver,
            CASE WHEN lower(trim(coalesce(v_v_obj ->> 'status', 'published'))) = 'archived' THEN 'archived' ELSE 'published' END,
            CASE WHEN lower(trim(coalesce(v_q_obj ->> 'is_default', ''))) IN ('true', 'false') THEN (v_q_obj ->> 'is_default')::boolean ELSE false END,
            CASE WHEN lower(trim(coalesce(v_q_obj ->> 'is_active', ''))) IN ('true', 'false') THEN (v_q_obj ->> 'is_active')::boolean ELSE true END,
            left(coalesce(nullif(trim(v_q_obj ->> 'default_language'), ''), 'en'), 16),
            v_q_supported_langs,
            CASE
              WHEN jsonb_typeof(v_v_obj -> 'title') = 'object' AND v_v_obj -> 'title' <> '{}'::jsonb THEN v_v_obj -> 'title'
              WHEN jsonb_typeof(v_q_obj -> 'title') = 'object' THEN v_q_obj -> 'title'
              ELSE '{}'::jsonb
            END,
            CASE WHEN jsonb_typeof(v_q_obj -> 'description') = 'object' THEN v_q_obj -> 'description' ELSE '{}'::jsonb END,
            CASE WHEN jsonb_typeof(v_v_obj -> 'welcome_text') = 'object' THEN v_v_obj -> 'welcome_text' ELSE '{}'::jsonb END,
            CASE WHEN jsonb_typeof(v_v_obj -> 'thank_you_text') = 'object' THEN v_v_obj -> 'thank_you_text' ELSE '{}'::jsonb END,
            CASE WHEN jsonb_typeof(v_v_obj -> 'submission_rules') = 'object' THEN v_v_obj -> 'submission_rules' ELSE '{}'::jsonb END,
            v_q_questions,
            v_q_channels,
            private.safe_parse_timestamptz(v_v_obj ->> 'published_at', v_occurred_at),
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, questionnaire_id) DO UPDATE
          SET code = excluded.code,
              version_number = excluded.version_number,
              status = excluded.status,
              is_default = excluded.is_default,
              is_active = excluded.is_active,
              default_language = excluded.default_language,
              supported_languages = excluded.supported_languages,
              title = excluded.title,
              description = excluded.description,
              welcome_text = excluded.welcome_text,
              thank_you_text = excluded.thank_you_text,
              submission_rules = excluded.submission_rules,
              questions = excluded.questions,
              channels = excluded.channels,
              published_at = excluded.published_at,
              aggregate_sequence = excluded.aggregate_sequence,
              updated_at = now()
          WHERE public.branch_feedback_questionnaires.aggregate_sequence <= excluded.aggregate_sequence;
        EXCEPTION WHEN others THEN
          -- Isolate malformed optional questionnaire payloads so they never roll back the batch
          NULL;
        END;
      END IF;

    ELSE
      v_duplicate_count := v_duplicate_count + 1;
    END IF;
  END LOOP;

  -- Update installation telemetry & advance protocol version ratchet ONLY after
  -- a successful v2 heartbeat or v2 batch with at least one accepted/duplicate event.
  UPDATE public.branch_installations
  SET last_heartbeat_at = now(),
      last_ingested_at = CASE
        WHEN v_accepted_count > 0 OR v_duplicate_count > 0 THEN now()
        ELSE last_ingested_at
      END,
      last_ip_address = coalesce(p_client_ip, last_ip_address),
      sync_protocol_version = CASE
        WHEN v_protocol_version > sync_protocol_version
          AND (v_batch_size = 0 OR v_accepted_count > 0 OR v_duplicate_count > 0)
          THEN v_protocol_version
        ELSE sync_protocol_version
      END,
      sync_protocol_upgraded_at = CASE
        WHEN v_protocol_version > sync_protocol_version
          AND (v_batch_size = 0 OR v_accepted_count > 0 OR v_duplicate_count > 0)
          THEN coalesce(sync_protocol_upgraded_at, now())
        ELSE sync_protocol_upgraded_at
      END,
      updated_at = now()
  WHERE id = p_installation_id
  RETURNING sync_protocol_version INTO v_effective_protocol_version;

  RETURN jsonb_build_object(
    'success', (v_stale_count = 0 OR v_accepted_count > 0 OR v_duplicate_count > 0),
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'protocol_version', v_protocol_version,
    'min_protocol_version', v_effective_protocol_version,
    'accepted_count', v_accepted_count,
    'duplicate_count', v_duplicate_count,
    'stale_count', v_stale_count,
    'accepted_ids', v_accepted_ids,
    'stale_events', v_stale_events,
    'watermarks_refresh_required', (v_stale_count > 0),
    'server_time', now()
  );
END;
$$;

ALTER FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) TO service_role;

-- ============================================================================
-- 6. Transactional Catalog Assertions (BIGINT Columns, ACLs, Single Overload)
-- ============================================================================

DO $$
DECLARE
  v_tbl TEXT;
  v_col_type TEXT;
  v_overload_count INTEGER;
  v_volatile CHAR;
BEGIN
  -- Verify every aggregate_sequence column across cloud tables uses BIGINT (int8)
  FOREACH v_tbl IN ARRAY ARRAY[
    'ingested_events',
    'branch_current_counters',
    'branch_current_tickets',
    'branch_departments',
    'branch_feedback_questionnaires',
    'branch_feedback'
  ] LOOP
    SELECT format_type(a.atttypid, a.atttypmod)
    INTO v_col_type
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_tbl
      AND a.attname = 'aggregate_sequence'
      AND NOT a.attisdropped;

    IF v_col_type IS DISTINCT FROM 'bigint' THEN
      RAISE EXCEPTION 'BIGINT invariant violated: public.%.aggregate_sequence has type % (expected bigint)',
        v_tbl, coalesce(v_col_type, 'MISSING');
    END IF;
  END LOOP;

  -- Verify single unambiguous overload of public.ingest_branch_event_batch
  SELECT count(*)::integer
  INTO v_overload_count
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'ingest_branch_event_batch';

  IF v_overload_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 public.ingest_branch_event_batch overload, found %', v_overload_count;
  END IF;

  -- Verify get_branch_sync_watermarks is STABLE (read-only)
  SELECT p.provolatile
  INTO v_volatile
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.get_branch_sync_watermarks(uuid)'::regprocedure;

  IF v_volatile IS DISTINCT FROM 's' THEN
    RAISE EXCEPTION 'Expected public.get_branch_sync_watermarks to be STABLE (read-only), got %', v_volatile;
  END IF;
END;
$$;

COMMIT;
