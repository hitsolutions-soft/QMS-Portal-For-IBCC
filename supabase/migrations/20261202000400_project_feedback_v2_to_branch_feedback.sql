-- ============================================================================
-- Migration: 20261202000400_project_feedback_v2_to_branch_feedback.sql
-- Description: Project QMS Universal Feedback v2 events (feedback.submission_created
--              under aggregate_type = 'feedback_submission') into public.branch_feedback
--              so citizen feedback appears in Head Office Portal analytics & lists.
-- ============================================================================

BEGIN;

-- 1. Allow all branch and cloud feedback channels on public.branch_feedback
ALTER TABLE public.branch_feedback
  DROP CONSTRAINT IF EXISTS branch_feedback_channel_check;

ALTER TABLE public.branch_feedback
  ADD CONSTRAINT branch_feedback_channel_check
  CHECK (
    channel IN (
      'dispenser',
      'dispenser_kiosk',
      'tablet_kiosk',
      'counter_tablet',
      'mobile_qr',
      'web_portal',
      'branch_desk'
    )
  );

-- 2. Extend ingest_branch_event_batch with feedback.submission_created projection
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
  v_fb_dept_id UUID;
  v_fb_ticket_id UUID;
  v_fb_idempotency UUID;
  v_fb_rating INTEGER;
  v_fb_categories TEXT[];
  v_fb_comments TEXT;
  v_fb_channel TEXT;
  v_fb_submitted_at TIMESTAMPTZ;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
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
          CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'new_department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'new_department_id')::uuid ELSE NULL END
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
            coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
              '00000000-0000-0000-0000-000000000000'::uuid
            ),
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
            counter_id = coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'counter_id')::uuid ELSE NULL END,
              counter_id
            ),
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
            counter_id = coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'counter_id')::uuid ELSE NULL END,
              counter_id
            ),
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
            department_id = coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'to_department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'to_department_id')::uuid ELSE NULL END,
              department_id
            ),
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

      -- Legacy Feedback Aggregate projection (v1 feedback.submitted)
      ELSIF v_aggregate_type = 'feedback' AND v_event_type = 'feedback.submitted' THEN
        v_fb_channel := lower(trim(coalesce(v_payload ->> 'channel', 'dispenser_kiosk')));
        IF v_fb_channel = 'dispenser' THEN
          v_fb_channel := 'dispenser_kiosk';
        ELSIF v_fb_channel NOT IN ('dispenser', 'dispenser_kiosk', 'tablet_kiosk', 'counter_tablet', 'mobile_qr', 'web_portal', 'branch_desk') THEN
          v_fb_channel := 'dispenser_kiosk';
        END IF;

        v_fb_comments := nullif(trim(coalesce(v_payload ->> 'comments', '')), '');
        IF v_fb_comments IS NOT NULL THEN
          v_fb_comments := regexp_replace(v_fb_comments, '\y\d{9,15}\y', '[REDACTED]', 'g');
          v_fb_comments := regexp_replace(v_fb_comments, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}', '[REDACTED]', 'g');
          v_fb_comments := left(v_fb_comments, 1000);
        END IF;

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
          CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'ticket_id')::uuid ELSE NULL END,
          v_payload ->> 'qr_token_hash',
          v_payload ->> 'ticket_number_snapshot',
          LEAST(5, GREATEST(1, coalesce((v_payload ->> 'rating')::int, 5))),
          coalesce(
            ARRAY(SELECT jsonb_array_elements_text(coalesce(v_payload -> 'categories', '[]'::jsonb))),
            '{}'::text[]
          ),
          v_fb_comments,
          v_fb_channel,
          coalesce(
            CASE WHEN trim(coalesce(v_payload ->> 'idempotency_key', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'idempotency_key')::uuid ELSE NULL END,
            v_event_id
          ),
          v_occurred_at,
          p_client_ip,
          now()
        )
        ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

      -- Universal Feedback v2 projection (feedback.submission_created)
      ELSIF v_aggregate_type = 'feedback_submission' AND v_event_type = 'feedback.submission_created' THEN
        v_fb_dept_id := CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END;
        v_fb_ticket_id := CASE WHEN trim(coalesce(v_payload ->> 'ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'ticket_id')::uuid ELSE NULL END;
        v_fb_idempotency := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'idempotency_key', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'idempotency_key')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'submission_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'submission_id')::uuid ELSE NULL END,
          v_aggregate_id,
          v_event_id
        );

        -- Derive 1..5 rating from rating_equivalent -> overall_score -> average numeric answer -> complaint/default
        v_fb_rating := NULL;
        IF trim(coalesce(v_payload ->> 'rating_equivalent', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN
          v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'rating_equivalent')::numeric)::int));
        ELSIF trim(coalesce(v_payload ->> 'overall_score', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN
          IF (v_payload ->> 'overall_score')::numeric <= 5 THEN
            v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'overall_score')::numeric)::int));
          ELSE
            v_fb_rating := LEAST(5, GREATEST(1, round((v_payload ->> 'overall_score')::numeric / 20.0)::int));
          END IF;
        ELSE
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
          FROM jsonb_array_elements(coalesce(v_payload -> 'answers', '[]'::jsonb)) AS a;
        END IF;

        IF v_fb_rating IS NULL THEN
          v_fb_rating := CASE WHEN coalesce((v_payload ->> 'is_complaint')::boolean, false) THEN 1 ELSE 5 END;
        END IF;

        -- Categories from complaint_reasons + question keys
        SELECT coalesce(array_agg(DISTINCT cat) FILTER (WHERE cat IS NOT NULL AND cat <> ''), ARRAY['overall_experience']::text[])
        INTO v_fb_categories
        FROM (
          SELECT lower(trim(r)) AS cat
          FROM jsonb_array_elements_text(coalesce(v_payload -> 'complaint_reasons', '[]'::jsonb)) AS r
          UNION ALL
          SELECT lower(trim(a ->> 'question_key')) AS cat
          FROM jsonb_array_elements(coalesce(v_payload -> 'answers', '[]'::jsonb)) AS a
          WHERE coalesce(trim(a ->> 'question_key'), '') <> ''
        ) cats;

        IF v_fb_categories IS NULL OR array_length(v_fb_categories, 1) IS NULL THEN
          v_fb_categories := ARRAY['overall_experience']::text[];
        END IF;

        -- Remarks from answer text_value or complaint_reasons (PII-redacted)
        SELECT nullif(trim(string_agg(trim(a ->> 'text_value'), '; ')), '')
        INTO v_fb_comments
        FROM jsonb_array_elements(coalesce(v_payload -> 'answers', '[]'::jsonb)) AS a
        WHERE coalesce(trim(a ->> 'text_value'), '') <> '';

        IF v_fb_comments IS NULL AND jsonb_array_length(coalesce(v_payload -> 'complaint_reasons', '[]'::jsonb)) > 0 THEN
          SELECT nullif(trim(string_agg(trim(r), ', ')), '')
          INTO v_fb_comments
          FROM jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r;
        END IF;

        IF v_fb_comments IS NOT NULL THEN
          v_fb_comments := regexp_replace(v_fb_comments, '\y\d{9,15}\y', '[REDACTED]', 'g');
          v_fb_comments := regexp_replace(v_fb_comments, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}', '[REDACTED]', 'g');
          v_fb_comments := left(v_fb_comments, 1000);
        END IF;

        v_fb_channel := lower(trim(coalesce(v_payload ->> 'channel', 'dispenser_kiosk')));
        IF v_fb_channel = 'dispenser' THEN
          v_fb_channel := 'dispenser_kiosk';
        ELSIF v_fb_channel NOT IN ('dispenser', 'dispenser_kiosk', 'tablet_kiosk', 'counter_tablet', 'mobile_qr', 'web_portal', 'branch_desk') THEN
          v_fb_channel := 'dispenser_kiosk';
        END IF;

        v_fb_submitted_at := coalesce((v_payload ->> 'submitted_at')::timestamptz, v_occurred_at);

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

