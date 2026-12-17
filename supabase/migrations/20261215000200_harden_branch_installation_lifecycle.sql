-- ============================================================================
-- Migration: 20261215000200_harden_branch_installation_lifecycle.sql
-- Description: Wave 1.2 — Finding H-4 Branch Installation Lifecycle Security
--              Remediation.
--
-- Changes:
--   1. Pre-flight ownership & BYPASSRLS assertion on owner role `postgres`.
--   2. Additive suspension tracking columns (`suspended_at`, `suspended_by`,
--      `suspension_reason`) and state-consistency CHECK constraints on
--      `public.branch_installations` without altering existing active branches.
--   3. Append-only `private.revoked_branch_api_keys` registry (zero client
--      access, immutable via BEFORE UPDATE/DELETE trigger) backfilled with
--      any already-revoked installation key hashes.
--   4. Database-level BEFORE INSERT/UPDATE/DELETE lifecycle enforcement trigger
--      on `public.branch_installations`:
--        - Guarantees `revoked` is strictly terminal (cannot transition back
--          to `active` or `suspended`, cannot alter revocation metadata, and
--          cannot rotate or modify revoked installation credentials).
--        - Permanently retires revoked and rotated-out API key hashes into
--          `private.revoked_branch_api_keys` and blocks key reuse across all
--          insertions, rotations, and activations.
--   5. Implements missing audited admin RPCs:
--        - `public.admin_suspend_branch_installation(uuid, text)`
--        - `public.admin_reactivate_branch_installation(uuid, text, text)`
--      and hardens existing admin lifecycle RPCs:
--        - `public.admin_activate_branch_installation(uuid)`
--        - `public.admin_revoke_branch_installation(uuid, text)`
--        - `public.admin_rotate_installation_key(uuid, text)`
--        - `public.admin_register_branch_installation(uuid, text, text, text)`
--   6. Locks down `public.sync_branch_installation_telemetry()` execute ACLs
--      and preserves password-only AAL1 authentication (`private.is_aal_sufficient()`),
--      global RBAC (`super_admin` / `head_office_admin`), and forced RLS.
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
-- 1. ADDITIVE SUSPENSION COLUMNS & STATE INVARIANTS ON branch_installations
-- ============================================================================

ALTER TABLE public.branch_installations
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspended_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS suspension_reason TEXT;

-- Clean up any legacy non-revoked rows that might somehow carry stray revocation
-- fields before adding the state-consistency constraint (does not touch active
-- healthy rows whose revocation fields are already NULL).
UPDATE public.branch_installations
SET revoked_at = coalesce(revoked_at, updated_at, now())
WHERE status = 'revoked'::public.branch_installation_status
  AND revoked_at IS NULL;

ALTER TABLE public.branch_installations
  DROP CONSTRAINT IF EXISTS branch_installations_revocation_state_check;

ALTER TABLE public.branch_installations
  ADD CONSTRAINT branch_installations_revocation_state_check
  CHECK (
    status = 'revoked'::public.branch_installation_status
    OR (revoked_at IS NULL AND revoked_by IS NULL AND revocation_reason IS NULL)
  );

ALTER TABLE public.branch_installations
  DROP CONSTRAINT IF EXISTS branch_installations_suspension_state_check;

ALTER TABLE public.branch_installations
  ADD CONSTRAINT branch_installations_suspension_state_check
  CHECK (
    status <> 'active'::public.branch_installation_status
    OR (suspended_at IS NULL AND suspended_by IS NULL AND suspension_reason IS NULL)
  );

-- ============================================================================
-- 2. APPEND-ONLY PERMANENT REVOKED/RETIRED API KEY HASH REGISTRY
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;

CREATE TABLE IF NOT EXISTS private.revoked_branch_api_keys (
  api_key_hash TEXT PRIMARY KEY CHECK (api_key_hash ~ '^[0-9a-f]{64}$'),
  installation_id UUID,
  branch_id UUID,
  api_key_prefix TEXT NOT NULL CHECK (char_length(api_key_prefix) BETWEEN 6 AND 24),
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_by UUID,
  reason TEXT NOT NULL DEFAULT 'Revoked installation credential'
);

