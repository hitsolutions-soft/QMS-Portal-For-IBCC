-- ============================================================================
-- Migration: 20261215000600_feedback_submission_identity_and_complaint_lifecycle.sql
-- Description: Wave 2.3 — Feedback Submission Identity & Complaint Lifecycle.
--
-- Root Cause Fixed:
--   QMS Universal creates `feedback_submissions` with distinct `id`
--   (`submission_id`) and `idempotency_key` UUIDs, while Portal generated a
--   third UUID for `branch_feedback.id` and never stored `submission_id`.
--   Subsequent `feedback.complaint_status_updated` events referenced
--   `submission_id` and matched `(idempotency_key = target OR id = target)`,
--   silently updating 0 rows while returning successful ingestion.
--
-- Changes:
--   1. Pre-flight ownership & BYPASSRLS assertion on owner role `postgres`.
--   2. Adds explicit branch-scoped Universal identity and complaint resolution
--      columns to `public.branch_feedback`:
--        - `submission_id UUID` + unique partial index `(branch_id, submission_id)`
--        - `resolution_notes TEXT` (length-capped <= 1000)
--        - `resolved_at TIMESTAMPTZ`
--        - `updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())`
--   3. Safely backfills `submission_id` (and reconciles any unapplied
--      complaint updates) on existing `public.branch_feedback` records from
--      immutable `public.ingested_events`.
--   4. Extends `private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB)`
--      so complaint update `resolution_notes` are PII/credential-redacted
--      prior to persistence in both `ingested_events` and `branch_feedback`.
--   5. Updates `private.get_aggregate_watermark(UUID, TEXT, UUID)` and
--      `public.get_branch_sync_watermarks(UUID)` to resolve canonical
--      branch-scoped `submission_id` with full legacy fallback.
--   6. Updates `public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER)`:
--        - `feedback.submission_created` stores both `submission_id` and
--          `idempotency_key` with idempotent replay safety.
--        - `feedback.complaint_status_updated` resolves the target record
--          using exact branch-scoped identity (supporting both new events with
--          `submission_id + idempotency_key` and legacy events with only
--          `submission_id`), rejects unmatched (0-row), cross-branch, or
--          ambiguous/conflicting identities BEFORE inserting into
--          `ingested_events`, never returns successful ingestion on a zero-row
--          match, and updates `complaint_status`, `resolution_notes`, and
--          `resolved_at` while preserving sanitized `comments` and `answers`.
--        - Preserves 100% of C-1, C-2, C-4, H-4, H-5, H-6, Wave 2.1, and
--          Wave 2.2 protections.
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
-- 1. ADDITIVE BRANCH-SCOPED IDENTITY & COMPLAINT RESOLUTION COLUMNS
-- ============================================================================

ALTER TABLE public.branch_feedback
  ADD COLUMN IF NOT EXISTS submission_id UUID,
  ADD COLUMN IF NOT EXISTS resolution_notes TEXT,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now());

ALTER TABLE public.branch_feedback
  DROP CONSTRAINT IF EXISTS branch_feedback_resolution_notes_length_check;

ALTER TABLE public.branch_feedback
  ADD CONSTRAINT branch_feedback_resolution_notes_length_check
  CHECK (resolution_notes IS NULL OR char_length(resolution_notes) <= 1000);

CREATE UNIQUE INDEX IF NOT EXISTS uq_branch_feedback_branch_submission_id
  ON public.branch_feedback (branch_id, submission_id)
  WHERE submission_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_branch_feedback_branch_submission_complaint
  ON public.branch_feedback (branch_id, submission_id)
  WHERE submission_id IS NOT NULL AND (is_complaint = true OR complaint_status IS NOT NULL);

-- ============================================================================
-- 2. SAFE, IDEMPOTENT BACKFILL FOR EXISTING branch_feedback RECORDS
-- ============================================================================

