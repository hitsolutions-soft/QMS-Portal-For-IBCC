-- ============================================================================
-- Migration: 20261202000200_branch_activation_redemption_and_rate_limiting.sql
-- Description: Atomic single-use branch activation code redemption, durable
--              database-backed rate limiting, and collision-safe inst_live_
--              installation credential provisioning for QMS Universal.
-- ============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS private;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ============================================================================
-- 1. DURABLE ACTIVATION RATE LIMITING STORAGE & ATOMIC HELPERS
-- ============================================================================

CREATE TABLE IF NOT EXISTS private.activation_rate_limits (
  rate_key TEXT PRIMARY KEY CHECK (char_length(rate_key) BETWEEN 1 AND 128),
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_activation_rate_limits_window_cleanup
  ON private.activation_rate_limits (window_started_at)
  WHERE locked_until IS NULL;

-- Strictly private storage: zero direct client access
REVOKE ALL ON TABLE private.activation_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.activation_rate_limits TO service_role;

-- Bounded, non-blocking cleanup for expired unlocked rate-limit records
CREATE OR REPLACE FUNCTION private.cleanup_activation_rate_limits(
  p_limit INTEGER DEFAULT 100
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_safe_limit INTEGER := LEAST(GREATEST(coalesce(p_limit, 100), 1), 1000);
BEGIN
  WITH target AS (
    SELECT ctid
    FROM private.activation_rate_limits
    WHERE (locked_until IS NULL OR locked_until <= now())
      AND window_started_at < now() - INTERVAL '1 hour'
    LIMIT v_safe_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM private.activation_rate_limits rl
  USING target
  WHERE rl.ctid = target.ctid;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION private.cleanup_activation_rate_limits(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.cleanup_activation_rate_limits(INTEGER) TO service_role;

-- Atomic upsert rate-limit counter:
-- Policy default: 10 failed attempts within 300s -> 900s lockout.
-- Active lockout persists past window_started_at + window_seconds until locked_until expires.
CREATE OR REPLACE FUNCTION private.consume_activation_rate_limit_attempt(
  p_rate_key TEXT,
  p_max_attempts INTEGER DEFAULT 10,
  p_window_seconds INTEGER DEFAULT 300,
  p_lockout_seconds INTEGER DEFAULT 900
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key TEXT := left(trim(coalesce(p_rate_key, '')), 128);
  v_now TIMESTAMPTZ := clock_timestamp();
  v_attempt_count INTEGER := 0;
  v_window_started_at TIMESTAMPTZ;
  v_locked_until TIMESTAMPTZ;
  v_allowed BOOLEAN := false;
  v_retry_after INTEGER := 0;
BEGIN
  IF char_length(v_key) < 1 OR char_length(v_key) > 128 THEN
    RAISE EXCEPTION 'Invalid rate_key length (expected 1..128 characters).';
  END IF;
  IF p_max_attempts IS NULL OR p_max_attempts < 1 OR p_max_attempts > 100 THEN
    RAISE EXCEPTION 'Invalid p_max_attempts (expected 1..100).';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds < 10 OR p_window_seconds > 3600 THEN
    RAISE EXCEPTION 'Invalid p_window_seconds (expected 10..3600).';
  END IF;
  IF p_lockout_seconds IS NULL OR p_lockout_seconds < 60 OR p_lockout_seconds > 86400 THEN
    RAISE EXCEPTION 'Invalid p_lockout_seconds (expected 60..86400).';
  END IF;

  INSERT INTO private.activation_rate_limits AS rl (
    rate_key,
    attempt_count,
    window_started_at,
    locked_until,
    updated_at
  )
  VALUES (
    v_key,
    1,
    v_now,
    CASE
      WHEN p_max_attempts <= 1 THEN v_now + make_interval(secs => p_lockout_seconds)
      ELSE NULL
    END,
    v_now
  )
  ON CONFLICT (rate_key) DO UPDATE SET
    attempt_count = CASE
      -- 1. Active lockout always persists until locked_until expires
      WHEN rl.locked_until IS NOT NULL AND rl.locked_until > v_now THEN
        LEAST(rl.attempt_count + 1, p_max_attempts + 1)
      -- 2. Expired lockout or expired attempt window resets cleanly
      WHEN (rl.locked_until IS NOT NULL AND rl.locked_until <= v_now)
        OR (rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now) THEN
        1
      -- 3. Increment within active window
      ELSE
        rl.attempt_count + 1
    END,
    window_started_at = CASE
      WHEN rl.locked_until IS NOT NULL AND rl.locked_until > v_now THEN
        rl.window_started_at
      WHEN (rl.locked_until IS NOT NULL AND rl.locked_until <= v_now)
        OR (rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now) THEN
        v_now
      ELSE
        rl.window_started_at
    END,
    locked_until = CASE
      WHEN rl.locked_until IS NOT NULL AND rl.locked_until > v_now THEN
        rl.locked_until
      WHEN (rl.locked_until IS NOT NULL AND rl.locked_until <= v_now)
        OR (rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now) THEN
        CASE
          WHEN p_max_attempts <= 1 THEN v_now + make_interval(secs => p_lockout_seconds)
          ELSE NULL
        END
      WHEN rl.attempt_count + 1 >= p_max_attempts THEN
        v_now + make_interval(secs => p_lockout_seconds)
      ELSE
        NULL
    END,
    updated_at = v_now
  RETURNING attempt_count, window_started_at, locked_until
  INTO v_attempt_count, v_window_started_at, v_locked_until;

  v_allowed := (v_attempt_count <= p_max_attempts);

  IF NOT v_allowed AND v_locked_until IS NOT NULL AND v_locked_until > v_now THEN
    v_retry_after := GREATEST(1, ceil(extract(epoch FROM (v_locked_until - v_now)))::integer);
  END IF;

  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'attempt_count', v_attempt_count,
    'max_attempts', p_max_attempts,
    'window_started_at', v_window_started_at,
    'locked_until', v_locked_until,
    'retry_after_seconds', v_retry_after
  );
END;
$$;

REVOKE ALL ON FUNCTION private.consume_activation_rate_limit_attempt(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.consume_activation_rate_limit_attempt(TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

-- Revert only the single attempt added by a genuinely successful (HTTP 201) activation
-- so valid activations do not consume brute-force failure allowance while keeping
-- prior failed attempts intact.
CREATE OR REPLACE FUNCTION private.revert_activation_rate_limit_success(
  p_rate_key TEXT,
  p_max_attempts INTEGER DEFAULT 10
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key TEXT := left(trim(coalesce(p_rate_key, '')), 128);
  v_safe_max INTEGER := LEAST(GREATEST(coalesce(p_max_attempts, 10), 1), 100);
BEGIN
  IF char_length(v_key) = 0 THEN
    RETURN;
  END IF;

  UPDATE private.activation_rate_limits
  SET attempt_count = GREATEST(attempt_count - 1, 0),
      locked_until = CASE
        WHEN GREATEST(attempt_count - 1, 0) < v_safe_max THEN NULL
        ELSE locked_until
      END,
      updated_at = clock_timestamp()
  WHERE rate_key = v_key
    AND attempt_count <= v_safe_max
    AND (locked_until IS NULL OR attempt_count = v_safe_max);
END;
$$;

REVOKE ALL ON FUNCTION private.revert_activation_rate_limit_success(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.revert_activation_rate_limit_success(TEXT, INTEGER) TO service_role;

-- Service-role-only public wrapper for activation rate limiting
CREATE OR REPLACE FUNCTION public.check_activation_rate_limit(
  p_rate_key TEXT,
  p_max_attempts INTEGER DEFAULT 10,
  p_window_seconds INTEGER DEFAULT 300,
  p_lockout_seconds INTEGER DEFAULT 900
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_privileged_db_role BOOLEAN := (
    coalesce(auth.role(), '') NOT IN ('authenticated', 'anon')
    AND auth.uid() IS NULL
    AND coalesce(nullif(current_setting('role', true), ''), 'none') NOT IN ('authenticated', 'anon')
    AND (
      coalesce(auth.role(), '') = 'service_role'
      OR coalesce(nullif(current_setting('role', true), ''), '') = 'service_role'
      OR session_user = 'postgres'
    )
  );
BEGIN
  IF NOT v_is_privileged_db_role THEN
    RAISE EXCEPTION 'Permission denied: service_role required.';
  END IF;

  PERFORM private.cleanup_activation_rate_limits(50);

  RETURN private.consume_activation_rate_limit_attempt(
    p_rate_key,
    p_max_attempts,
    p_window_seconds,
    p_lockout_seconds
  );
END;
$$;

REVOKE ALL ON FUNCTION public.check_activation_rate_limit(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_activation_rate_limit(TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

-- ============================================================================
-- 2. ATOMIC, CONCURRENCY-SAFE ACTIVATION CODE REDEMPTION RPC
-- ============================================================================

CREATE OR REPLACE FUNCTION public.branch_activate_installation(
  p_activation_code TEXT,
  p_installation_code TEXT DEFAULT NULL,
  p_display_name TEXT DEFAULT NULL,
  p_hostname TEXT DEFAULT NULL,
  p_app_version TEXT DEFAULT NULL,
  p_local_branch_uuid TEXT DEFAULT NULL,
  p_client_ip TEXT DEFAULT NULL,
  p_rate_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_privileged_db_role BOOLEAN := (
    coalesce(auth.role(), '') NOT IN ('authenticated', 'anon')
    AND auth.uid() IS NULL
    AND coalesce(nullif(current_setting('role', true), ''), 'none') NOT IN ('authenticated', 'anon')
    AND (
      coalesce(auth.role(), '') = 'service_role'
      OR coalesce(nullif(current_setting('role', true), ''), '') = 'service_role'
      OR session_user = 'postgres'
    )
  );
  v_clean_ip TEXT := left(nullif(trim(coalesce(p_client_ip, '')), ''), 64);
  v_rate_key TEXT := left(coalesce(nullif(trim(coalesce(p_rate_key, '')), ''), 'ip:' || coalesce(v_clean_ip, 'unknown')), 128);
  v_rl_result JSONB;
  v_normalized_code TEXT := upper(regexp_replace(coalesce(p_activation_code, ''), '\s+', '', 'g'));
  v_code_hash TEXT;
  v_code_row RECORD;
  v_raw_install_code TEXT := lower(trim(coalesce(p_installation_code, '')));
  v_base_install_code TEXT;
  v_candidate_install_code TEXT;
  v_display_name TEXT;
  v_clean_hostname TEXT := left(nullif(trim(coalesce(p_hostname, '')), ''), 120);
  v_clean_app_version TEXT := left(nullif(trim(coalesce(p_app_version, '')), ''), 32);
  v_clean_local_branch_uuid TEXT := nullif(trim(coalesce(p_local_branch_uuid, '')), '');
  v_metadata JSONB;
  v_raw_api_key TEXT;
  v_key_prefix TEXT;
  v_key_hash TEXT;
  v_installation public.branch_installations;
  v_attempt INTEGER;
  v_inserted BOOLEAN := false;
BEGIN
  IF NOT v_is_privileged_db_role THEN
    RAISE EXCEPTION 'Permission denied: service_role required.';
  END IF;

  -- Structural validation of non-code metadata before consuming rate-limit budget
  IF v_raw_install_code <> '' AND v_raw_install_code !~ '^[a-z0-9_-]{3,64}$' THEN
    RETURN jsonb_build_object(
      'success', false,
      'status_code', 400,
      'code', 'QMS_INVALID_INSTALLATION_CODE',
      'error', 'Invalid installation_code format (expected 3-64 chars matching [a-z0-9_-]).'
    );
  END IF;

  IF v_clean_local_branch_uuid IS NOT NULL
     AND v_clean_local_branch_uuid !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RETURN jsonb_build_object(
      'success', false,
      'status_code', 400,
      'code', 'QMS_INVALID_LOCAL_BRANCH_UUID',
      'error', 'Invalid local_branch_uuid format (expected UUID).'
    );
  END IF;

  -- 1. Enforce durable activation rate limit BEFORE inspecting activation codes
  PERFORM private.cleanup_activation_rate_limits(50);
  v_rl_result := private.consume_activation_rate_limit_attempt(v_rate_key, 10, 300, 900);

  IF NOT coalesce((v_rl_result ->> 'allowed')::boolean, false) THEN
    RETURN jsonb_build_object(
      'success', false,
      'status_code', 429,
      'code', 'QMS_RATE_LIMITED',
      'error', 'Too many activation attempts. Try again later.',
      'retry_after_seconds', coalesce((v_rl_result ->> 'retry_after_seconds')::integer, 900)
    );
  END IF;

  -- 2. Validate canonical ACT-XXXXXXXX-XXXXXXXX format (rate-limited generic 401)
  IF v_normalized_code !~ '^ACT-[A-F0-9]{8}-[A-F0-9]{8}$' THEN
    RETURN jsonb_build_object(
      'success', false,
      'status_code', 401,
      'code', 'QMS_ACTIVATION_CODE_REJECTED',
      'error', 'Invalid or expired activation code.'
    );
  END IF;

  v_code_hash := encode(extensions.digest(convert_to(v_normalized_code, 'UTF8'), 'sha256'), 'hex');

  -- 3. Atomically lock activation code row to serialize concurrent redemption
  SELECT
    ac.id,
    ac.branch_id,
    ac.code_prefix,
    ac.status,
    ac.expires_at,
    b.code AS branch_code,
    b.name AS branch_name,
    b.status AS branch_status
  INTO v_code_row
  FROM public.branch_activation_codes ac
  JOIN public.branches b ON b.id = ac.branch_id
  WHERE ac.code_hash = v_code_hash
  FOR UPDATE OF ac;

  -- Generic 401 prevents code-state, expiration, or branch enumeration
  IF NOT FOUND OR v_code_row.status <> 'pending' OR v_code_row.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object(
      'success', false,
      'status_code', 401,
      'code', 'QMS_ACTIVATION_CODE_REJECTED',
      'error', 'Invalid or expired activation code.'
    );
  END IF;

  IF v_code_row.branch_status <> 'active'::public.branch_status THEN
    RETURN jsonb_build_object(
      'success', false,
      'status_code', 403,
      'code', 'QMS_BRANCH_INACTIVE',
      'error', 'Target branch is not active.'
    );
  END IF;

  -- 4. Prepare sanitized installation metadata & base installation code
  IF v_raw_install_code <> '' THEN
    v_base_install_code := v_raw_install_code;
  ELSE
    v_base_install_code := 'qms-' || substr(encode(extensions.gen_random_bytes(6), 'hex'), 1, 12);
  END IF;

  v_display_name := left(
    coalesce(nullif(trim(coalesce(p_display_name, '')), ''), v_clean_hostname, 'QMS Branch Server'),
    120
  );
  IF char_length(v_display_name) < 2 THEN
    v_display_name := 'QMS Branch Server';
  END IF;

  v_metadata := jsonb_strip_nulls(
    jsonb_build_object(
      'activated_via', 'branch-activate',
      'hostname', v_clean_hostname,
      'app_version', v_clean_app_version,
      'local_branch_uuid', v_clean_local_branch_uuid
    )
  );

  -- 5. Provision inst_live_ key and insert installation with collision retry loop.
  -- Activation code is ONLY marked 'used' AFTER this insert succeeds.
  FOR v_attempt IN 1..5 LOOP
    v_raw_api_key := 'inst_live_' || encode(extensions.gen_random_bytes(24), 'hex');
    v_key_prefix := left(v_raw_api_key, 16);
    v_key_hash := encode(extensions.digest(convert_to(v_raw_api_key, 'UTF8'), 'sha256'), 'hex');

    IF v_attempt = 1 THEN
      v_candidate_install_code := v_base_install_code;
    ELSE
      v_candidate_install_code := left(v_base_install_code, 55) || '-' || encode(extensions.gen_random_bytes(4), 'hex');
    END IF;

    BEGIN
      INSERT INTO public.branch_installations (
        branch_id,
        installation_code,
        display_name,
        status,
        api_key_prefix,
        api_key_hash,
        registered_by,
        registered_at,
        last_ip_address,
        metadata
      )
      VALUES (
        v_code_row.branch_id,
        v_candidate_install_code,
        v_display_name,
        'active'::public.branch_installation_status,
        v_key_prefix,
        v_key_hash,
        NULL,
        now(),
        v_clean_ip,
        v_metadata
      )
      RETURNING * INTO v_installation;

      v_inserted := true;
      EXIT;
    EXCEPTION
      WHEN unique_violation THEN
        v_inserted := false;
    END;
  END LOOP;

  IF NOT v_inserted THEN
    RAISE EXCEPTION 'Unable to provision unique branch installation credentials after 5 attempts.';
  END IF;

  -- 6. Transition activation code to used within the same transaction
  UPDATE public.branch_activation_codes
  SET status = 'used',
      used_at = now(),
      used_by_installation_id = v_installation.id
  WHERE id = v_code_row.id
    AND status = 'pending';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Activation code consumption conflict.';
  END IF;

  -- 7. Revert single rate-limit increment now that redemption succeeded
  PERFORM private.revert_activation_rate_limit_success(v_rate_key, 10);

  -- 8. Write immutable audit record (strictly zero secrets)
  INSERT INTO public.audit_logs (
    branch_id,
    actor_user_id,
    actor_type,
    action,
    resource_type,
    resource_id,
    outcome,
    metadata
  )
  VALUES (
    v_code_row.branch_id,
    NULL,
    'branch_device'::public.audit_actor_type,
    'branch_installation.activated_by_code',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_strip_nulls(
      jsonb_build_object(
        'installation_code', v_installation.installation_code,
        'display_name', v_installation.display_name,
        'api_key_prefix', v_installation.api_key_prefix,
        'code_prefix', v_code_row.code_prefix,
        'hostname', v_clean_hostname,
        'app_version', v_clean_app_version,
        'local_branch_uuid', v_clean_local_branch_uuid,
        'client_ip', v_clean_ip
      )
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'status_code', 201,
    'installation_id', v_installation.id,
    'branch_id', v_code_row.branch_id,
    'branch_code', v_code_row.branch_code,
    'branch_name', v_code_row.branch_name,
    'installation_code', v_installation.installation_code,
    'display_name', v_installation.display_name,
    'api_key', v_raw_api_key,
    'api_key_prefix', v_installation.api_key_prefix,
    'registered_at', v_installation.registered_at,
    'server_time', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.branch_activate_installation(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.branch_activate_installation(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

COMMIT;
