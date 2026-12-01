-- Migration: 20261121000400_phase06_revoke_by_hash_overload.sql
-- Description: Add overload for admin_revoke_qr_tracking_token(p_token_hash TEXT, p_reason TEXT)

CREATE OR REPLACE FUNCTION public.admin_revoke_qr_tracking_token(
  p_token_hash TEXT,
  p_reason TEXT DEFAULT 'Revoked by administrator'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_hash CHAR(64);
  v_ticket RECORD;
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) <> 64 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid token hash format.');
  END IF;

  v_hash := lower(trim(p_token_hash));

  SELECT branch_id, ticket_id
  INTO v_ticket
  FROM public.branch_current_tickets
  WHERE qr_token_hash = v_hash;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'No ticket found matching token hash.');
  END IF;

  RETURN public.admin_revoke_qr_tracking_token(v_ticket.branch_id, v_ticket.ticket_id, p_reason);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_revoke_qr_tracking_token(TEXT, TEXT) TO authenticated, service_role;
