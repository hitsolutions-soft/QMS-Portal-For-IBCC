-- Migration 20261121000800_phase06_fix_daily_summary_column_names.sql
-- Fix daily summary duration column names in ingest_branch_event_batch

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
