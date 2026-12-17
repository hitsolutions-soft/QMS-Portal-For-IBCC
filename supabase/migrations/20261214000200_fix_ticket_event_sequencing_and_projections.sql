-- ============================================================================
-- Migration: 20261214000200_fix_ticket_event_sequencing_and_projections.sql
-- Finding:   C-4 — Fix Ticket Event Sequencing and Lost Projections
--
-- Description:
--   Hardens public.ingest_branch_event_batch(UUID, JSONB, TEXT) so that:
--   1. All non-created ticket events (called, recalled, serving, completed,
--      skipped, held, resumed, transferred, cancelled, cleared_pending,
--      updated) safely UPSERT into public.branch_current_tickets when a
--      projection row does not yet exist, preventing silent transition loss.
--   2. Missing `ticket.updated` event projection is implemented, including
--      safe status normalization (e.g. 'hold' -> 'held', 'resumed' -> 'waiting')
--      and counter/department/timestamp synchronization.
--   3. Sequence guards accept every legitimate newer event (strictly increasing
--      per-aggregate sequence, independent of branch wall-clock jumps), reject
--      stale lower-sequence events, and prevent late `ticket.created` events
--      from regressing status or sequence while healing missing creation
--      metadata (`ticket_number`, `department_id`, `qr_token_hash`, `issued_at`).
--   4. Preserves C-1 cross-branch spoofing rejection, C-2/C-3 idempotency and
--      event deduplication via public.ingested_events(event_id), H-6 safe
--      JSONB/questionnaire handling, and strict service_role execution grants.
-- ============================================================================

BEGIN;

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
  v_q_obj JSONB;
  v_v_obj JSONB;
  v_q_questions JSONB;
  v_q_ver INTEGER;
  v_q_supported_langs TEXT[];
  v_q_channels TEXT[];
  v_sentinel_dept CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::uuid;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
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

      -- Department Aggregate projection
      IF v_aggregate_type = 'department' THEN
        INSERT INTO public.branch_departments (
          branch_id, department_id, name, code, prefix, active, updated_at
        ) VALUES (
          v_branch_id,
          v_aggregate_id,
          coalesce(v_payload ->> 'name', v_payload ->> 'department_name', 'Department ' || v_aggregate_id::text),
          coalesce(v_payload ->> 'code', 'DEP'),
          coalesce(v_payload ->> 'prefix', coalesce(v_payload ->> 'code', 'DEP')),
          CASE WHEN lower(trim(coalesce(v_payload ->> 'active', ''))) IN ('true', 'false') THEN (v_payload ->> 'active')::boolean ELSE true END,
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
            -- Late ticket.created must NEVER regress status/counter/call_count/aggregate_sequence,
            -- but safely backfills immutable creation metadata if a non-created event UPSERTed first.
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
          idempotency_key, submitted_at, client_ip, created_at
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
          now()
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

        INSERT INTO public.branch_feedback (
          branch_id, installation_id, department_id, ticket_id, qr_token_hash,
          ticket_number_snapshot, rating, categories, comments, channel,
          idempotency_key, submitted_at, client_ip, created_at,
          questionnaire_id, language, answers, overall_score, is_complaint, complaint_reasons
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
          CASE WHEN lower(trim(coalesce(v_payload ->> 'is_complaint', ''))) IN ('true', 'false') THEN (v_payload ->> 'is_complaint')::boolean ELSE false END,
          CASE
            WHEN jsonb_typeof(v_payload -> 'complaint_reasons') = 'array'
              THEN ARRAY(SELECT left(trim(r), 64) FROM jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r WHERE trim(r) <> '')
            ELSE '{}'::text[]
          END
        )
        ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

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

  UPDATE public.branch_installations
  SET last_ingested_at = now(),
      last_heartbeat_at = now(),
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

COMMIT;