CREATE INDEX IF NOT EXISTS idx_revoked_branch_api_keys_installation
  ON private.revoked_branch_api_keys (installation_id);

-- Strictly private storage: zero direct client or PostgREST access
REVOKE ALL ON TABLE private.revoked_branch_api_keys FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.reject_revoked_branch_api_key_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'private.revoked_branch_api_keys is strictly append-only; revoked credentials remain permanently invalid.';
END;
$$;

ALTER FUNCTION private.reject_revoked_branch_api_key_mutation() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.reject_revoked_branch_api_key_mutation() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS revoked_branch_api_keys_no_mutation ON private.revoked_branch_api_keys;
CREATE TRIGGER revoked_branch_api_keys_no_mutation
  BEFORE UPDATE OR DELETE ON private.revoked_branch_api_keys
  FOR EACH ROW
  EXECUTE FUNCTION private.reject_revoked_branch_api_key_mutation();

-- Backfill any already-revoked installations so their keys are permanently burned
INSERT INTO private.revoked_branch_api_keys (
  api_key_hash,
  installation_id,
  branch_id,
  api_key_prefix,
  revoked_at,
  revoked_by,
  reason
)
SELECT
  bi.api_key_hash,
  bi.id,
  bi.branch_id,
  bi.api_key_prefix,
  coalesce(bi.revoked_at, bi.updated_at, now()),
  bi.revoked_by,
  coalesce(nullif(trim(coalesce(bi.revocation_reason, '')), ''), 'Existing revoked installation credential')
FROM public.branch_installations bi
WHERE bi.status = 'revoked'::public.branch_installation_status
ON CONFLICT (api_key_hash) DO NOTHING;

-- ============================================================================
-- 3. DATABASE-LEVEL LIFECYCLE & KEY-REUSE ENFORCEMENT TRIGGERS
-- ============================================================================

