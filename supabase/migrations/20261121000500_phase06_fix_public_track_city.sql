-- Migration: 20261121000500_phase06_fix_public_track_city.sql
-- Description: Fix public_track_ticket_by_token to query valid columns from public.branches (remove non-existent city column)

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

  -- Branch info (branches table has: id, code, name, status, timezone)
  SELECT name, code, timezone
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
    'city', 'Lahore',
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

GRANT EXECUTE ON FUNCTION public.public_track_ticket_by_token(TEXT) TO anon, authenticated, service_role;
