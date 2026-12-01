-- ============================================================================
-- Migration: 20261121000300_phase06_public_qr_tracking_and_feedback.sql
-- Description: Phase 06 — Public QR Queue Tracking & Feedback Management
-- Target: Remote Supabase (cqihgaxxpyrhuxbdldhw)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend branch_current_tickets with QR Tracking Token Metadata
-- ----------------------------------------------------------------------------
ALTER TABLE public.branch_current_tickets 
  ADD COLUMN IF NOT EXISTS qr_token_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS qr_token_created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qr_token_revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qr_token_revoked_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_branch_current_tickets_qr_token_hash 
  ON public.branch_current_tickets(qr_token_hash) 
  WHERE qr_token_hash IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Create public.branch_feedback Table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.branch_feedback (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    installation_id UUID REFERENCES public.branch_installations(id) ON DELETE SET NULL,
    department_id UUID,
    ticket_id UUID,
    qr_token_hash CHAR(64),
    ticket_number_snapshot TEXT,
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    categories TEXT[] NOT NULL DEFAULT '{}',
    comments TEXT CHECK (char_length(comments) <= 1000),
    channel TEXT NOT NULL DEFAULT 'dispenser_kiosk' CHECK (channel in ('dispenser_kiosk', 'mobile_qr', 'web_portal')),
    idempotency_key UUID NOT NULL,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    client_ip TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT branch_feedback_idempotency_unique UNIQUE (branch_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_branch_feedback_branch_date 
  ON public.branch_feedback(branch_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_branch_feedback_rating 
  ON public.branch_feedback(branch_id, rating);

CREATE INDEX IF NOT EXISTS idx_branch_feedback_qr_hash 
  ON public.branch_feedback(qr_token_hash) 
  WHERE qr_token_hash IS NOT NULL;

-- Enable Row Level Security
ALTER TABLE public.branch_feedback ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Authenticated staff can view authorized branch feedback
DROP POLICY IF EXISTS "Authenticated users view branch feedback" ON public.branch_feedback;
CREATE POLICY "Authenticated users view branch feedback"
  ON public.branch_feedback
  FOR SELECT
  TO authenticated
  USING (
    (select private.has_global_role('super_admin'::public.global_role))
    OR (select private.has_global_role('head_office_admin'::public.global_role))
    OR (select private.has_global_role('head_office_auditor'::public.global_role))
    OR (select private.is_active_branch_member(branch_feedback.branch_id))
  );

-- Direct mutations denied from clients (ingestion via Security Definer RPC / Service Role)
REVOKE ALL ON public.branch_feedback FROM anon, authenticated;
GRANT SELECT ON public.branch_feedback TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Update public.ingest_branch_event_batch to Support QR and Feedback Events
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_branch_event_batch(
  p_installation_id UUID,
  p_events JSONB,
  p_client_ip TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_branch_id UUID;
  v_status public.branch_installation_status;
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
  v_accepted_ids UUID[] := '{}';
  v_accepted_count INTEGER := 0;
  v_duplicate_count INTEGER := 0;
  v_inserted BOOLEAN;
  v_summary_date DATE;
  v_wait_sec INTEGER;
  v_serv_sec INTEGER;
  v_dept_id UUID;
  v_qr_hash CHAR(64);
BEGIN
  -- 1. Validate installation identity
  SELECT branch_id, status
  INTO v_branch_id, v_status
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

  -- 2. Process events
  FOR v_event IN SELECT * FROM jsonb_to_recordset(p_events) AS x(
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

    IF v_event.branch_id IS NOT NULL AND v_event.branch_id <> v_branch_id THEN
      RAISE EXCEPTION 'Cross-branch spoofing rejected: declared branch % does not match authenticated branch %.',
        v_event.branch_id, v_branch_id USING errcode = '40302';
    END IF;

    v_inserted := false;
    INSERT INTO public.ingested_events (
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
    ) VALUES (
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
    ON CONFLICT (event_id) DO NOTHING
    RETURNING true INTO v_inserted;

    v_accepted_ids := array_append(v_accepted_ids, v_event_id);

    IF v_inserted IS TRUE THEN
      v_accepted_count := v_accepted_count + 1;

      -- Department Aggregate projection
      IF v_aggregate_type = 'department' THEN
        INSERT INTO public.branch_departments (
          branch_id,
          department_id,
          name,
          code,
          prefix,
          active,
          updated_at
        ) VALUES (
          v_branch_id,
          v_aggregate_id,
          coalesce(v_payload ->> 'name', 'Department ' || v_aggregate_id::text),
          coalesce(v_payload ->> 'code', 'DEP'),
          coalesce(v_payload ->> 'prefix', coalesce(v_payload ->> 'code', 'DEP')),
          coalesce((v_payload ->> 'active')::boolean, true),
          now()
        )
        ON CONFLICT (branch_id, department_id) DO UPDATE
        SET name = excluded.name,
            code = excluded.code,
            prefix = excluded.prefix,
            active = excluded.active,
            updated_at = now();

      -- Counter Aggregate projection
      ELSIF v_aggregate_type = 'counter' THEN
        v_dept_id := coalesce(
          (v_payload ->> 'department_id')::uuid,
          (v_payload ->> 'new_department_id')::uuid
        );

        INSERT INTO public.branch_current_counters (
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
        ) VALUES (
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

      -- Ticket Aggregate projection
      ELSIF v_aggregate_type = 'ticket' THEN
        v_summary_date := (v_occurred_at AT TIME ZONE 'Asia/Karachi')::date;
        v_qr_hash := v_payload ->> 'qr_token_hash';

        IF v_event_type = 'ticket.created' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id,
            ticket_id,
            ticket_number,
            department_id,
            status,
            priority,
            call_count,
            issued_at,
            aggregate_sequence,
            qr_token_hash,
            qr_token_created_at,
            updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            coalesce(v_payload ->> 'ticket_number', 'UNKNOWN'),
            coalesce((v_payload ->> 'department_id')::uuid, '00000000-0000-0000-0000-000000000000'::uuid),
            'waiting',
            coalesce(v_payload ->> 'priority', 'normal'),
            0,
            v_occurred_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_occurred_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            ticket_number = excluded.ticket_number,
            department_id = excluded.department_id,
            aggregate_sequence = excluded.aggregate_sequence,
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(excluded.qr_token_created_at, branch_current_tickets.qr_token_created_at),
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_issued, last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_issued = branch_daily_summaries.total_tickets_issued + 1,
              last_event_at = excluded.last_event_at,
              updated_at = now();

        ELSIF v_event_type IN ('ticket.called', 'ticket.recalled') THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'called',
            counter_id = coalesce((v_payload ->> 'counter_id')::uuid, counter_id),
            call_count = coalesce((v_payload ->> 'call_count')::int, call_count + 1),
            called_at = v_occurred_at,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

          IF v_event_type = 'ticket.called' THEN
            INSERT INTO public.branch_daily_summaries (
              branch_id, summary_date, total_tickets_called, last_event_at, updated_at
            ) VALUES (
              v_branch_id, v_summary_date, 1, v_occurred_at, now()
            )
            ON CONFLICT (branch_id, summary_date) DO UPDATE
            SET total_tickets_called = branch_daily_summaries.total_tickets_called + 1,
                last_event_at = excluded.last_event_at,
                updated_at = now();
          END IF;

        ELSIF v_event_type = 'ticket.serving' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'serving',
            counter_id = coalesce((v_payload ->> 'counter_id')::uuid, counter_id),
            served_at = v_occurred_at,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.completed' THEN
          v_wait_sec := coalesce((v_payload ->> 'wait_duration_seconds')::int, 0);
          v_serv_sec := coalesce((v_payload ->> 'service_duration_seconds')::int, 0);

          UPDATE public.branch_current_tickets
          SET
            status = 'completed',
            completed_at = v_occurred_at,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_completed, total_wait_seconds, total_service_seconds, last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1, v_wait_sec, v_serv_sec, v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_completed = branch_daily_summaries.total_tickets_completed + 1,
              total_wait_seconds = branch_daily_summaries.total_wait_seconds + v_wait_sec,
              total_service_seconds = branch_daily_summaries.total_service_seconds + v_serv_sec,
              last_event_at = excluded.last_event_at,
              updated_at = now();

        ELSIF v_event_type = 'ticket.skipped' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'skipped',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_skipped, last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_skipped = branch_daily_summaries.total_tickets_skipped + 1,
              last_event_at = excluded.last_event_at,
              updated_at = now();

        ELSIF v_event_type = 'ticket.held' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'held',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.resumed' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'waiting',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.transferred' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'waiting',
            department_id = coalesce((v_payload ->> 'to_department_id')::uuid, department_id),
            counter_id = NULL,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.cancelled' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'cancelled',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.cleared_pending' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'cleared',
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;
        END IF;

      -- Feedback Aggregate projection
      ELSIF v_aggregate_type = 'feedback' AND v_event_type = 'feedback.submitted' THEN
        INSERT INTO public.branch_feedback (
          branch_id,
          installation_id,
          department_id,
          ticket_id,
          qr_token_hash,
          ticket_number_snapshot,
          rating,
          categories,
          comments,
          channel,
          idempotency_key,
          submitted_at,
          client_ip,
          created_at
        ) VALUES (
          v_branch_id,
          p_installation_id,
          (v_payload ->> 'department_id')::uuid,
          (v_payload ->> 'ticket_id')::uuid,
          v_payload ->> 'qr_token_hash',
          v_payload ->> 'ticket_number_snapshot',
          coalesce((v_payload ->> 'rating')::int, 5),
          coalesce(
            ARRAY(SELECT jsonb_array_elements_text(coalesce(v_payload -> 'categories', '[]'::jsonb))),
            '{}'::text[]
          ),
          v_payload ->> 'comments',
          coalesce(v_payload ->> 'channel', 'dispenser_kiosk'),
          coalesce((v_payload ->> 'idempotency_key')::uuid, v_event_id),
          v_occurred_at,
          p_client_ip,
          now()
        )
        ON CONFLICT (branch_id, idempotency_key) DO NOTHING;
      END IF;

    ELSE
      v_duplicate_count := v_duplicate_count + 1;
    END IF;
  END LOOP;

  -- Update installation telemetry
  UPDATE public.branch_installations
  SET last_ingested_at = now(),
      last_ip_address = coalesce(p_client_ip, last_ip_address),
      updated_at = now()
  WHERE id = p_installation_id;

  RETURN jsonb_build_object(
    'success', true,
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'accepted_count', v_accepted_count,
    'duplicate_count', v_duplicate_count,
    'accepted_ids', v_accepted_ids,
    'server_time', now()
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Public QR Queue Tracking RPC
--    Takes SHA-256 hash of public token and returns sanitized queue state.
--    ZERO internal database UUIDs or patient PII exposed.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.public_track_ticket_by_token(
  p_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_hash CHAR(64);
  v_ticket RECORD;
  v_branch RECORD;
  v_department RECORD;
  v_serving_ticket TEXT;
  v_waiting_ahead INTEGER := 0;
  v_avg_service_sec NUMERIC := 180;
  v_est_wait_minutes INTEGER := 0;
  v_feedback_submitted BOOLEAN := false;
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) <> 64 THEN
    RETURN jsonb_build_object('found', false, 'error', 'Invalid tracking token format.');
  END IF;

  v_hash := lower(trim(p_token_hash));

  -- Lookup ticket by QR token hash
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
  WHERE t.qr_token_hash = v_hash;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'error', 'Ticket not found or tracking token has expired.');
  END IF;

  IF v_ticket.qr_token_revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('found', false, 'error', 'This queue tracking token has been revoked by administration.');
  END IF;

  -- Branch info
  SELECT name, code, city, timezone
  INTO v_branch
  FROM public.branches
  WHERE id = v_ticket.branch_id;

  -- Department info
  SELECT name, code, prefix
  INTO v_department
  FROM public.branch_departments
  WHERE branch_id = v_ticket.branch_id AND department_id = v_ticket.department_id;

  -- Current serving ticket in department
  SELECT current_ticket_number
  INTO v_serving_ticket
  FROM public.branch_current_counters
  WHERE branch_id = v_ticket.branch_id 
    AND department_id = v_ticket.department_id
    AND current_ticket_number IS NOT NULL
  ORDER BY last_seen_at DESC
  LIMIT 1;

  -- Calculate queue position & waiting ahead
  IF v_ticket.status = 'waiting' THEN
    SELECT count(*)
    INTO v_waiting_ahead
    FROM public.branch_current_tickets
    WHERE branch_id = v_ticket.branch_id
      AND department_id = v_ticket.department_id
      AND status = 'waiting'
      AND issued_at < v_ticket.issued_at;

    -- Estimate wait minutes based on average recent service time (default 3 mins per ticket)
    SELECT coalesce(avg_service_seconds, 180)
    INTO v_avg_service_sec
    FROM (
      SELECT 
        CASE 
          WHEN total_tickets_completed > 0 THEN total_service_seconds::numeric / total_tickets_completed 
          ELSE 180 
        END AS avg_service_seconds
      FROM public.branch_daily_summaries
      WHERE branch_id = v_ticket.branch_id
      ORDER BY summary_date DESC
      LIMIT 1
    ) x;

    v_est_wait_minutes := round((v_waiting_ahead * coalesce(v_avg_service_sec, 180)) / 60.0);
  ELSE
    v_waiting_ahead := 0;
    v_est_wait_minutes := 0;
  END IF;

  -- Check if feedback was already submitted for this token
  SELECT EXISTS (
    SELECT 1 FROM public.branch_feedback
    WHERE branch_id = v_ticket.branch_id
      AND qr_token_hash = v_hash
  ) INTO v_feedback_submitted;

  RETURN jsonb_build_object(
    'found', true,
    'ticket_number', v_ticket.ticket_number,
    'status', v_ticket.status,
    'priority', v_ticket.priority,
    'branch_name', coalesce(v_branch.name, 'Regional Office'),
    'branch_code', coalesce(v_branch.code, 'BRANCH'),
    'city', coalesce(v_branch.city, 'Pakistan'),
    'department_name', coalesce(v_department.name, 'General Service'),
    'department_code', coalesce(v_department.code, 'DEP'),
    'currently_serving_ticket', v_serving_ticket,
    'queue_position', CASE WHEN v_ticket.status = 'waiting' THEN v_waiting_ahead + 1 ELSE 0 END,
    'waiting_ahead', v_waiting_ahead,
    'estimated_wait_minutes', v_est_wait_minutes,
    'issued_at', v_ticket.issued_at,
    'called_at', v_ticket.called_at,
    'served_at', v_ticket.served_at,
    'completed_at', v_ticket.completed_at,
    'last_updated_at', v_ticket.updated_at,
    'feedback_submitted', v_feedback_submitted,
    'server_time', now()
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.public_track_ticket_by_token(TEXT) TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 5. Public Feedback Submission RPC
--    Allows citizen or kiosk to submit 1-5 star feedback with categories.
--    Zero PII; comments sanitized; protected by idempotency key.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.public_submit_ticket_feedback(
  p_token_hash TEXT,
  p_rating INTEGER,
  p_categories TEXT[] DEFAULT '{}',
  p_comments TEXT DEFAULT NULL,
  p_channel TEXT DEFAULT 'mobile_qr',
  p_idempotency_key UUID DEFAULT NULL,
  p_client_ip TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_hash CHAR(64);
  v_ticket RECORD;
  v_key UUID;
  v_sanitized_comments TEXT;
  v_valid_categories TEXT[] := '{}';
  v_cat TEXT;
BEGIN
  -- Validate rating
  IF p_rating IS NULL OR p_rating < 1 OR p_rating > 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Rating must be an integer between 1 and 5.');
  END IF;

  v_key := coalesce(p_idempotency_key, gen_random_uuid());

  -- Sanitize comments (truncate to 500 chars, remove potential phone numbers/emails)
  IF p_comments IS NOT NULL THEN
    v_sanitized_comments := trim(substring(p_comments from 1 for 500));
    -- Redact phone-like digit sequences of 9+ digits
    v_sanitized_comments := regexp_replace(v_sanitized_comments, '\y\d{9,15}\y', '[REDACTED]', 'g');
    -- Redact email-like patterns
    v_sanitized_comments := regexp_replace(v_sanitized_comments, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}', '[REDACTED]', 'g');
  END IF;

  -- Filter approved categories
  IF p_categories IS NOT NULL THEN
    FOREACH v_cat IN ARRAY p_categories LOOP
      IF lower(trim(v_cat)) IN ('service_quality', 'waiting_time', 'staff_behavior', 'facilities', 'overall_experience') THEN
        v_valid_categories := array_append(v_valid_categories, lower(trim(v_cat)));
      END IF;
    END LOOP;
  END IF;

  -- Optional token lookup to associate with ticket
  IF p_token_hash IS NOT NULL AND length(trim(p_token_hash)) = 64 THEN
    v_hash := lower(trim(p_token_hash));

    SELECT branch_id, ticket_id, ticket_number, department_id
    INTO v_ticket
    FROM public.branch_current_tickets
    WHERE qr_token_hash = v_hash;

    IF FOUND THEN
      INSERT INTO public.branch_feedback (
        branch_id,
        department_id,
        ticket_id,
        qr_token_hash,
        ticket_number_snapshot,
        rating,
        categories,
        comments,
        channel,
        idempotency_key,
        client_ip,
        submitted_at
      ) VALUES (
        v_ticket.branch_id,
        v_ticket.department_id,
        v_ticket.ticket_id,
        v_hash,
        v_ticket.ticket_number,
        p_rating,
        v_valid_categories,
        v_sanitized_comments,
        coalesce(p_channel, 'mobile_qr'),
        v_key,
        p_client_ip,
        now()
      )
      ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

      RETURN jsonb_build_object(
        'success', true,
        'message', 'Feedback received. Thank you for rating our service!',
        'idempotency_key', v_key
      );
    END IF;
  END IF;

  -- Fallback for unlinked feedback (e.g. general kiosk feedback without active ticket)
  -- Uses first active branch as fallback
  INSERT INTO public.branch_feedback (
    branch_id,
    rating,
    categories,
    comments,
    channel,
    idempotency_key,
    client_ip,
    submitted_at
  ) VALUES (
    (SELECT id FROM public.branches ORDER BY created_at ASC LIMIT 1),
    p_rating,
    v_valid_categories,
    v_sanitized_comments,
    coalesce(p_channel, 'dispenser_kiosk'),
    v_key,
    p_client_ip,
    now()
  )
  ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

  RETURN jsonb_build_object(
    'success', true,
    'message', 'Feedback received. Thank you for your review!',
    'idempotency_key', v_key
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.public_submit_ticket_feedback(TEXT, INTEGER, TEXT[], TEXT, TEXT, UUID, TEXT) TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Head Office Analytics RPCs for Feedback Management
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_analytics_feedback_summary(
  p_branch_id UUID DEFAULT NULL,
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_start_date DATE := coalesce(p_start_date, (now() AT TIME ZONE 'Asia/Karachi')::date - INTERVAL '30 days');
  v_end_date DATE := coalesce(p_end_date, (now() AT TIME ZONE 'Asia/Karachi')::date);
  v_total INTEGER := 0;
  v_avg_rating NUMERIC := 0;
  v_csat_percentage NUMERIC := 0;
  v_nps_score NUMERIC := 0;
  v_stars_5 INTEGER := 0;
  v_stars_4 INTEGER := 0;
  v_stars_3 INTEGER := 0;
  v_stars_2 INTEGER := 0;
  v_stars_1 INTEGER := 0;
  v_cat_service INTEGER := 0;
  v_cat_wait INTEGER := 0;
  v_cat_staff INTEGER := 0;
  v_cat_facilities INTEGER := 0;
  v_daily_trend JSONB := '[]'::jsonb;
BEGIN
  -- Aggregate summary metrics
  SELECT 
    count(*),
    coalesce(round(avg(rating)::numeric, 1), 0),
    coalesce(round((count(*) FILTER (WHERE rating >= 4) * 100.0 / NULLIF(count(*), 0))::numeric, 1), 0),
    coalesce(round((
      (count(*) FILTER (WHERE rating IN (4, 5)) - count(*) FILTER (WHERE rating IN (1, 2))) * 100.0 / NULLIF(count(*), 0)
    )::numeric, 0), 0),
    count(*) FILTER (WHERE rating = 5),
    count(*) FILTER (WHERE rating = 4),
    count(*) FILTER (WHERE rating = 3),
    count(*) FILTER (WHERE rating = 2),
    count(*) FILTER (WHERE rating = 1),
    count(*) FILTER (WHERE 'service_quality' = ANY(categories)),
    count(*) FILTER (WHERE 'waiting_time' = ANY(categories)),
    count(*) FILTER (WHERE 'staff_behavior' = ANY(categories)),
    count(*) FILTER (WHERE 'facilities' = ANY(categories))
  INTO 
    v_total,
    v_avg_rating,
    v_csat_percentage,
    v_nps_score,
    v_stars_5,
    v_stars_4,
    v_stars_3,
    v_stars_2,
    v_stars_1,
    v_cat_service,
    v_cat_wait,
    v_cat_staff,
    v_cat_facilities
  FROM public.branch_feedback
  WHERE (p_branch_id IS NULL OR branch_id = p_branch_id)
    AND (submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date;

  -- Daily trend
  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'date', d.sub_date,
      'total_feedback', d.day_count,
      'avg_rating', round(d.day_avg::numeric, 1)
    ) ORDER BY d.sub_date ASC
  ), '[]'::jsonb)
  INTO v_daily_trend
  FROM (
    SELECT 
      (submitted_at AT TIME ZONE 'Asia/Karachi')::date AS sub_date,
      count(*) AS day_count,
      avg(rating) AS day_avg
    FROM public.branch_feedback
    WHERE (p_branch_id IS NULL OR branch_id = p_branch_id)
      AND (submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date
    GROUP BY (submitted_at AT TIME ZONE 'Asia/Karachi')::date
  ) d;

  RETURN jsonb_build_object(
    'total_responses', v_total,
    'average_rating', v_avg_rating,
    'csat_percentage', v_csat_percentage,
    'nps_score', v_nps_score,
    'rating_breakdown', jsonb_build_object(
      'stars_5', v_stars_5,
      'stars_4', v_stars_4,
      'stars_3', v_stars_3,
      'stars_2', v_stars_2,
      'stars_1', v_stars_1
    ),
    'category_breakdown', jsonb_build_object(
      'service_quality', v_cat_service,
      'waiting_time', v_cat_wait,
      'staff_behavior', v_cat_staff,
      'facilities', v_cat_facilities
    ),
    'daily_trend', v_daily_trend,
    'date_range', jsonb_build_object(
      'start_date', v_start_date,
      'end_date', v_end_date
    ),
    'generation_time', now()
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_analytics_feedback_summary(UUID, DATE, DATE) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Paginated Feedback Inspection RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_analytics_feedback_list(
  p_branch_id UUID DEFAULT NULL,
  p_dept_id UUID DEFAULT NULL,
  p_rating INTEGER DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL,
  p_search TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 50,
  p_offset INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_start_date DATE := coalesce(p_start_date, (now() AT TIME ZONE 'Asia/Karachi')::date - INTERVAL '30 days');
  v_end_date DATE := coalesce(p_end_date, (now() AT TIME ZONE 'Asia/Karachi')::date);
  v_total_records BIGINT := 0;
  v_rows JSONB := '[]'::jsonb;
BEGIN
  -- Total count matching filters
  SELECT count(*)
  INTO v_total_records
  FROM public.branch_feedback f
  LEFT JOIN public.branches b ON b.id = f.branch_id
  WHERE (p_branch_id IS NULL OR f.branch_id = p_branch_id)
    AND (p_dept_id IS NULL OR f.department_id = p_dept_id)
    AND (p_rating IS NULL OR f.rating = p_rating)
    AND (p_category IS NULL OR p_category = ANY(f.categories))
    AND (f.submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date
    AND (p_search IS NULL OR p_search = '' OR f.ticket_number_snapshot ILIKE '%' || p_search || '%' OR f.comments ILIKE '%' || p_search || '%');

  -- Paginated rows
  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'id', f.id,
      'branch_id', f.branch_id,
      'branch_name', coalesce(b.name, 'Branch'),
      'branch_code', coalesce(b.code, 'BRANCH'),
      'department_id', f.department_id,
      'department_name', coalesce(d.name, 'General Service'),
      'ticket_number', f.ticket_number_snapshot,
      'rating', f.rating,
      'categories', f.categories,
      'comments', f.comments,
      'channel', f.channel,
      'submitted_at', f.submitted_at
    ) ORDER BY f.submitted_at DESC
  ), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT f.*
    FROM public.branch_feedback f
    WHERE (p_branch_id IS NULL OR f.branch_id = p_branch_id)
      AND (p_dept_id IS NULL OR f.department_id = p_dept_id)
      AND (p_rating IS NULL OR f.rating = p_rating)
      AND (p_category IS NULL OR p_category = ANY(f.categories))
      AND (f.submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date
      AND (p_search IS NULL OR p_search = '' OR f.ticket_number_snapshot ILIKE '%' || p_search || '%' OR f.comments ILIKE '%' || p_search || '%')
    ORDER BY f.submitted_at DESC
    LIMIT coalesce(p_limit, 50)
    OFFSET coalesce(p_offset, 0)
  ) f
  LEFT JOIN public.branches b ON b.id = f.branch_id
  LEFT JOIN public.branch_departments d ON d.branch_id = f.branch_id AND d.department_id = f.department_id;

  RETURN jsonb_build_object(
    'total_records', v_total_records,
    'records', v_rows,
    'limit', coalesce(p_limit, 50),
    'offset', coalesce(p_offset, 0)
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_analytics_feedback_list(UUID, UUID, INTEGER, TEXT, DATE, DATE, TEXT, INTEGER, INTEGER) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. Admin Revoke QR Tracking Token RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_revoke_qr_tracking_token(
  p_branch_id UUID,
  p_ticket_id UUID,
  p_reason TEXT DEFAULT 'Revoked by administrator'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated BOOLEAN := false;
BEGIN
  UPDATE public.branch_current_tickets
  SET qr_token_revoked_at = now(),
      qr_token_revoked_reason = coalesce(p_reason, 'Revoked by administrator'),
      updated_at = now()
  WHERE branch_id = p_branch_id AND ticket_id = p_ticket_id
  RETURNING true INTO v_updated;

  IF v_updated IS TRUE THEN
    -- Audit log
    INSERT INTO public.audit_logs (
      user_id,
      branch_id,
      action,
      resource,
      details,
      status
    ) VALUES (
      auth.uid(),
      p_branch_id,
      'ticket.revoke_qr_token',
      'branch_current_tickets',
      jsonb_build_object(
        'ticket_id', p_ticket_id,
        'reason', p_reason,
        'revoked_at', now()
      ),
      'success'
    );

    RETURN jsonb_build_object('success', true, 'message', 'QR tracking token revoked successfully.');
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Ticket not found.');
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_revoke_qr_tracking_token(UUID, UUID, TEXT) TO authenticated;