CREATE OR REPLACE FUNCTION private.enforce_branch_installation_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_uid UUID;
BEGIN
  v_actor_uid := (SELECT auth.uid());

  IF TG_OP = 'INSERT' THEN
    IF EXISTS (
      SELECT 1
      FROM private.revoked_branch_api_keys r
      WHERE r.api_key_hash = NEW.api_key_hash
    ) THEN
      RAISE EXCEPTION 'API key has been previously revoked or retired and cannot be reused.'
        USING errcode = '22023';
    END IF;

    IF NEW.status = 'revoked'::public.branch_installation_status THEN
      NEW.revoked_at := coalesce(NEW.revoked_at, now());
      INSERT INTO private.revoked_branch_api_keys (
        api_key_hash,
        installation_id,
        branch_id,
        api_key_prefix,
        revoked_at,
        revoked_by,
        reason
      ) VALUES (
        NEW.api_key_hash,
        NEW.id,
        NEW.branch_id,
        NEW.api_key_prefix,
        NEW.revoked_at,
        coalesce(NEW.revoked_by, v_actor_uid),
        coalesce(nullif(trim(coalesce(NEW.revocation_reason, '')), ''), 'Inserted in revoked status')
      )
      ON CONFLICT (api_key_hash) DO NOTHING;
    ELSIF NEW.status = 'suspended'::public.branch_installation_status THEN
      NEW.suspended_at := coalesce(NEW.suspended_at, now());
    ELSIF NEW.status = 'active'::public.branch_installation_status THEN
      NEW.suspended_at := NULL;
      NEW.suspended_by := NULL;
      NEW.suspension_reason := NULL;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- 1. Terminal `revoked` state immutability
    IF OLD.status = 'revoked'::public.branch_installation_status THEN
      IF NEW.status IS DISTINCT FROM 'revoked'::public.branch_installation_status THEN
        RAISE EXCEPTION 'Revoked branch installations cannot be reactivated or transitioned out of revoked status.'
          USING errcode = '42501';
      END IF;

      IF NEW.api_key_hash IS DISTINCT FROM OLD.api_key_hash
         OR NEW.api_key_prefix IS DISTINCT FROM OLD.api_key_prefix THEN
        RAISE EXCEPTION 'Revoked branch installation credentials cannot be modified or rotated.'
          USING errcode = '42501';
      END IF;

      IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
         OR NEW.revocation_reason IS DISTINCT FROM OLD.revocation_reason
         OR (
           NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
           AND NOT (
             NEW.revoked_by IS NULL
             AND OLD.revoked_by IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.revoked_by)
           )
         ) THEN
        RAISE EXCEPTION 'Revocation metadata on a revoked branch installation is immutable.'
          USING errcode = '42501';
      END IF;

      RETURN NEW;
    END IF;

    -- 2. Credential rotation / replacement: block reuse and permanently retire old key
    IF NEW.api_key_hash IS DISTINCT FROM OLD.api_key_hash THEN
      IF EXISTS (
        SELECT 1
        FROM private.revoked_branch_api_keys r
        WHERE r.api_key_hash = NEW.api_key_hash
      ) THEN
        RAISE EXCEPTION 'API key has been previously revoked or retired and cannot be reused.'
          USING errcode = '22023';
      END IF;

      INSERT INTO private.revoked_branch_api_keys (
        api_key_hash,
        installation_id,
        branch_id,
        api_key_prefix,
        revoked_at,
        revoked_by,
        reason
      ) VALUES (
        OLD.api_key_hash,
        OLD.id,
        OLD.branch_id,
        OLD.api_key_prefix,
        now(),
        v_actor_uid,
        'Credential rotated out and permanently retired'
      )
      ON CONFLICT (api_key_hash) DO NOTHING;
    END IF;

    -- 3. Transition into `revoked`
    IF NEW.status = 'revoked'::public.branch_installation_status THEN
      NEW.revoked_at := coalesce(NEW.revoked_at, now());
      INSERT INTO private.revoked_branch_api_keys (
        api_key_hash,
        installation_id,
        branch_id,
        api_key_prefix,
        revoked_at,
        revoked_by,
        reason
      ) VALUES (
        NEW.api_key_hash,
        NEW.id,
        NEW.branch_id,
        NEW.api_key_prefix,
        NEW.revoked_at,
        coalesce(NEW.revoked_by, v_actor_uid),
        coalesce(nullif(trim(coalesce(NEW.revocation_reason, '')), ''), 'Revoked installation credential')
      )
      ON CONFLICT (api_key_hash) DO NOTHING;

    -- 4. Transition into `active`
    ELSIF NEW.status = 'active'::public.branch_installation_status THEN
      IF EXISTS (
        SELECT 1
        FROM private.revoked_branch_api_keys r
        WHERE r.api_key_hash = NEW.api_key_hash
      ) THEN
        RAISE EXCEPTION 'Cannot activate a branch installation using a revoked or retired API key.'
          USING errcode = '42501';
      END IF;

      NEW.suspended_at := NULL;
      NEW.suspended_by := NULL;
      NEW.suspension_reason := NULL;

    -- 5. Transition into `suspended`
    ELSIF NEW.status = 'suspended'::public.branch_installation_status THEN
      NEW.suspended_at := coalesce(NEW.suspended_at, now());
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    INSERT INTO private.revoked_branch_api_keys (
      api_key_hash,
      installation_id,
      branch_id,
      api_key_prefix,
      revoked_at,
      revoked_by,
      reason
    ) VALUES (
      OLD.api_key_hash,
      OLD.id,
      OLD.branch_id,
      OLD.api_key_prefix,
      now(),
      v_actor_uid,
      'Installation record deleted; credential permanently retired'
    )
    ON CONFLICT (api_key_hash) DO NOTHING;

    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.enforce_branch_installation_lifecycle() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.enforce_branch_installation_lifecycle() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS enforce_branch_installation_lifecycle_trg ON public.branch_installations;
CREATE TRIGGER enforce_branch_installation_lifecycle_trg
  BEFORE INSERT OR UPDATE OR DELETE ON public.branch_installations
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_branch_installation_lifecycle();

-- ============================================================================
-- 4. ADMIN INSTALLATION LIFECYCLE RPCs (AUTH + RBAC + AUDIT LOGGING)
-- ============================================================================

