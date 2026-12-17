-- ============================================================================
-- Migration: 20261213000100_enable_password_only_auth.sql
-- Description: Finalize permanent password-only (AAL1) authentication across
--              the QMS Head Office Portal while preserving strict RLS, RBAC,
--              branch isolation, fail-closed AAL validation, and active
--              confirmed-account verification.
--
-- Changes:
--   1. Pre-flight check verifying owner role `postgres` holds BYPASSRLS/SUPERUSER
--      so SECURITY DEFINER lookup over FORCE RLS table public.profiles succeeds
--      without weakening RLS.
--   2. Remove obsolete temporary MFA exception keys from private.system_settings.
--   3. Drop unused temporary RPC public.get_my_session_mfa_status().
--   4. Replace private.is_aal_sufficient() (referenced by all 14 restrictive
--      RLS policies and all 34 authenticated portal RPCs) with:
--        - Explicit owner `postgres`, SECURITY DEFINER, pinned `search_path = ''`
--        - Non-null auth.uid() and JWT role = 'authenticated'
--        - Fail-closed AAL validation: explicit JWT `aal` IN ('aal1', 'aal2')
--          (missing or invalid `aal` claims strictly return false)
--        - Active, email-confirmed, non-deleted, non-banned auth.users record
--          AND active public.profiles record (p.is_active = true)
--   5. Preserve all existing RLS policies (PERMISSIVE & RESTRICTIVE), table
--      privileges, audit immutability triggers, and RBAC / branch isolation.
-- ============================================================================

BEGIN;

-- 0. Pre-flight ownership & BYPASSRLS assertion
DO $$
DECLARE
  v_owner_bypass boolean;
  v_owner_super boolean;
BEGIN
  SELECT r.rolbypassrls, r.rolsuper
  INTO v_owner_bypass, v_owner_super
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = 'postgres';

  IF NOT FOUND OR NOT (coalesce(v_owner_bypass, false) OR coalesce(v_owner_super, false)) THEN
    RAISE EXCEPTION 'ABORT: Function owner role postgres is missing or lacks BYPASSRLS/SUPERUSER required for SECURITY DEFINER over FORCE RLS tables';
  END IF;
END;
$$;

-- 1. Remove obsolete temporary MFA exception settings
DELETE FROM private.system_settings
WHERE key IN (
  'allow_dev_aal1',
  'allow_temp_admin_aal1_email',
  'temp_super_admin_aal1_user_id',
  'temp_super_admin_aal1_expires_at'
);

-- 2. Drop unused temporary MFA exception status RPC
DROP FUNCTION IF EXISTS public.get_my_session_mfa_status();

-- 3. Update private.is_aal_sufficient() with fail-closed AAL & active confirmed-account checks
CREATE OR REPLACE FUNCTION private.is_aal_sufficient()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    (
      (SELECT auth.uid()) IS NOT NULL
      AND (SELECT auth.jwt() ->> 'role') = 'authenticated'
      AND (SELECT auth.jwt() ->> 'aal') IN ('aal1', 'aal2')
      AND EXISTS (
        SELECT 1
        FROM auth.users u
        JOIN public.profiles p ON p.id = u.id
        WHERE u.id = (SELECT auth.uid())
          AND u.email_confirmed_at IS NOT NULL
          AND u.deleted_at IS NULL
          AND (u.banned_until IS NULL OR u.banned_until <= now())
          AND p.is_active = true
      )
    ),
    false
  );
$$;

ALTER FUNCTION private.is_aal_sufficient() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.is_aal_sufficient() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_aal_sufficient() TO postgres, authenticated;

-- 4. Ensure all 5 foundation restrictive policies delegate cleanly to private.is_aal_sufficient()
ALTER POLICY profiles_require_aal2
  ON public.profiles
  USING ((SELECT private.is_aal_sufficient()));

ALTER POLICY branches_require_aal2
  ON public.branches
  USING ((SELECT private.is_aal_sufficient()));

ALTER POLICY global_roles_require_aal2
  ON public.global_user_roles
  USING ((SELECT private.is_aal_sufficient()));

ALTER POLICY branch_memberships_require_aal2
  ON public.branch_memberships
  USING ((SELECT private.is_aal_sufficient()));

ALTER POLICY audit_logs_require_aal2
  ON public.audit_logs
  USING ((SELECT private.is_aal_sufficient()));