REVOKE ALL ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT) TO service_role;

-- 3. Backfill any feedback.submission_created events already stored in ingested_events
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
)
SELECT
  ie.branch_id,
  ie.installation_id,
  CASE WHEN trim(coalesce(ie.payload ->> 'department_id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN trim(ie.payload ->> 'department_id')::uuid ELSE NULL END,
  CASE WHEN trim(coalesce(ie.payload ->> 'ticket_id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN trim(ie.payload ->> 'ticket_id')::uuid ELSE NULL END,
  NULL,
  ie.payload ->> 'ticket_number_snapshot',
  LEAST(5, GREATEST(1, coalesce(
    CASE
      WHEN trim(coalesce(ie.payload ->> 'rating_equivalent', '')) ~ '^[0-9]+(\.[0-9]+)?$'
        THEN round((ie.payload ->> 'rating_equivalent')::numeric)::int
      WHEN trim(coalesce(ie.payload ->> 'overall_score', '')) ~ '^[0-9]+(\.[0-9]+)?$'
        THEN CASE
          WHEN (ie.payload ->> 'overall_score')::numeric <= 5 THEN round((ie.payload ->> 'overall_score')::numeric)::int
          ELSE round((ie.payload ->> 'overall_score')::numeric / 20.0)::int
        END
      ELSE NULL
    END,
    CASE WHEN coalesce((ie.payload ->> 'is_complaint')::boolean, false) THEN 1 ELSE 5 END
  ))),
  coalesce(
    (
      SELECT array_agg(DISTINCT cat) FILTER (WHERE cat IS NOT NULL AND cat <> '')
      FROM (
        SELECT lower(trim(r)) AS cat
        FROM jsonb_array_elements_text(coalesce(ie.payload -> 'complaint_reasons', '[]'::jsonb)) AS r
        UNION ALL
        SELECT lower(trim(a ->> 'question_key')) AS cat
        FROM jsonb_array_elements(coalesce(ie.payload -> 'answers', '[]'::jsonb)) AS a
        WHERE coalesce(trim(a ->> 'question_key'), '') <> ''
      ) cats
    ),
    ARRAY['overall_experience']::text[]
  ),
  left(
    regexp_replace(
      regexp_replace(
        coalesce(
          (
            SELECT nullif(trim(string_agg(trim(a ->> 'text_value'), '; ')), '')
            FROM jsonb_array_elements(coalesce(ie.payload -> 'answers', '[]'::jsonb)) AS a
            WHERE coalesce(trim(a ->> 'text_value'), '') <> ''
          ),
          (
            SELECT nullif(trim(string_agg(trim(r), ', ')), '')
            FROM jsonb_array_elements_text(coalesce(ie.payload -> 'complaint_reasons', '[]'::jsonb)) AS r
          )
        ),
        '\y\d{9,15}\y', '[REDACTED]', 'g'
      ),
      '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}', '[REDACTED]', 'g'
    ),
    1000
  ),
  CASE
    WHEN lower(trim(coalesce(ie.payload ->> 'channel', ''))) IN ('dispenser', 'dispenser_kiosk') THEN 'dispenser_kiosk'
    WHEN lower(trim(coalesce(ie.payload ->> 'channel', ''))) IN ('tablet_kiosk', 'counter_tablet', 'mobile_qr', 'web_portal', 'branch_desk')
      THEN lower(trim(ie.payload ->> 'channel'))
    ELSE 'dispenser_kiosk'
  END,
  coalesce(
    CASE WHEN trim(coalesce(ie.payload ->> 'idempotency_key', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN trim(ie.payload ->> 'idempotency_key')::uuid ELSE NULL END,
    CASE WHEN trim(coalesce(ie.payload ->> 'submission_id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN trim(ie.payload ->> 'submission_id')::uuid ELSE NULL END,
    ie.aggregate_id,
    ie.event_id
  ),
  coalesce((ie.payload ->> 'submitted_at')::timestamptz, ie.occurred_at),
  NULL,
  ie.ingested_at
FROM public.ingested_events ie
WHERE ie.aggregate_type = 'feedback_submission'
  AND ie.event_type = 'feedback.submission_created'
ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

COMMIT;