-- 4A. Hardened admin_register_branch_installation (blocks revoked-key reuse & inactive branches)
CREATE OR REPLACE FUNCTION public.admin_register_branch_installation(
  p_branch_id UUID,
  p_installation_code TEXT,
  p_display_name TEXT,
  p_raw_api_key TEXT
)
RETURNS public.branch_installations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_normalized_code TEXT;
  v_display_name TEXT;
  v_raw_key TEXT;
  v_key_prefix TEXT;
  v_key_hash TEXT;
  v_branch_status public.branch_status;
  v_installation public.branch_installations;
BEGIN
  IF NOT (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Authenticated active session is required.';
  END IF;

  IF NOT (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
  ) THEN
    RAISE EXCEPTION 'Permission denied: Super Admin or Head Office Admin role required.';
  END IF;

  v_caller_id := (SELECT auth.uid());
  v_normalized_code := lower(trim(coalesce(p_installation_code, '')));
  v_display_name := trim(coalesce(p_display_name, ''));
  v_raw_key := trim(coalesce(p_raw_api_key, ''));

  IF v_normalized_code !~ '^[a-z0-9_-]{3,64}$' THEN
    RAISE EXCEPTION 'Installation code must be 3-64 characters matching [a-z0-9_-].';
  END IF;

  IF char_length(v_display_name) < 2 OR char_length(v_display_name) > 120 THEN
    RAISE EXCEPTION 'Display name must be between 2 and 120 characters.';
  END IF;

  IF char_length(v_raw_key) < 32 THEN
    RAISE EXCEPTION 'Raw API key must be at least 32 characters.';
  END IF;

  SELECT b.status
  INTO v_branch_status
  FROM public.branches b
  WHERE b.id = p_branch_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch not found.';
  END IF;

  IF v_branch_status = 'inactive'::public.branch_status THEN
    RAISE EXCEPTION 'Cannot register an installation for an inactive branch.';
  END IF;

  v_key_prefix := left(v_raw_key, 16);
  v_key_hash := encode(sha256(convert_to(v_raw_key, 'UTF8')), 'hex');

  IF EXISTS (
    SELECT 1
    FROM private.revoked_branch_api_keys r
    WHERE r.api_key_hash = v_key_hash
  ) THEN
    RAISE EXCEPTION 'API key has been previously revoked or retired and cannot be reused.';
  END IF;

  INSERT INTO public.branch_installations (
    branch_id,
    installation_code,
    display_name,
    status,
    api_key_prefix,
    api_key_hash,
    registered_by,
    registered_at
  ) VALUES (
    p_branch_id,
    v_normalized_code,
    v_display_name,
    'active'::public.branch_installation_status,
    v_key_prefix,
    v_key_hash,
    v_caller_id,
    now()
  )
  RETURNING * INTO v_installation;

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
    v_caller_id,
    'user'::public.audit_actor_type,
    'branch_installation.registered',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_build_object(
      'installation_code', v_installation.installation_code,
      'display_name', v_installation.display_name,
      'api_key_prefix', v_installation.api_key_prefix
    )
  );

  RETURN v_installation;
END;
$$;

-- 4B. Hardened admin_rotate_installation_key (forbids revoked installations & key reuse)
CREATE OR REPLACE FUNCTION public.admin_rotate_installation_key(
  p_installation_id UUID,
  p_new_raw_api_key TEXT
)
RETURNS public.branch_installations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_raw_key TEXT;
  v_key_prefix TEXT;
  v_key_hash TEXT;
  v_existing public.branch_installations;
  v_installation public.branch_installations;
