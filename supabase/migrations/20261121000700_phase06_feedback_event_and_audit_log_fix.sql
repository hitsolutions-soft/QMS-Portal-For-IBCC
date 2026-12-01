-- Migration: 20261121000700_phase06_feedback_event_and_audit_log_fix.sql
-- Description: Allow 'feedback' aggregate_type on ingested_events and fix audit_logs column mapping in admin_revoke_qr_tracking_token

-- 1. Update ingested_events aggregate_type check constraint to include 'feedback'
ALTER TABLE public.ingested_events
  DROP CONSTRAINT IF EXISTS ingested_events_aggregate_type_check;

ALTER TABLE public.ingested_events
  ADD CONSTRAINT ingested_events_aggregate_type_check
  CHECK (aggregate_type IN ('ticket', 'counter', 'department', 'dispenser', 'sequence_reset', 'branch_sync', 'feedback'));

-- 2. Fix admin_revoke_qr_tracking_token audit_logs column mapping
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
    -- Correct audit_logs schema insertion
    INSERT INTO public.audit_logs (
      branch_id,
      actor_user_id,
      actor_type,
      action,
      resource_type,
      resource_id,
      outcome,
      metadata
    ) VALUES (
      p_branch_id,
      auth.uid(),
      CASE WHEN auth.uid() IS NOT NULL THEN 'user'::public.audit_actor_type ELSE 'system'::public.audit_actor_type END,
      'ticket.revoke_qr_token',
      'branch_current_tickets',
      p_ticket_id::text,
      'success'::public.audit_outcome,
      jsonb_build_object(
        'ticket_id', p_ticket_id,
        'reason', p_reason,
        'revoked_at', now()
      )
    );

    RETURN jsonb_build_object('success', true, 'message', 'QR tracking token revoked successfully.');
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Ticket not found.');
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_revoke_qr_tracking_token(UUID, UUID, TEXT) TO authenticated, service_role;
