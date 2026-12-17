-- ============================================================================
-- Migration: 20261202000100_temp_admin_aal1_exception.sql
-- Description: Temporarily allow email/password (AAL1) access ONLY for the
--              authorized Super Admin account (ibcc.qmsportal@gmail.com) while
--              Supabase MFA is disabled, while disabling broad AAL1 allowance
--              for all other users on project cqihgaxxpyrhuxbdldhw.
-- ============================================================================

BEGIN;

-- 1. Disable broad project-wide dev AAL1 allowance so non-exempted accounts still require AAL2.
INSERT INTO private.system_settings (key, value, updated_at)
VALUES ('allow_dev_aal1', 'false', now())
ON CONFLICT (key) DO UPDATE SET value = 'false', updated_at = now();

-- 2. Record the temporarily exempted administrator email in private.system_settings.
INSERT INTO private.system_settings (key, value, updated_at)
VALUES ('allow_temp_admin_aal1_email', 'ibcc.qmsportal@gmail.com', now())
ON CONFLICT (key) DO UPDATE SET value = 'ibcc.qmsportal@gmail.com', updated_at = now();

-- 3. Restrict private.is_aal_sufficient() so AAL1 is accepted ONLY for:
--    (a) local development stacks when allow_dev_aal1 = 'true', OR
--    (b) the specific active super_admin account ibcc.qmsportal@gmail.com
--        (0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01) while allow_temp_admin_aal1_email matches.
CREATE OR REPLACE FUNCTION private.is_aal_sufficient()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (
    -- AAL2 is always sufficient across all environments
    (SELECT auth.jwt() ->> 'aal') = 'aal2'
    OR (
      -- Local development stack only when allow_dev_aal1 = 'true'
      (SELECT auth.jwt() ->> 'aal') = 'aal1'
      AND (SELECT auth.jwt() ->> 'iss') IN (
        'http://127.0.0.1:54321/auth/v1',
        'http://localhost:54321/auth/v1'
      )
      AND EXISTS (
        SELECT 1
        FROM private.system_settings ss
        WHERE ss.key = 'allow_dev_aal1'
          AND ss.value = 'true'
      )
    )
    OR (
      -- Temporary scoped AAL1 allowance ONLY for authorized super_admin ibcc.qmsportal@gmail.com
      -- while Supabase MFA is disabled. All other users remain blocked at AAL1.
      (SELECT auth.jwt() ->> 'role') = 'authenticated'
      AND coalesce((SELECT auth.jwt() ->> 'aal'), 'aal1') = 'aal1'
      AND (SELECT auth.jwt() ->> 'iss') IN (
        'https://cqihgaxxpyrhuxbdldhw.supabase.co/auth/v1',
        'http://127.0.0.1:54321/auth/v1',
        'http://localhost:54321/auth/v1'
      )
      AND (SELECT auth.uid()) = '0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01'::uuid
      AND EXISTS (
        SELECT 1
        FROM private.system_settings ss
        WHERE ss.key = 'allow_temp_admin_aal1_email'
          AND lower(ss.value) = 'ibcc.qmsportal@gmail.com'
      )
      AND EXISTS (
        SELECT 1
        FROM auth.users u
        JOIN public.profiles p ON p.id = u.id
        JOIN public.global_user_roles gur ON gur.user_id = u.id
        WHERE u.id = (SELECT auth.uid())
          AND lower(u.email) = 'ibcc.qmsportal@gmail.com'
          AND u.deleted_at IS NULL
          AND (u.banned_until IS NULL OR u.banned_until <= now())
          AND p.is_active = true
          AND gur.role = 'super_admin'::public.global_role
      )
    )
  );
$$;

REVOKE ALL ON FUNCTION private.is_aal_sufficient() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_aal_sufficient() TO authenticated;

-- 4. Verify database enforcement assertions inside this transaction
DO $$
BEGIN
  -- Anonymous / empty claim must be rejected
  PERFORM set_config('request.jwt.claims', '', true);
  IF coalesce((SELECT private.is_aal_sufficient()), false) THEN
    RAISE EXCEPTION 'Security violation: empty claim accepted by private.is_aal_sufficient()';
  END IF;

  -- Other user at AAL1 must be rejected
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub": "8bd35193-becf-4520-a14c-a855d50b96ae", "role": "authenticated", "aal": "aal1", "iss": "https://cqihgaxxpyrhuxbdldhw.supabase.co/auth/v1"}',
    true
  );
  IF (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Security violation: non-exempted user accepted at AAL1';
  END IF;

  -- Authorized super_admin ibcc.qmsportal@gmail.com at AAL1:
  -- On production (where this super_admin account is seeded), verify AAL1 exception succeeds.
  -- On clean staging/local replay (where this prod user is absent), verify unseeded UUID is rejected.
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub": "0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01", "role": "authenticated", "aal": "aal1", "iss": "https://cqihgaxxpyrhuxbdldhw.supabase.co/auth/v1"}',
    true
  );
  IF EXISTS (
    SELECT 1
    FROM auth.users u
    JOIN public.profiles p ON p.id = u.id
    JOIN public.global_user_roles gur ON gur.user_id = u.id
    WHERE u.id = '0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01'::uuid
      AND lower(u.email) = 'ibcc.qmsportal@gmail.com'
      AND u.deleted_at IS NULL
      AND (u.banned_until IS NULL OR u.banned_until <= now())
      AND p.is_active = true
      AND gur.role = 'super_admin'::public.global_role
  ) THEN
    IF NOT (SELECT private.is_aal_sufficient()) THEN
      RAISE EXCEPTION 'Configuration error: authorized admin ibcc.qmsportal@gmail.com rejected at AAL1';
    END IF;
  ELSE
    IF (SELECT private.is_aal_sufficient()) THEN
      RAISE EXCEPTION 'Security violation: unseeded admin UUID accepted at AAL1';
    END IF;
  END IF;

  -- Any authenticated user at AAL2 must still be accepted
  PERFORM set_config(
    'request.jwt.claims',
    '{"sub": "8bd35193-becf-4520-a14c-a855d50b96ae", "role": "authenticated", "aal": "aal2", "iss": "https://cqihgaxxpyrhuxbdldhw.supabase.co/auth/v1"}',
    true
  );
  IF NOT (SELECT private.is_aal_sufficient()) THEN
    RAISE EXCEPTION 'Configuration error: AAL2 session rejected';
  END IF;

  -- Reset claim config
  PERFORM set_config('request.jwt.claims', '', true);
END;
$$;

COMMIT;
