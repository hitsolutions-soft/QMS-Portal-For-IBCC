-- ============================================================================
-- Branch Dispenser UI activity (separate from server connectivity)
-- ============================================================================
-- Server connectivity stays exactly as before: an installation is connected while
-- its backend heartbeat is fresh (`private.branch_heartbeat_fresh_interval()`).
--
-- On installed branches the backend keeps running when the QMS window is closed
-- (it serves LAN counters and displays), so heartbeats alone cannot tell whether a
-- Dispenser screen is open. Universal 2.0.3+ adds a `ui_activity` snapshot to each
-- heartbeat; this migration stores it:
--   1. Nullable columns on `branch_installations` and its sanitized telemetry
--      projection (no backfill; NULL means "not reported").
--   2. `record_branch_heartbeat` gains an optional `p_ui_activity jsonb DEFAULT NULL`.
--      The deployed gateway's named three-argument call keeps resolving to it.
--      Malformed snapshots are ignored and never fail the heartbeat.
--   3. The telemetry mirror trigger copies the new columns, so Realtime
--      subscribers see Dispenser changes on the next heartbeat.
-- No existing column, row, policy or RPC result shape changes.
-- ============================================================================

BEGIN;

-- 1. Columns -------------------------------------------------------------------
ALTER TABLE public.branch_installations
  ADD COLUMN IF NOT EXISTS ui_activity_reported_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispenser_active boolean,
  ADD COLUMN IF NOT EXISTS active_dispensers integer,
  ADD COLUMN IF NOT EXISTS dispenser_last_active_at timestamptz;

ALTER TABLE public.branch_installation_telemetry
  ADD COLUMN IF NOT EXISTS ui_activity_reported_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispenser_active boolean,
  ADD COLUMN IF NOT EXISTS active_dispensers integer,
  ADD COLUMN IF NOT EXISTS dispenser_last_active_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'branch_installations_active_dispensers_check'
      AND conrelid = 'public.branch_installations'::regclass
  ) THEN
    ALTER TABLE public.branch_installations
      ADD CONSTRAINT branch_installations_active_dispensers_check
      CHECK (active_dispensers IS NULL OR active_dispensers BETWEEN 0 AND 1000);
  END IF;
END $$;

-- 2. Heartbeat RPC with optional UI activity ------------------------------------
DROP FUNCTION IF EXISTS public.record_branch_heartbeat(UUID, TEXT, INTEGER);