-- 5. Transactional verification assertions (safe on both production and clean staging replay)
DO $$
DECLARE
  v_active_uid uuid;
  v_secdef boolean;
  v_owner text;
  v_owner_bypass boolean;
  v_owner_super boolean;
  v_config text[];
BEGIN
  -- (a) Verify function ownership, SECURITY DEFINER, BYPASSRLS, and pinned search_path
  SELECT p.prosecdef, r.rolname, r.rolbypassrls, r.rolsuper, p.proconfig
  INTO v_secdef, v_owner, v_owner_bypass, v_owner_super, v_config
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  WHERE p.oid = 'private.is_aal_sufficient()'::regprocedure;

  IF NOT coalesce(v_secdef, false) THEN
    RAISE EXCEPTION 'Security violation: private.is_aal_sufficient() must be SECURITY DEFINER';
  END IF;
  IF v_owner <> 'postgres' OR NOT (coalesce(v_owner_bypass, false) OR coalesce(v_owner_super, false)) THEN
    RAISE EXCEPTION 'Security violation: private.is_aal_sufficient() owner (%) lacks required postgres/BYPASSRLS privileges', v_owner;
  END IF;
  IF NOT (
    'search_path=""' = ANY(coalesce(v_config, ARRAY[]::text[]))
    OR 'search_path=' = ANY(coalesce(v_config, ARRAY[]::text[]))
  ) THEN
    RAISE EXCEPTION 'Security violation: private.is_aal_sufficient() must pin empty search_path (proconfig=%)', v_config;
  END IF;

  -- (b) Anonymous / empty JWT claim must return false
  PERFORM set_config('request.jwt.claims', '', true);
  IF (SELECT private.is_aal_sufficient()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Security violation: empty JWT claim was not rejected as false';
  END IF;

  -- (c) Non-authenticated role must return false
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub": "00000000-0000-0000-0000-000000000099", "role": "anon", "aal": "aal1"}',
    true
  );
  IF (SELECT private.is_aal_sufficient()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Security violation: anon role was not rejected as false';
  END IF;

  -- (d) Unregistered / non-existent user UUID at AAL1 must return false
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub": "00000000-0000-0000-0000-000000000099", "role": "authenticated", "aal": "aal1"}',
    true
  );
  IF (SELECT private.is_aal_sufficient()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Security violation: unregistered user was not rejected as false';
  END IF;

  -- (e) Active confirmed registered user assertions (fail-closed AAL + valid aal1/aal2)
  SELECT u.id
  INTO v_active_uid
  FROM auth.users u
  JOIN public.profiles p ON p.id = u.id
  WHERE u.email_confirmed_at IS NOT NULL
    AND u.deleted_at IS NULL
    AND (u.banned_until IS NULL OR u.banned_until <= now())
    AND p.is_active = true
  ORDER BY (u.id = '0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01'::uuid) DESC, u.created_at ASC
  LIMIT 1;

  IF v_active_uid IS NOT NULL THEN
    -- Missing `aal` claim must fail closed (return false)
    PERFORM set_config(
      'request.jwt.claims',
      json_build_object('sub', v_active_uid::text, 'role', 'authenticated')::text,
      true
    );
    IF (SELECT private.is_aal_sufficient()) IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'Security violation: missing aal claim accepted for user %', v_active_uid;
    END IF;

    -- Invalid `aal` claim must fail closed (return false)
    PERFORM set_config(
      'request.jwt.claims',
      json_build_object('sub', v_active_uid::text, 'role', 'authenticated', 'aal', 'aal0')::text,
      true
    );
    IF (SELECT private.is_aal_sufficient()) IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'Security violation: invalid aal claim accepted for user %', v_active_uid;
    END IF;

    -- Valid `aal1` session must return true
    PERFORM set_config(
      'request.jwt.claims',
      json_build_object('sub', v_active_uid::text, 'role', 'authenticated', 'aal', 'aal1')::text,
      true
    );
    IF (SELECT private.is_aal_sufficient()) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Configuration error: active confirmed user % rejected at aal1', v_active_uid;
    END IF;

    -- Valid `aal2` session must return true
    PERFORM set_config(
      'request.jwt.claims',
      json_build_object('sub', v_active_uid::text, 'role', 'authenticated', 'aal', 'aal2')::text,
      true
    );
    IF (SELECT private.is_aal_sufficient()) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Configuration error: active confirmed user % rejected at aal2', v_active_uid;
    END IF;
  END IF;

  -- Reset claim config
  PERFORM set_config('request.jwt.claims', '', true);
END;
$$;

COMMIT;