-- 2a. Backfill Universal submission_id from immutable ingested_events
WITH parsed AS (
  SELECT
    ie.branch_id,
    ie.ingested_at,
    coalesce(
      CASE
        WHEN trim(coalesce(ie.payload ->> 'idempotency_key', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN trim(ie.payload ->> 'idempotency_key')::uuid
        ELSE NULL
      END,
      CASE
        WHEN trim(coalesce(ie.payload ->> 'submission_id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN trim(ie.payload ->> 'submission_id')::uuid
        ELSE NULL
      END,
      ie.aggregate_id,
      ie.event_id
    ) AS idempotency_key,
    coalesce(
      CASE
        WHEN trim(coalesce(ie.payload ->> 'submission_id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN trim(ie.payload ->> 'submission_id')::uuid
        ELSE NULL
      END,
      ie.aggregate_id
    ) AS submission_id
  FROM public.ingested_events ie
  WHERE ie.aggregate_type = 'feedback_submission'
    AND ie.event_type = 'feedback.submission_created'
),
by_idemp AS (
  SELECT DISTINCT ON (branch_id, idempotency_key)
    branch_id,
    idempotency_key,
    submission_id,
    ingested_at
  FROM parsed
  WHERE submission_id IS NOT NULL
  ORDER BY branch_id, idempotency_key, ingested_at ASC
),
dedup_sub AS (
  SELECT DISTINCT ON (branch_id, submission_id)
    branch_id,
    idempotency_key,
    submission_id
  FROM by_idemp
  ORDER BY branch_id, submission_id, ingested_at ASC
)
UPDATE public.branch_feedback bf
SET submission_id = d.submission_id,
    updated_at = timezone('utc'::text, now())
FROM dedup_sub d
WHERE bf.branch_id = d.branch_id
  AND bf.idempotency_key = d.idempotency_key
  AND bf.submission_id IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.branch_feedback existing
    WHERE existing.branch_id = bf.branch_id
      AND existing.submission_id = d.submission_id
  );

-- 2b. Reconcile any pre-migration ingested complaint status updates that previously matched 0 rows
WITH complaint_events AS (
  SELECT
    ie.branch_id,
    coalesce(
      CASE
        WHEN trim(coalesce(ie.payload ->> 'submission_id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN trim(ie.payload ->> 'submission_id')::uuid
        ELSE NULL
      END,
      ie.aggregate_id
    ) AS target_sub_id,
    CASE
      WHEN trim(coalesce(ie.payload ->> 'idempotency_key', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        THEN trim(ie.payload ->> 'idempotency_key')::uuid
      ELSE NULL
    END AS target_idemp_key,
    left(
      lower(trim(coalesce(
        nullif(ie.payload ->> 'complaint_status', ''),
        nullif(ie.payload ->> 'status', ''),
        'open'
      ))),
      40
    ) AS complaint_status,
    private.redact_public_pii(ie.payload ->> 'resolution_notes', 1000) AS resolution_notes,
    private.safe_parse_timestamptz(ie.payload ->> 'resolved_at', NULL) AS resolved_at,
    ie.occurred_at,
    ie.aggregate_sequence,
    ie.ingested_at
  FROM public.ingested_events ie
  WHERE ie.aggregate_type = 'feedback_complaint'
     OR (ie.aggregate_type IN ('feedback_submission', 'feedback') AND ie.event_type LIKE 'feedback.complaint%')
),
latest_per_sub AS (
  SELECT DISTINCT ON (branch_id, target_sub_id)
    branch_id,
    target_sub_id,
    target_idemp_key,
    complaint_status,
    resolution_notes,
    resolved_at,
    occurred_at,
    aggregate_sequence
  FROM complaint_events
  WHERE target_sub_id IS NOT NULL
  ORDER BY branch_id, target_sub_id, aggregate_sequence DESC, ingested_at DESC
)
UPDATE public.branch_feedback bf
SET is_complaint = true,
    complaint_status = l.complaint_status,
    resolution_notes = coalesce(l.resolution_notes, bf.resolution_notes),
    resolved_at = CASE
      WHEN l.resolved_at IS NOT NULL THEN l.resolved_at
      WHEN l.complaint_status = 'resolved' THEN coalesce(bf.resolved_at, l.occurred_at)
      ELSE bf.resolved_at
    END,
    aggregate_sequence = GREATEST(bf.aggregate_sequence, l.aggregate_sequence),
    updated_at = timezone('utc'::text, now())
FROM latest_per_sub l
WHERE bf.branch_id = l.branch_id
  AND bf.submission_id = l.target_sub_id
  AND (l.target_idemp_key IS NULL OR bf.idempotency_key = l.target_idemp_key)
  AND (
    bf.aggregate_sequence < l.aggregate_sequence
    OR (bf.aggregate_sequence = l.aggregate_sequence AND bf.complaint_status IS DISTINCT FROM l.complaint_status)
  );

-- ============================================================================
-- 3. EXTEND FEEDBACK PAYLOAD SANITIZER FOR COMPLAINT resolution_notes (WAVE 2.1)
-- ============================================================================

CREATE OR REPLACE FUNCTION private.sanitize_ingested_feedback_payload(
  p_aggregate_type TEXT,
  p_event_type TEXT,
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_agg TEXT := pg_catalog.lower(pg_catalog.btrim(coalesce(p_aggregate_type, '')));
  v_evt TEXT := pg_catalog.lower(pg_catalog.btrim(coalesce(p_event_type, '')));
  v_redacted TEXT;
  v_answers JSONB;
BEGIN
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RETURN p_payload;
  END IF;

  -- Legacy v1 feedback.submitted: redact payload.comments before persistence
  IF v_agg = 'feedback' AND v_evt = 'feedback.submitted' THEN
    IF (p_payload ? 'comments') AND pg_catalog.jsonb_typeof(p_payload -> 'comments') = 'string' THEN
      v_redacted := private.redact_public_pii(p_payload ->> 'comments', 1000);
      RETURN pg_catalog.jsonb_set(
        p_payload,
        ARRAY['comments'],
        CASE WHEN v_redacted IS NULL THEN 'null'::jsonb ELSE pg_catalog.to_jsonb(v_redacted) END,
        false
      );
    END IF;
    RETURN p_payload;
  END IF;

  -- Universal Feedback v2 feedback.submission_created: redact payload.answers[].text_value before persistence
  IF v_agg = 'feedback_submission' AND v_evt = 'feedback.submission_created' THEN
    IF (p_payload ? 'answers') AND pg_catalog.jsonb_typeof(p_payload -> 'answers') = 'array' THEN
      SELECT coalesce(
        pg_catalog.jsonb_agg(
          CASE
            WHEN pg_catalog.jsonb_typeof(item.elem) = 'object'
              AND (item.elem ? 'text_value')
              AND pg_catalog.jsonb_typeof(item.elem -> 'text_value') = 'string'
            THEN pg_catalog.jsonb_set(
              item.elem,
              ARRAY['text_value'],
              CASE
                WHEN private.redact_public_pii(item.elem ->> 'text_value', 1000) IS NULL
                  THEN 'null'::jsonb
                ELSE pg_catalog.to_jsonb(private.redact_public_pii(item.elem ->> 'text_value', 1000))
              END,
              false
            )
            ELSE item.elem
          END
          ORDER BY item.ord
        ),
        '[]'::jsonb
      )
      INTO v_answers
      FROM pg_catalog.jsonb_array_elements(p_payload -> 'answers') WITH ORDINALITY AS item(elem, ord);

      RETURN pg_catalog.jsonb_set(p_payload, ARRAY['answers'], v_answers, false);
    END IF;
    RETURN p_payload;
  END IF;

  -- Universal Feedback v2 complaint updates: redact payload.resolution_notes before persistence
  IF v_agg = 'feedback_complaint'
     OR (v_agg IN ('feedback_submission', 'feedback') AND v_evt LIKE 'feedback.complaint%')
  THEN
    IF (p_payload ? 'resolution_notes') AND pg_catalog.jsonb_typeof(p_payload -> 'resolution_notes') = 'string' THEN
      v_redacted := private.redact_public_pii(p_payload ->> 'resolution_notes', 1000);
      RETURN pg_catalog.jsonb_set(
        p_payload,
        ARRAY['resolution_notes'],
        CASE WHEN v_redacted IS NULL THEN 'null'::jsonb ELSE pg_catalog.to_jsonb(v_redacted) END,
        false
      );
    END IF;
    RETURN p_payload;
  END IF;

  RETURN p_payload;
END;
$$;

ALTER FUNCTION private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB) TO service_role;

-- ============================================================================
-- 4. WATERMARK ALIGNMENT FOR CANONICAL branch_feedback.submission_id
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
      AND (
        submission_id = p_aggregate_id
        OR idempotency_key = p_aggregate_id
        OR id = p_aggregate_id
      )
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

  -- 5. Feedback Complaints (canonical Universal submission_id with legacy fallback)
  WITH agg AS (
    SELECT aggregate_id, MAX(aggregate_sequence)::bigint AS max_seq
    FROM (
      SELECT coalesce(submission_id, idempotency_key, id) AS aggregate_id, aggregate_sequence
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
-- 5. public.ingest_branch_event_batch WITH WAVE 2.3 FEEDBACK IDENTITY & LIFECYCLE
-- ============================================================================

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
  v_revoked_at TIMESTAMPTZ;
  v_min_protocol_version INTEGER;
  v_effective_protocol_version INTEGER;
  v_protocol_version INTEGER := coalesce(p_protocol_version, 1);
  v_batch_size INTEGER := 0;
  v_raw_event JSONB;
  v_raw_branch_id TEXT;
  v_raw_inst_id TEXT;
  v_raw_event_id TEXT;
  v_raw_agg_id TEXT;
  v_raw_agg_type TEXT;
  v_raw_event_type TEXT;
  v_raw_seq_text TEXT;
  v_raw_occurred_at TEXT;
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
  v_is_complaint_update BOOLEAN;
  v_stale_aggregates TEXT[] := '{}';
  v_failed_aggregates TEXT[] := '{}';
  v_accepted_ids UUID[] := '{}';
  v_accepted_count INTEGER := 0;
  v_duplicate_count INTEGER := 0;
  v_stale_count INTEGER := 0;
  v_rejected_count INTEGER := 0;
  v_stale_events JSONB := '[]'::jsonb;
  v_rejected_events JSONB := '[]'::jsonb;
  v_inserted BOOLEAN;
  v_summary_date DATE;
  v_wait_sec INTEGER;
  v_serv_sec INTEGER;
  v_dept_id UUID;
  v_counter_id UUID;
  v_counter_num INTEGER;
  v_counter_name TEXT;
  v_counter_status TEXT;
  v_counter_ticket_id UUID;
  v_counter_ticket_num TEXT;
  v_counter_operator TEXT;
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
  v_fb_submission_id UUID;
  v_fb_idempotency UUID;
  v_fb_rating INTEGER;
  v_fb_categories TEXT[];
  v_fb_comments TEXT;
  v_fb_channel TEXT;
  v_fb_submitted_at TIMESTAMPTZ;
  v_fb_is_complaint BOOLEAN;
  v_fb_complaint_status TEXT;
  v_fb_resolution_notes TEXT;
  v_fb_resolved_at TIMESTAMPTZ;
  v_fb_sub_row RECORD;
  v_fb_idemp_row RECORD;
  v_fb_match_by_sub UUID;
  v_fb_match_by_idemp UUID;
  v_fb_matched_pk UUID;
  v_fb_legacy_count INTEGER;
  v_fb_legacy_pk UUID;
  v_fb_match_error_code TEXT;
  v_fb_match_error_reason TEXT;
  v_fb_match_permanent BOOLEAN;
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

  -- Strict payload validation: NEVER coerce NULL or non-array payloads into an empty heartbeat
  IF p_events IS NULL OR pg_catalog.jsonb_typeof(p_events) <> 'array' THEN
    RAISE EXCEPTION 'p_events must be a JSON array.' USING errcode = '22023';
  END IF;

  v_batch_size := pg_catalog.jsonb_array_length(p_events);

  IF v_batch_size > 100 THEN
    RAISE EXCEPTION 'Batch exceeds maximum limit of 100 events.' USING errcode = '22023';
  END IF;

  -- Lock installation row to serialize protocol ratchet & verify H-4 lifecycle status atomically
  SELECT branch_id, status, revoked_at, sync_protocol_version
  INTO v_branch_id, v_status, v_revoked_at, v_min_protocol_version
  FROM public.branch_installations
  WHERE id = p_installation_id
  FOR UPDATE;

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

  -- Protocol version ratchet: once upgraded to v2, reject downgraded v1 without
  -- revoking credentials or modifying installation status.
  IF v_protocol_version < v_min_protocol_version THEN
    RAISE EXCEPTION 'SYNC_PROTOCOL_DOWNGRADE_REJECTED: Sync protocol v% is rejected after installation upgraded to v%.',
      v_protocol_version, v_min_protocol_version
      USING errcode = '40303';
  END IF;

  -- ==========================================================================
  -- Atomic pre-validation pass over ALL events before any journal/projection write:
  --   1. Structural object & envelope validation (22023)
  --   2. C-1 cross-branch spoofing prevention (40302)
  --   3. H-5 installation identity verification (40304)
  --   4. H-5 recursive SQL-layer PII & secret rejection across payload, metadata, actor (42201)
  -- ==========================================================================
  FOR v_raw_event IN SELECT * FROM pg_catalog.jsonb_array_elements(p_events) LOOP
    IF v_raw_event IS NULL OR pg_catalog.jsonb_typeof(v_raw_event) <> 'object' THEN
      RAISE EXCEPTION 'Each event entry must be a JSON object.' USING errcode = '22023';
    END IF;

    -- C-1: Cross-branch spoofing check
    IF (v_raw_event ? 'branch_id') AND (v_raw_event -> 'branch_id') <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'branch_id') <> 'string' THEN
        RAISE EXCEPTION 'Cross-branch spoofing rejected.' USING errcode = '40302';
      END IF;
      v_raw_branch_id := trim(coalesce(v_raw_event ->> 'branch_id', ''));
      IF v_raw_branch_id = '' OR v_raw_branch_id !~ v_uuid_regex OR v_raw_branch_id::uuid <> v_branch_id THEN
        RAISE EXCEPTION 'Cross-branch spoofing rejected.' USING errcode = '40302';
      END IF;
    END IF;

    -- H-5: Installation identity verification (every non-null submitted installation_id MUST match)
    IF (v_raw_event ? 'installation_id') AND (v_raw_event -> 'installation_id') <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'installation_id') <> 'string' THEN
        RAISE EXCEPTION 'Installation identity mismatch rejected.' USING errcode = '40304';
      END IF;
      v_raw_inst_id := v_raw_event ->> 'installation_id';
      IF v_raw_inst_id IS NULL OR v_raw_inst_id !~ v_uuid_regex OR v_raw_inst_id::uuid <> p_installation_id THEN
        RAISE EXCEPTION 'Installation identity mismatch rejected.' USING errcode = '40304';
      END IF;
    END IF;

    -- Required envelope field validation (avoid raw PostgreSQL cast/check errors)
    v_raw_event_id := trim(coalesce(v_raw_event ->> 'event_id', ''));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'event_id') <> 'string' OR v_raw_event_id !~ v_uuid_regex THEN
      RAISE EXCEPTION 'Invalid or missing event_id.' USING errcode = '22023';
    END IF;

    v_raw_agg_id := trim(coalesce(v_raw_event ->> 'aggregate_id', ''));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'aggregate_id') <> 'string' OR v_raw_agg_id !~ v_uuid_regex THEN
      RAISE EXCEPTION 'Invalid or missing aggregate_id.' USING errcode = '22023';
    END IF;

    v_raw_agg_type := lower(trim(coalesce(v_raw_event ->> 'aggregate_type', '')));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'aggregate_type') <> 'string'
       OR v_raw_agg_type NOT IN (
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
       ) THEN
      RAISE EXCEPTION 'Unsupported or missing aggregate_type.' USING errcode = '22023';
    END IF;

    v_raw_event_type := lower(trim(coalesce(v_raw_event ->> 'event_type', '')));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'event_type') <> 'string'
       OR char_length(v_raw_event_type) < 3
       OR char_length(v_raw_event_type) > 80 THEN
      RAISE EXCEPTION 'Invalid or missing event_type.' USING errcode = '22023';
    END IF;

    IF (v_raw_event ? 'schema_version') AND (v_raw_event -> 'schema_version') <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'schema_version') <> 'string'
         OR char_length(trim(coalesce(v_raw_event ->> 'schema_version', ''))) NOT BETWEEN 1 AND 20 THEN
        RAISE EXCEPTION 'Invalid schema_version.' USING errcode = '22023';
      END IF;
    END IF;

    IF (v_raw_event ? 'aggregate_sequence') AND (v_raw_event -> 'aggregate_sequence') <> 'null'::jsonb THEN
      v_raw_seq_text := trim(coalesce(v_raw_event ->> 'aggregate_sequence', ''));
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'aggregate_sequence') NOT IN ('number', 'string')
         OR v_raw_seq_text !~ '^[0-9]{1,19}$' THEN
        RAISE EXCEPTION 'Invalid aggregate_sequence.' USING errcode = '22023';
      END IF;
      BEGIN
        IF v_raw_seq_text::bigint < 0 THEN
          RAISE EXCEPTION 'Invalid aggregate_sequence.' USING errcode = '22023';
        END IF;
      EXCEPTION WHEN numeric_value_out_of_range OR invalid_text_representation THEN
        RAISE EXCEPTION 'Invalid aggregate_sequence.' USING errcode = '22023';
      END;
    END IF;

    IF (v_raw_event ? 'occurred_at') AND (v_raw_event -> 'occurred_at') <> 'null'::jsonb THEN
      v_raw_occurred_at := trim(coalesce(v_raw_event ->> 'occurred_at', ''));
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'occurred_at') <> 'string'
         OR v_raw_occurred_at = ''
         OR private.safe_parse_timestamptz(v_raw_occurred_at, NULL) IS NULL THEN
        RAISE EXCEPTION 'Invalid occurred_at timestamp.' USING errcode = '22023';
      END IF;
    END IF;

    IF (v_raw_event ? 'payload')
       AND (v_raw_event -> 'payload') <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(v_raw_event -> 'payload') <> 'object' THEN
      RAISE EXCEPTION 'Event payload must be a JSON object.' USING errcode = '22023';
    END IF;

    IF (v_raw_event ? 'actor')
       AND (v_raw_event -> 'actor') <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(v_raw_event -> 'actor') <> 'object' THEN
      RAISE EXCEPTION 'Event actor must be a JSON object.' USING errcode = '22023';
    END IF;

    IF (v_raw_event ? 'metadata')
       AND (v_raw_event -> 'metadata') <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(v_raw_event -> 'metadata') <> 'object' THEN
      RAISE EXCEPTION 'Event metadata must be a JSON object.' USING errcode = '22023';
    END IF;

    -- H-5: Defense-in-depth SQL-layer PII & secret validation
    IF private.jsonb_contains_prohibited_pii(v_raw_event -> 'payload')
       OR private.jsonb_contains_prohibited_pii(v_raw_event -> 'metadata')
       OR private.jsonb_contains_prohibited_pii(v_raw_event -> 'actor')
    THEN
      RAISE EXCEPTION 'Event rejected: prohibited PII or sensitive secret field detected.'
        USING errcode = '42201';
    END IF;
  END LOOP;

  -- ==========================================================================
  -- Main ingestion & projection loop (C-4 watermarks, idempotency, projections)
  -- ==========================================================================
  FOR v_event IN SELECT * FROM pg_catalog.jsonb_to_recordset(p_events) AS x(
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
    v_schema_version := coalesce(nullif(trim(coalesce(v_event.schema_version, '')), ''), '1.0.0');
    v_occurred_at := coalesce(v_event.occurred_at, now());
    v_actor := coalesce(v_event.actor, '{}'::jsonb);
    v_payload := coalesce(v_event.payload, '{}'::jsonb);
    v_metadata := coalesce(v_event.metadata, '{}'::jsonb);

    v_agg_key := CASE
      WHEN v_aggregate_type IN ('feedback_complaint', 'feedback_submission') THEN 'feedback_submission'
      ELSE v_aggregate_type
    END || ':' || v_aggregate_id::text;

    -- C-1: Cross-branch spoofing defense (second guard)
    IF v_event.branch_id IS NOT NULL AND v_event.branch_id <> v_branch_id THEN
      RAISE EXCEPTION 'Cross-branch spoofing rejected.' USING errcode = '40302';
    END IF;

    -- H-5: Installation identity defense (second guard)
    IF v_event.installation_id IS NOT NULL AND v_event.installation_id <> p_installation_id THEN
      RAISE EXCEPTION 'Installation identity mismatch rejected.' USING errcode = '40304';
    END IF;

    -- Idempotency check BEFORE stale-sequence or target-resolution evaluation so retries
    -- of already committed events are acknowledged as duplicates cleanly.
    SELECT branch_id
    INTO v_existing_event_branch
    FROM public.ingested_events
    WHERE event_id = v_event_id;

    IF FOUND THEN
      IF v_existing_event_branch <> v_branch_id THEN
        RAISE EXCEPTION 'Cross-branch event_id collision rejected.' USING errcode = '40302';
      END IF;
      v_accepted_ids := array_append(v_accepted_ids, v_event_id);
      v_duplicate_count := v_duplicate_count + 1;
      CONTINUE;
    END IF;

    -- Preserve per-aggregate FIFO order when an earlier event for this aggregate was rejected
    IF v_agg_key = ANY(v_failed_aggregates) THEN
      v_rejected_count := v_rejected_count + 1;
      v_rejected_events := v_rejected_events || jsonb_build_array(
        jsonb_build_object(
          'event_id', v_event_id,
          'aggregate_type', v_aggregate_type,
          'aggregate_id', v_aggregate_id,
          'event_type', v_event_type,
          'code', 'AGGREGATE_FIFO_DEFERRED',
          'reason', 'Event deferred to preserve per-aggregate FIFO ordering behind an earlier rejected event.',
          'permanent', false,
          'retryable', true
        )
      );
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

    -- Wave 2.3: Resolve exact branch-scoped feedback submission identity BEFORE inserting into
    -- public.ingested_events so an unmatched (0-row), cross-branch, or ambiguous complaint
    -- status update NEVER burns event_id and NEVER returns successful ingestion.
    v_is_complaint_update := (
      v_aggregate_type = 'feedback_complaint'
      OR (v_aggregate_type IN ('feedback_submission', 'feedback') AND v_event_type LIKE 'feedback.complaint%')
    );
    v_fb_matched_pk := NULL;
    v_fb_submission_id := NULL;
    v_fb_idempotency := NULL;

    IF v_is_complaint_update THEN
      v_fb_match_by_sub := NULL;
      v_fb_match_by_idemp := NULL;
      v_fb_match_error_code := NULL;
      v_fb_match_error_reason := NULL;
      v_fb_match_permanent := false;

      v_fb_submission_id := coalesce(
        CASE WHEN trim(coalesce(v_payload ->> 'submission_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'submission_id')::uuid ELSE NULL END,
        v_aggregate_id
      );
      v_fb_idempotency := CASE
        WHEN trim(coalesce(v_payload ->> 'idempotency_key', '')) ~ v_uuid_regex
          THEN trim(v_payload ->> 'idempotency_key')::uuid
        ELSE NULL
      END;

      -- Reject contradictory envelope aggregate_id vs payload.submission_id
      IF trim(coalesce(v_payload ->> 'submission_id', '')) ~ v_uuid_regex
         AND trim(v_payload ->> 'submission_id')::uuid <> v_aggregate_id THEN
        v_fb_match_error_code := 'FEEDBACK_IDENTITY_CONFLICT';
        v_fb_match_error_reason := 'Complaint update payload submission_id does not match event aggregate_id.';
        v_fb_match_permanent := true;
      ELSE
        -- 1. Primary exact lookup by branch-scoped Universal submission_id (unique partial index)
        SELECT id, idempotency_key, submission_id
        INTO v_fb_sub_row
        FROM public.branch_feedback
        WHERE branch_id = v_branch_id
          AND submission_id = v_fb_submission_id;

        IF FOUND THEN
          v_fb_match_by_sub := v_fb_sub_row.id;
        END IF;

        -- 2. Exact lookup by branch-scoped idempotency_key when supplied (unique constraint)
        IF v_fb_idempotency IS NOT NULL THEN
          SELECT id, idempotency_key, submission_id
          INTO v_fb_idemp_row
          FROM public.branch_feedback
          WHERE branch_id = v_branch_id
            AND idempotency_key = v_fb_idempotency;

          IF FOUND THEN
            v_fb_match_by_idemp := v_fb_idemp_row.id;
          END IF;
        END IF;

        IF v_fb_idempotency IS NOT NULL THEN
          -- Event carries BOTH submission_id and idempotency_key: enforce exact agreement
          IF v_fb_match_by_sub IS NOT NULL AND v_fb_match_by_idemp IS NOT NULL THEN
            IF v_fb_match_by_sub = v_fb_match_by_idemp THEN
              v_fb_matched_pk := v_fb_match_by_sub;
            ELSE
              v_fb_match_error_code := 'FEEDBACK_SUBMISSION_AMBIGUOUS';
              v_fb_match_error_reason := 'Complaint update submission_id and idempotency_key matched different feedback records in this branch.';
              v_fb_match_permanent := true;
            END IF;
          ELSIF v_fb_match_by_sub IS NOT NULL THEN
            v_fb_match_error_code := 'FEEDBACK_IDENTITY_CONFLICT';
            v_fb_match_error_reason := 'Complaint update idempotency_key does not match the feedback record identified by submission_id.';
            v_fb_match_permanent := true;
          ELSIF v_fb_match_by_idemp IS NOT NULL THEN
            -- Legacy/cloud-QR row without submission_id yet: unambiguous match on idempotency_key
            IF v_fb_idemp_row.submission_id IS NULL THEN
              v_fb_matched_pk := v_fb_match_by_idemp;
            ELSE
              v_fb_match_error_code := 'FEEDBACK_IDENTITY_CONFLICT';
              v_fb_match_error_reason := 'Complaint update submission_id does not match the feedback record identified by idempotency_key.';
              v_fb_match_permanent := true;
            END IF;
          ELSE
            v_fb_match_error_code := 'FEEDBACK_SUBMISSION_NOT_FOUND';
            v_fb_match_error_reason := 'No matching feedback submission found in authenticated branch for this complaint status update.';
            v_fb_match_permanent := false;
          END IF;
        ELSE
          -- Legacy event carrying ONLY submission_id (no idempotency_key)
          IF v_fb_match_by_sub IS NOT NULL THEN
            v_fb_matched_pk := v_fb_match_by_sub;
          ELSE
            -- Legacy fallback ONLY for pre-Wave-2.3 / cloud-QR rows where submission_id IS NULL
            SELECT count(*)::integer, (array_agg(id))[1]
            INTO v_fb_legacy_count, v_fb_legacy_pk
            FROM public.branch_feedback
            WHERE branch_id = v_branch_id
              AND submission_id IS NULL
              AND (idempotency_key = v_fb_submission_id OR id = v_fb_submission_id);

            IF v_fb_legacy_count = 1 THEN
              v_fb_matched_pk := v_fb_legacy_pk;
            ELSIF v_fb_legacy_count > 1 THEN
              v_fb_match_error_code := 'FEEDBACK_SUBMISSION_AMBIGUOUS';
              v_fb_match_error_reason := 'Multiple legacy feedback records matched the same submission identifier in this branch.';
              v_fb_match_permanent := true;
            ELSE
              v_fb_match_error_code := 'FEEDBACK_SUBMISSION_NOT_FOUND';
              v_fb_match_error_reason := 'No matching feedback submission found in authenticated branch for this complaint status update.';
              v_fb_match_permanent := false;
            END IF;
          END IF;
        END IF;
      END IF;

      IF v_fb_match_error_code IS NOT NULL OR v_fb_matched_pk IS NULL THEN
        IF NOT (v_agg_key = ANY(v_failed_aggregates)) THEN
          v_failed_aggregates := array_append(v_failed_aggregates, v_agg_key);
        END IF;

        v_rejected_count := v_rejected_count + 1;
        v_rejected_events := v_rejected_events || jsonb_build_array(
          jsonb_build_object(
            'event_id', v_event_id,
            'aggregate_type', v_aggregate_type,
            'aggregate_id', v_aggregate_id,
            'event_type', v_event_type,
            'code', coalesce(v_fb_match_error_code, 'FEEDBACK_SUBMISSION_NOT_FOUND'),
            'reason', coalesce(v_fb_match_error_reason, 'No matching feedback submission found in authenticated branch.'),
            'permanent', coalesce(v_fb_match_permanent, false),
            'retryable', NOT coalesce(v_fb_match_permanent, false)
          )
        );
        CONTINUE;
      END IF;
    END IF;

    -- Wave 2.1 / 2.3: Redact feedback PII & credentials BEFORE persisting to immutable ingested_events
    -- so ingested_events.payload and branch_feedback projections store sanitized text consistently.
    v_payload := private.sanitize_ingested_feedback_payload(v_aggregate_type, v_event_type, v_payload);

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
            left(coalesce(nullif(trim(v_payload ->> 'department_name'), ''), 'Department ' || left(v_aggregate_id::text, 8)), 120),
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
            left(coalesce(nullif(trim(v_payload ->> 'department_name'), ''), 'Department ' || v_aggregate_id::text), 120),
            left(coalesce(nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 30),
            left(coalesce(nullif(trim(v_payload ->> 'prefix'), ''), nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 20),
            CASE WHEN lower(trim(coalesce(v_payload ->> 'active', ''))) IN ('true', 'false') THEN (v_payload ->> 'active')::boolean ELSE true END,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, department_id) DO UPDATE
          SET name = CASE
                WHEN nullif(trim(coalesce(v_payload ->> 'department_name', '')), '') IS NOT NULL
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

      -- Counter Aggregate projection (Wave 2.2: canonical status normalization & state-preserving department reassignment)
      ELSIF v_aggregate_type = 'counter' THEN
        v_dept_id := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'new_department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'new_department_id')::uuid ELSE NULL END
        );

        v_counter_num := CASE
          WHEN trim(coalesce(v_payload ->> 'counter_number', '')) ~ '^[0-9]{1,6}$'
            AND (v_payload ->> 'counter_number')::int > 0
            THEN (v_payload ->> 'counter_number')::int
          ELSE NULL
        END;

        v_counter_name := CASE
          WHEN nullif(trim(coalesce(v_payload ->> 'counter_name', '')), '') IS NOT NULL
            AND trim(v_payload ->> 'counter_name') <> 'Counter 0'
            THEN left(trim(v_payload ->> 'counter_name'), 100)
          ELSE NULL
        END;

        IF v_event_type = 'counter.department_assigned' THEN
          INSERT INTO public.branch_current_counters (
            branch_id, counter_id, counter_number, counter_name, department_id,
            operator_username, current_ticket_id, current_ticket_number, status,
            last_seen_at, aggregate_sequence, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            coalesce(v_counter_num, 0),
            coalesce(v_counter_name, 'Counter ' || coalesce(v_counter_num, 0)::text),
            v_dept_id,
            NULL,
            NULL,
            NULL,
            'offline',
            v_occurred_at,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, counter_id) DO UPDATE
          SET
            counter_number = CASE WHEN v_counter_num IS NOT NULL THEN excluded.counter_number ELSE branch_current_counters.counter_number END,
            counter_name = CASE WHEN v_counter_name IS NOT NULL THEN excluded.counter_name ELSE branch_current_counters.counter_name END,
            department_id = coalesce(excluded.department_id, branch_current_counters.department_id),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_counters.aggregate_sequence <= excluded.aggregate_sequence;
        ELSE
          v_counter_ticket_id := CASE
            WHEN trim(coalesce(v_payload ->> 'current_ticket_id', '')) ~ v_uuid_regex
              THEN trim(v_payload ->> 'current_ticket_id')::uuid
            ELSE NULL
          END;
          v_counter_ticket_num := left(nullif(trim(coalesce(v_payload ->> 'current_ticket_number', '')), ''), 30);
          v_counter_operator := left(nullif(trim(coalesce(v_payload ->> 'operator_username', '')), ''), 100);
          v_counter_status := private.normalize_counter_status(v_payload ->> 'status', NULL);
          IF v_counter_status = 'online' AND v_counter_ticket_id IS NOT NULL THEN
            v_counter_status := 'serving';
          END IF;

          INSERT INTO public.branch_current_counters (
            branch_id, counter_id, counter_number, counter_name, department_id,
            operator_username, current_ticket_id, current_ticket_number, status,
            last_seen_at, aggregate_sequence, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            coalesce(v_counter_num, 0),
            coalesce(v_counter_name, 'Counter ' || coalesce(v_counter_num, 0)::text),
            v_dept_id,
            v_counter_operator,
            v_counter_ticket_id,
            v_counter_ticket_num,
            coalesce(v_counter_status, CASE WHEN v_counter_ticket_id IS NOT NULL THEN 'serving' ELSE 'online' END),
            v_occurred_at,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, counter_id) DO UPDATE
          SET
            counter_number = CASE WHEN v_counter_num IS NOT NULL THEN excluded.counter_number ELSE branch_current_counters.counter_number END,
            counter_name = CASE WHEN v_counter_name IS NOT NULL THEN excluded.counter_name ELSE branch_current_counters.counter_name END,
            department_id = coalesce(excluded.department_id, branch_current_counters.department_id),
            operator_username = coalesce(excluded.operator_username, branch_current_counters.operator_username),
            current_ticket_id = excluded.current_ticket_id,
            current_ticket_number = excluded.current_ticket_number,
            status = coalesce(v_counter_status, branch_current_counters.status),
            last_seen_at = excluded.last_seen_at,
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_counters.aggregate_sequence <= excluded.aggregate_sequence;
        END IF;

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
          idempotency_key, submitted_at, client_ip, created_at, aggregate_sequence, updated_at
        ) VALUES (
          v_branch_id,
          p_installation_id,
          CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'ticket_id')::uuid ELSE NULL END,
          v_payload ->> 'qr_token_hash',
          v_payload ->> 'ticket_number_snapshot',
          CASE WHEN trim(coalesce(v_payload ->> 'rating', '')) ~ '^[1-5]$' THEN (v_payload ->> 'rating')::int ELSE 5 END,
          CASE
            WHEN pg_catalog.jsonb_typeof(v_payload -> 'categories') = 'array'
              THEN ARRAY(SELECT left(lower(trim(x)), 64) FROM pg_catalog.jsonb_array_elements_text(v_payload -> 'categories') AS x WHERE trim(x) <> '')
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
          v_aggregate_sequence,
          now()
        )
        ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

      -- Universal Feedback v2 submission projection (feedback.submission_created)
      ELSIF v_aggregate_type = 'feedback_submission' AND v_event_type = 'feedback.submission_created' THEN
        v_fb_dept_id := CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END;
        v_fb_ticket_id := CASE WHEN trim(coalesce(v_payload ->> 'ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'ticket_id')::uuid ELSE NULL END;
        v_fb_submission_id := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'submission_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'submission_id')::uuid ELSE NULL END,
          v_aggregate_id
        );
        v_fb_idempotency := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'idempotency_key', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'idempotency_key')::uuid ELSE NULL END,
          v_fb_submission_id,
          v_event_id
        );

        -- Check existing branch-scoped identity to ensure safe idempotent replay without duplicates or state regression
        SELECT id, submission_id, idempotency_key
        INTO v_fb_sub_row
        FROM public.branch_feedback
        WHERE branch_id = v_branch_id
          AND (
            idempotency_key = v_fb_idempotency
            OR (v_fb_submission_id IS NOT NULL AND submission_id = v_fb_submission_id)
          )
        ORDER BY CASE WHEN idempotency_key = v_fb_idempotency THEN 0 ELSE 1 END
        LIMIT 1;

        IF FOUND THEN
          -- Safely link missing submission_id on an existing pre-Wave-2.3 row without altering feedback or complaint state
          IF v_fb_sub_row.submission_id IS NULL
             AND v_fb_submission_id IS NOT NULL
             AND v_fb_sub_row.idempotency_key = v_fb_idempotency
             AND NOT EXISTS (
               SELECT 1
               FROM public.branch_feedback other_fb
               WHERE other_fb.branch_id = v_branch_id
                 AND other_fb.submission_id = v_fb_submission_id
             )
          THEN
            UPDATE public.branch_feedback
            SET submission_id = v_fb_submission_id,
                updated_at = now()
            WHERE id = v_fb_sub_row.id
              AND branch_id = v_branch_id;
          END IF;
        ELSE
          v_fb_rating := NULL;
          IF trim(coalesce(v_payload ->> 'rating_equivalent', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN
            v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'rating_equivalent')::numeric)::int));
          ELSIF trim(coalesce(v_payload ->> 'overall_score', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN
            IF (v_payload ->> 'overall_score')::numeric <= 5 THEN
              v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'overall_score')::numeric)::int));
            ELSE
              v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'overall_score')::numeric / 20.0)::int));
            END IF;
          ELSIF pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN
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
            FROM pg_catalog.jsonb_array_elements(v_payload -> 'answers') AS a;
          END IF;

          SELECT coalesce(array_agg(DISTINCT cat) FILTER (WHERE cat IS NOT NULL AND cat <> ''), ARRAY['overall_experience']::text[])
          INTO v_fb_categories
          FROM (
            SELECT left(lower(trim(r)), 64) AS cat
            FROM pg_catalog.jsonb_array_elements_text(CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'complaint_reasons') = 'array' THEN v_payload -> 'complaint_reasons' ELSE '[]'::jsonb END) AS r
            UNION ALL
            SELECT left(lower(trim(a ->> 'question_key')), 64) AS cat
            FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE '[]'::jsonb END) AS a
            WHERE coalesce(trim(a ->> 'question_key'), '') <> ''
          ) cats;

          IF v_fb_categories IS NULL OR array_length(v_fb_categories, 1) IS NULL THEN
            v_fb_categories := ARRAY['overall_experience']::text[];
          END IF;

          SELECT nullif(trim(string_agg(trim(a ->> 'text_value'), '; ')), '')
          INTO v_fb_comments
          FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE '[]'::jsonb END) AS a
          WHERE coalesce(trim(a ->> 'text_value'), '') <> '';

          IF v_fb_comments IS NULL AND pg_catalog.jsonb_typeof(v_payload -> 'complaint_reasons') = 'array' AND pg_catalog.jsonb_array_length(v_payload -> 'complaint_reasons') > 0 THEN
            SELECT nullif(trim(string_agg(trim(r), ', ')), '')
            INTO v_fb_comments
            FROM pg_catalog.jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r;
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
            WHEN v_fb_is_complaint THEN left(coalesce(nullif(nullif(lower(trim(coalesce(v_payload ->> 'complaint_status', ''))), ''), 'none'), 'open'), 40)
            ELSE NULL
          END;
          v_fb_resolution_notes := private.redact_public_pii(v_payload ->> 'resolution_notes', 1000);
          v_fb_resolved_at := private.safe_parse_timestamptz(v_payload ->> 'resolved_at', NULL);

          INSERT INTO public.branch_feedback (
            branch_id, installation_id, department_id, ticket_id, qr_token_hash,
            ticket_number_snapshot, rating, categories, comments, channel,
            idempotency_key, submission_id, submitted_at, client_ip, created_at,
            questionnaire_id, language, answers, overall_score, is_complaint, complaint_reasons,
            complaint_status, resolution_notes, resolved_at, aggregate_sequence, updated_at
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
            v_fb_submission_id,
            v_fb_submitted_at,
            p_client_ip,
            now(),
            CASE WHEN trim(coalesce(v_payload ->> 'questionnaire_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'questionnaire_id')::uuid ELSE NULL END,
            left(coalesce(nullif(trim(v_payload ->> 'language'), ''), 'en'), 16),
            CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE NULL END,
            CASE WHEN trim(coalesce(v_payload ->> 'overall_score', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN LEAST(100, GREATEST(0, (v_payload ->> 'overall_score')::numeric))::numeric(5,2) ELSE NULL END,
            v_fb_is_complaint,
            CASE
              WHEN pg_catalog.jsonb_typeof(v_payload -> 'complaint_reasons') = 'array'
                THEN ARRAY(SELECT left(trim(r), 64) FROM pg_catalog.jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r WHERE trim(r) <> '')
              ELSE '{}'::text[]
            END,
            v_fb_complaint_status,
            v_fb_resolution_notes,
            v_fb_resolved_at,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, idempotency_key) DO NOTHING;
        END IF;

      -- Universal Feedback v2 complaint lifecycle updates (target already verified branch-scoped & unambiguous)
      ELSIF v_is_complaint_update THEN
        v_fb_complaint_status := left(
          lower(trim(coalesce(
            nullif(v_payload ->> 'complaint_status', ''),
            nullif(v_payload ->> 'status', ''),
            'open'
          ))),
          40
        );
        v_fb_resolution_notes := private.redact_public_pii(v_payload ->> 'resolution_notes', 1000);
        v_fb_resolved_at := private.safe_parse_timestamptz(v_payload ->> 'resolved_at', NULL);

        UPDATE public.branch_feedback
        SET is_complaint = true,
            complaint_status = v_fb_complaint_status,
            submission_id = coalesce(submission_id, v_fb_submission_id),
            resolution_notes = coalesce(v_fb_resolution_notes, resolution_notes),
            resolved_at = CASE
              WHEN v_fb_resolved_at IS NOT NULL THEN v_fb_resolved_at
              WHEN v_fb_complaint_status = 'resolved' THEN coalesce(resolved_at, v_occurred_at)
              ELSE resolved_at
            END,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
        WHERE id = v_fb_matched_pk
          AND branch_id = v_branch_id
          AND aggregate_sequence <= v_aggregate_sequence;

      -- Universal Feedback v2 Questionnaire projection (H-6: safe casts + subtransaction isolation)
      ELSIF v_aggregate_type = 'feedback_questionnaire' AND v_event_type = 'feedback.questionnaire_published' THEN
        BEGIN
          v_q_obj := CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'questionnaire') = 'object' THEN v_payload -> 'questionnaire' ELSE '{}'::jsonb END;
          v_v_obj := CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'version') = 'object' THEN v_payload -> 'version' ELSE '{}'::jsonb END;

          v_q_questions := CASE
            WHEN pg_catalog.jsonb_typeof(v_payload -> 'questions') = 'array' AND pg_catalog.jsonb_array_length(v_payload -> 'questions') > 0
              THEN v_payload -> 'questions'
            WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'schema_snapshot' -> 'questions') = 'array'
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
            WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'supported_languages') = 'array' AND pg_catalog.jsonb_array_length(v_q_obj -> 'supported_languages') > 0
              THEN ARRAY(SELECT left(trim(x), 16) FROM pg_catalog.jsonb_array_elements_text(v_q_obj -> 'supported_languages') AS x WHERE trim(x) <> '')
            ELSE ARRAY['en', 'ur']::text[]
          END;
          IF array_length(v_q_supported_langs, 1) IS NULL THEN
            v_q_supported_langs := ARRAY['en', 'ur']::text[];
          END IF;

          v_q_channels := CASE
            WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'channels') = 'array' AND pg_catalog.jsonb_array_length(v_q_obj -> 'channels') > 0
              THEN ARRAY(SELECT left(trim(x), 32) FROM pg_catalog.jsonb_array_elements_text(v_q_obj -> 'channels') AS x WHERE trim(x) <> '')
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
              WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'title') = 'object' AND v_v_obj -> 'title' <> '{}'::jsonb THEN v_v_obj -> 'title'
              WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'title') = 'object' THEN v_q_obj -> 'title'
              ELSE '{}'::jsonb
            END,
            CASE WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'description') = 'object' THEN v_q_obj -> 'description' ELSE '{}'::jsonb END,
            CASE WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'welcome_text') = 'object' THEN v_v_obj -> 'welcome_text' ELSE '{}'::jsonb END,
            CASE WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'thank_you_text') = 'object' THEN v_v_obj -> 'thank_you_text' ELSE '{}'::jsonb END,
            CASE WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'submission_rules') = 'object' THEN v_v_obj -> 'submission_rules' ELSE '{}'::jsonb END,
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
    'success', ((v_stale_count = 0 AND v_rejected_count = 0) OR v_accepted_count > 0 OR v_duplicate_count > 0),
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'protocol_version', v_protocol_version,
    'min_protocol_version', v_effective_protocol_version,
    'accepted_count', v_accepted_count,
    'duplicate_count', v_duplicate_count,
    'stale_count', v_stale_count,
    'rejected_count', v_rejected_count,
    'accepted_ids', v_accepted_ids,
    'stale_events', v_stale_events,
    'rejected_ids', v_rejected_events,
    'watermarks_refresh_required', (v_stale_count > 0),
    'server_time', now()
  );
END;
$$;

ALTER FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) TO service_role;

-- Transactional single-overload & ACL verification
DO $$
DECLARE
  v_overload_count INTEGER;
BEGIN
  SELECT count(*)::integer
  INTO v_overload_count
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'ingest_branch_event_batch';

  IF v_overload_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 public.ingest_branch_event_batch overload, found %', v_overload_count;
  END IF;
END;
$$;

COMMIT;