CREATE OR REPLACE FUNCTION public.record_branch_heartbeat(
  p_installation_id UUID,
  p_client_ip TEXT DEFAULT NULL,
  p_protocol_version INTEGER DEFAULT 1,
  p_ui_activity JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_protocol_version INTEGER := coalesce(p_protocol_version, 1);
  v_branch_id UUID;
  v_status public.branch_installation_status;
  v_revoked_at TIMESTAMPTZ;
  v_min_protocol_version INTEGER;
  v_locked_id UUID;
  v_recorded BOOLEAN := false;
  v_now TIMESTAMPTZ := now();
  v_upgrade_result JSONB;
  v_ui_valid BOOLEAN := false;
  v_dispenser_active BOOLEAN;
  v_active_dispensers INTEGER;
BEGIN
  IF v_protocol_version NOT IN (1, 2) THEN
    RAISE EXCEPTION 'Invalid sync protocol version %. Supported versions: 1, 2.', v_protocol_version
      USING errcode = '22023';
  END IF;

  -- Lock-free lifecycle read (MVCC snapshot); never blocks behind event batches.
  SELECT branch_id, status, revoked_at, coalesce(sync_protocol_version, 1)
  INTO v_branch_id, v_status, v_revoked_at, v_min_protocol_version
  FROM public.branch_installations
  WHERE id = p_installation_id;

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

  IF v_protocol_version < v_min_protocol_version THEN
    RAISE EXCEPTION 'SYNC_PROTOCOL_DOWNGRADE_REJECTED: Sync protocol v% is rejected after installation upgraded to v%.',
      v_protocol_version, v_min_protocol_version
      USING errcode = '40303';
  END IF;

  -- Protocol upgrade heartbeat: delegate to the canonical batch RPC (rare, one-time).
  IF v_protocol_version > v_min_protocol_version THEN
    v_upgrade_result := public.ingest_branch_event_batch(
      p_installation_id, '[]'::jsonb, p_client_ip, v_protocol_version
    );
    RETURN v_upgrade_result || jsonb_build_object(
      'heartbeat_recorded', true,
      'heartbeat_mode', 'protocol_upgrade'
    );
  END IF;

  -- Optional UI activity snapshot. Anything malformed is ignored, never fatal.
  IF jsonb_typeof(p_ui_activity) = 'object'
     AND jsonb_typeof(p_ui_activity -> 'dispenser_active') = 'boolean' THEN
    v_dispenser_active := (p_ui_activity ->> 'dispenser_active')::boolean;
    IF jsonb_typeof(p_ui_activity -> 'active_dispensers') = 'number'
       AND (p_ui_activity ->> 'active_dispensers') ~ '^[0-9]{1,4}$'
       AND (p_ui_activity ->> 'active_dispensers')::integer <= 1000 THEN
      v_active_dispensers := (p_ui_activity ->> 'active_dispensers')::integer;
    ELSE
      v_active_dispensers := CASE WHEN v_dispenser_active THEN NULL ELSE 0 END;
    END IF;
    v_ui_valid := true;
  END IF;

  -- Non-blocking row lock. If an event batch currently holds the installation
  -- row, that batch records the contact (last_heartbeat_at) when it commits.
  SELECT id
  INTO v_locked_id
  FROM public.branch_installations
  WHERE id = p_installation_id
    AND status = 'active'
    AND revoked_at IS NULL
  FOR NO KEY UPDATE SKIP LOCKED;

  IF v_locked_id IS NOT NULL THEN
    UPDATE public.branch_installations
    SET last_heartbeat_at = GREATEST(coalesce(last_heartbeat_at, v_now), v_now),
        last_ip_address = coalesce(p_client_ip, last_ip_address),
        ui_activity_reported_at = CASE WHEN v_ui_valid THEN v_now ELSE ui_activity_reported_at END,
        dispenser_active = CASE WHEN v_ui_valid THEN v_dispenser_active ELSE dispenser_active END,
        active_dispensers = CASE WHEN v_ui_valid THEN v_active_dispensers ELSE active_dispensers END,
        dispenser_last_active_at = CASE
          WHEN v_ui_valid AND v_dispenser_active THEN v_now
          ELSE dispenser_last_active_at
        END
    WHERE id = v_locked_id;
    v_recorded := true;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'protocol_version', v_protocol_version,
    'min_protocol_version', v_min_protocol_version,
    'heartbeat_recorded', v_recorded,
    'heartbeat_mode', CASE WHEN v_recorded THEN 'recorded' ELSE 'coalesced_with_inflight_sync' END,
    'ui_activity_recorded', v_recorded AND v_ui_valid,
    'server_time', v_now
  );
END;
$$;

ALTER FUNCTION public.record_branch_heartbeat(UUID, TEXT, INTEGER, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_branch_heartbeat(UUID, TEXT, INTEGER, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_branch_heartbeat(UUID, TEXT, INTEGER, JSONB) TO service_role;

-- 3. Telemetry mirror ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_branch_installation_telemetry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF tg_op = 'DELETE' THEN
    DELETE FROM public.branch_installation_telemetry WHERE installation_id = old.id;
    RETURN old;
  ELSE
    INSERT INTO public.branch_installation_telemetry (
      installation_id, branch_id, installation_code, display_name, status,
      last_heartbeat_at, last_ingested_at, last_ip_address, updated_at,
      ui_activity_reported_at, dispenser_active, active_dispensers, dispenser_last_active_at
    ) VALUES (
      new.id, new.branch_id, new.installation_code, new.display_name, new.status,
      new.last_heartbeat_at, new.last_ingested_at, new.last_ip_address, new.updated_at,
      new.ui_activity_reported_at, new.dispenser_active, new.active_dispensers, new.dispenser_last_active_at
    )
    ON CONFLICT (installation_id) DO UPDATE
    SET branch_id = excluded.branch_id,
        installation_code = excluded.installation_code,
        display_name = excluded.display_name,
        status = excluded.status,
        last_heartbeat_at = excluded.last_heartbeat_at,
        last_ingested_at = excluded.last_ingested_at,
        last_ip_address = excluded.last_ip_address,
        updated_at = excluded.updated_at,
        ui_activity_reported_at = excluded.ui_activity_reported_at,
        dispenser_active = excluded.dispenser_active,
        active_dispensers = excluded.active_dispensers,
        dispenser_last_active_at = excluded.dispenser_last_active_at;
    RETURN new;
  END IF;
END;
$$;

ALTER FUNCTION public.sync_branch_installation_telemetry() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_branch_installation_telemetry() FROM PUBLIC, anon, authenticated;

COMMIT;