BEGIN
  IF NOT (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Authenticated active session is required.';
  END IF;

  IF NOT (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
  ) THEN
    RAISE EXCEPTION 'Permission denied: Super Admin or Head Office Admin role required.';
  END IF;

  v_caller_id := (SELECT auth.uid());
  v_raw_key := trim(coalesce(p_new_raw_api_key, ''));

  IF char_length(v_raw_key) < 32 THEN
    RAISE EXCEPTION 'Raw API key must be at least 32 characters.';
  END IF;

  SELECT *
  INTO v_existing
  FROM public.branch_installations
  WHERE id = p_installation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation not found.';
  END IF;

  IF v_existing.status = 'revoked'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Revoked branch installations cannot rotate credentials.';
  END IF;

  v_key_prefix := left(v_raw_key, 16);
  v_key_hash := encode(sha256(convert_to(v_raw_key, 'UTF8')), 'hex');

  IF v_key_hash = v_existing.api_key_hash THEN
    RAISE EXCEPTION 'New API key must differ from the current API key.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM private.revoked_branch_api_keys r
    WHERE r.api_key_hash = v_key_hash
  ) THEN
    RAISE EXCEPTION 'API key has been previously revoked or retired and cannot be reused.';
  END IF;

  UPDATE public.branch_installations
  SET api_key_prefix = v_key_prefix,
      api_key_hash = v_key_hash,
      updated_at = now()
  WHERE id = p_installation_id
    AND status IN ('active'::public.branch_installation_status, 'suspended'::public.branch_installation_status)
  RETURNING * INTO v_installation;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation status changed concurrently and could not be rotated.';
  END IF;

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
    v_installation.branch_id,
    v_caller_id,
    'user'::public.audit_actor_type,
    'branch_installation.key_rotated',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_build_object(
      'installation_code', v_installation.installation_code,
      'previous_prefix', v_existing.api_key_prefix,
      'new_prefix', v_installation.api_key_prefix,
      'status', v_installation.status::text
    )
  );

  RETURN v_installation;
END;
$$;

-- 4C. New admin_suspend_branch_installation (strictly active -> suspended)
CREATE OR REPLACE FUNCTION public.admin_suspend_branch_installation(
  p_installation_id UUID,
  p_reason TEXT DEFAULT 'Suspended by administrator'
)
RETURNS public.branch_installations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_reason TEXT;
  v_existing public.branch_installations;
  v_installation public.branch_installations;
BEGIN
  IF NOT (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Authenticated active session is required.';
  END IF;

  IF NOT (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
  ) THEN
    RAISE EXCEPTION 'Permission denied: Super Admin or Head Office Admin role required.';
  END IF;

  v_caller_id := (SELECT auth.uid());
  v_reason := coalesce(nullif(left(trim(coalesce(p_reason, '')), 500), ''), 'Suspended by administrator');

  SELECT *
  INTO v_existing
  FROM public.branch_installations
  WHERE id = p_installation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation not found.';
  END IF;

  IF v_existing.status = 'revoked'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Revoked branch installations cannot be suspended.';
  END IF;

  IF v_existing.status = 'suspended'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Branch installation is already suspended.';
  END IF;

  IF v_existing.status <> 'active'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Only active branch installations can be suspended.';
  END IF;

  UPDATE public.branch_installations
  SET status = 'suspended'::public.branch_installation_status,
      suspended_at = now(),
      suspended_by = v_caller_id,
      suspension_reason = v_reason,
      updated_at = now()
  WHERE id = p_installation_id
    AND status = 'active'::public.branch_installation_status
  RETURNING * INTO v_installation;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation could not be suspended.';
  END IF;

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
    v_installation.branch_id,
    v_caller_id,
    'user'::public.audit_actor_type,
    'branch_installation.suspended',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_build_object(
      'installation_code', v_installation.installation_code,
      'api_key_prefix', v_installation.api_key_prefix,
      'previous_status', v_existing.status::text,
      'reason', v_reason
    )
  );

  RETURN v_installation;
END;
$$;

-- 4D. Hardened admin_revoke_branch_installation (permanent, idempotent, burns credential)
CREATE OR REPLACE FUNCTION public.admin_revoke_branch_installation(
  p_installation_id UUID,
  p_reason TEXT DEFAULT 'Revoked by administrator'
)
RETURNS public.branch_installations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_reason TEXT;
  v_existing public.branch_installations;
  v_installation public.branch_installations;
BEGIN
  IF NOT (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Authenticated active session is required.';
  END IF;

  IF NOT (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
  ) THEN
    RAISE EXCEPTION 'Permission denied: Super Admin or Head Office Admin role required.';
  END IF;

  v_caller_id := (SELECT auth.uid());
  v_reason := coalesce(nullif(left(trim(coalesce(p_reason, '')), 500), ''), 'Revoked by administrator');

  SELECT *
  INTO v_existing
  FROM public.branch_installations
  WHERE id = p_installation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation not found.';
  END IF;

  -- Idempotent when already revoked: preserve original revocation metadata and avoid duplicate audits
  IF v_existing.status = 'revoked'::public.branch_installation_status THEN
    INSERT INTO private.revoked_branch_api_keys (
      api_key_hash,
      installation_id,
      branch_id,
      api_key_prefix,
      revoked_at,
      revoked_by,
      reason
    ) VALUES (
      v_existing.api_key_hash,
      v_existing.id,
      v_existing.branch_id,
      v_existing.api_key_prefix,
      coalesce(v_existing.revoked_at, v_existing.updated_at, now()),
      v_existing.revoked_by,
      coalesce(nullif(trim(coalesce(v_existing.revocation_reason, '')), ''), 'Revoked by administrator')
    )
    ON CONFLICT (api_key_hash) DO NOTHING;

    RETURN v_existing;
  END IF;

  UPDATE public.branch_installations
  SET status = 'revoked'::public.branch_installation_status,
      revoked_at = now(),
      revoked_by = v_caller_id,
      revocation_reason = v_reason,
      updated_at = now()
  WHERE id = p_installation_id
    AND status IN ('active'::public.branch_installation_status, 'suspended'::public.branch_installation_status)
  RETURNING * INTO v_installation;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation could not be revoked.';
  END IF;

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
    v_installation.branch_id,
    v_caller_id,
    'user'::public.audit_actor_type,
    'branch_installation.revoked',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_build_object(
      'installation_code', v_installation.installation_code,
      'api_key_prefix', v_installation.api_key_prefix,
      'previous_status', v_existing.status::text,
      'reason', v_reason
    )
  );

  RETURN v_installation;
END;
$$;

-- 4E. New admin_reactivate_branch_installation (strictly suspended -> active; NEVER revoked)
CREATE OR REPLACE FUNCTION public.admin_reactivate_branch_installation(
  p_installation_id UUID,
  p_reason TEXT DEFAULT NULL,
  p_new_raw_api_key TEXT DEFAULT NULL
)
RETURNS public.branch_installations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_reason TEXT;
  v_existing public.branch_installations;
  v_branch_status public.branch_status;
  v_raw_key TEXT;
  v_new_prefix TEXT;
  v_new_hash TEXT;
  v_key_rotated BOOLEAN := false;
  v_installation public.branch_installations;
BEGIN
  IF NOT (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Authenticated active session is required.';
  END IF;

  IF NOT (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
  ) THEN
    RAISE EXCEPTION 'Permission denied: Super Admin or Head Office Admin role required.';
  END IF;

  v_caller_id := (SELECT auth.uid());
  v_reason := coalesce(nullif(left(trim(coalesce(p_reason, '')), 500), ''), 'Reactivated by administrator');

  SELECT *
  INTO v_existing
  FROM public.branch_installations
  WHERE id = p_installation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation not found.';
  END IF;

  IF v_existing.status = 'revoked'::public.branch_installation_status
     OR v_existing.revoked_at IS NOT NULL
     OR v_existing.revoked_by IS NOT NULL THEN
    RAISE EXCEPTION 'Revoked branch installations cannot be reactivated. Issue a new activation code or register a new installation instead.';
  END IF;

  IF v_existing.status <> 'suspended'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Only suspended branch installations can be reactivated.';
  END IF;

  SELECT b.status
  INTO v_branch_status
  FROM public.branches b
  WHERE b.id = v_existing.branch_id;

  IF NOT FOUND OR v_branch_status = 'inactive'::public.branch_status THEN
    RAISE EXCEPTION 'Cannot reactivate an installation belonging to an inactive branch.';
  END IF;

  IF p_new_raw_api_key IS NOT NULL THEN
    v_raw_key := trim(p_new_raw_api_key);
    IF char_length(v_raw_key) < 32 THEN
      RAISE EXCEPTION 'Raw API key must be at least 32 characters.';
    END IF;

    v_new_prefix := left(v_raw_key, 16);
    v_new_hash := encode(sha256(convert_to(v_raw_key, 'UTF8')), 'hex');

    IF v_new_hash = v_existing.api_key_hash THEN
      RAISE EXCEPTION 'New API key must differ from the current API key.';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM private.revoked_branch_api_keys r
      WHERE r.api_key_hash = v_new_hash
    ) THEN
      RAISE EXCEPTION 'API key has been previously revoked or retired and cannot be reused.';
    END IF;

    v_key_rotated := true;

    UPDATE public.branch_installations
    SET status = 'active'::public.branch_installation_status,
        api_key_prefix = v_new_prefix,
        api_key_hash = v_new_hash,
        suspended_at = NULL,
        suspended_by = NULL,
        suspension_reason = NULL,
        updated_at = now()
    WHERE id = p_installation_id
      AND status = 'suspended'::public.branch_installation_status
      AND revoked_at IS NULL
    RETURNING * INTO v_installation;
  ELSE
    IF EXISTS (
      SELECT 1
      FROM private.revoked_branch_api_keys r
      WHERE r.api_key_hash = v_existing.api_key_hash
    ) THEN
      RAISE EXCEPTION 'Installation credential has been revoked and cannot be restored. Provision a new installation instead.';
    END IF;

    UPDATE public.branch_installations
    SET status = 'active'::public.branch_installation_status,
        suspended_at = NULL,
        suspended_by = NULL,
        suspension_reason = NULL,
        updated_at = now()
    WHERE id = p_installation_id
      AND status = 'suspended'::public.branch_installation_status
      AND revoked_at IS NULL
    RETURNING * INTO v_installation;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Branch installation could not be reactivated.';
  END IF;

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
    v_installation.branch_id,
    v_caller_id,
    'user'::public.audit_actor_type,
    'branch_installation.reactivated',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_strip_nulls(
      jsonb_build_object(
        'installation_code', v_installation.installation_code,
        'previous_status', v_existing.status::text,
        'api_key_prefix', v_installation.api_key_prefix,
        'previous_prefix', CASE WHEN v_key_rotated THEN v_existing.api_key_prefix ELSE NULL END,
        'key_rotated', v_key_rotated,
        'reason', v_reason
      )
    )
  );

  RETURN v_installation;
END;
$$;

-- 4F. Fixed admin_activate_branch_installation (strictly delegates to safe suspended -> active flow;
--     NEVER reactivates revoked installations and NEVER clears revocation metadata or restores revoked keys)
CREATE OR REPLACE FUNCTION public.admin_activate_branch_installation(
  p_installation_id UUID
)
RETURNS public.branch_installations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Authenticated active session is required.';
  END IF;

  IF NOT (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
  ) THEN
    RAISE EXCEPTION 'Permission denied: Super Admin or Head Office Admin role required.';
  END IF;

  RETURN public.admin_reactivate_branch_installation(
    p_installation_id,
    'Reactivated via admin_activate_branch_installation',
    NULL
  );
END;
$$;

-- ============================================================================
-- 5. EXPLICIT OWNERSHIP & LEAST-PRIVILEGE FUNCTION ACLs
-- ============================================================================

ALTER FUNCTION public.admin_register_branch_installation(UUID, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_register_branch_installation(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_register_branch_installation(UUID, TEXT, TEXT, TEXT) TO authenticated;

ALTER FUNCTION public.admin_rotate_installation_key(UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_rotate_installation_key(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_rotate_installation_key(UUID, TEXT) TO authenticated;

ALTER FUNCTION public.admin_suspend_branch_installation(UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_suspend_branch_installation(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_suspend_branch_installation(UUID, TEXT) TO authenticated;

ALTER FUNCTION public.admin_revoke_branch_installation(UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_revoke_branch_installation(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_revoke_branch_installation(UUID, TEXT) TO authenticated;

ALTER FUNCTION public.admin_reactivate_branch_installation(UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_reactivate_branch_installation(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reactivate_branch_installation(UUID, TEXT, TEXT) TO authenticated;

ALTER FUNCTION public.admin_activate_branch_installation(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_activate_branch_installation(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_activate_branch_installation(UUID) TO authenticated;

ALTER FUNCTION public.admin_get_branch_installations(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_get_branch_installations(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_branch_installations(UUID) TO authenticated;

-- Restrict trigger function execute privileges (trigger execution does not require caller EXECUTE)
ALTER FUNCTION public.sync_branch_installation_telemetry() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_branch_installation_telemetry() FROM PUBLIC, anon, authenticated;

COMMIT;
