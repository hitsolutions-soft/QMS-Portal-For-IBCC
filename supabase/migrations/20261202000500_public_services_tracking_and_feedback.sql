-- ============================================================================
-- Migration: 20261202000500_public_services_tracking_and_feedback.sql
-- Description: QMS Public Services — Hardened Queue Tracking & Configurable
--              Bilingual Feedback (Pre-Deployment Security Remediated)
--   C-1: Durable PostgreSQL-backed rate limiting (private.public_rate_limits +
--        public.consume_public_rate_limit) and strict service_role-only EXECUTE
--        on all Edge-gated public_* RPCs (REVOKE FROM PUBLIC, anon, authenticated).
--   H-1: Authoritative server-side questionnaire schema & submission_rules
--        validation (required, enabled, rating/comments permissions, option
--        allowlists, ticketLinkWindowHours, requireTicketLink, requireCompletedTicket).
--   H-3: Active branch status, token revocation, and cross-branch token checks;
--        never persist an unmatched or cross-branch token hash.
--   H-4: Enforced QR tracking lifetime (default 4h), terminal ticket live-queue
--        suppression, and branch operational-day scoping for upcoming/waiting.
--   H-5: Enhanced international/spaced/hyphenated phone + CNIC + email PII
--        redaction and strict category/option key allowlisting.
--   H-6: Safe JSONB array/null/cast guards and exception-isolated questionnaire
--        projection inside ingest_branch_event_batch (zero INT4 overflow).
-- ============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS private;
GRANT USAGE ON SCHEMA private TO service_role;

-- Pre-flight ownership & BYPASSRLS assertion (Item 9):
-- SECURITY DEFINER public RPCs and ingest_branch_event_batch read/write FORCE RLS tables
-- (branch_feedback, branch_feedback_questionnaires, branch_current_tickets, branches).
DO $$
DECLARE
  v_runner_bypass BOOLEAN;
  v_runner_super BOOLEAN;
  v_tbl TEXT;
  v_owner TEXT;
  v_owner_bypass BOOLEAN;
  v_owner_super BOOLEAN;
BEGIN
  SELECT r.rolbypassrls, r.rolsuper
  INTO v_runner_bypass, v_runner_super
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF NOT (coalesce(v_runner_bypass, false) OR coalesce(v_runner_super, false)) THEN
    RAISE EXCEPTION 'ABORT: Migration role (%) lacks BYPASSRLS required for SECURITY DEFINER RPCs over FORCE RLS tables', current_user;
  END IF;

  FOREACH v_tbl IN ARRAY ARRAY['public.branches', 'public.branch_current_tickets', 'public.branch_feedback'] LOOP
    SELECT r.rolname, r.rolbypassrls, r.rolsuper
    INTO v_owner, v_owner_bypass, v_owner_super
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = v_tbl::regclass;

    IF NOT (coalesce(v_owner_bypass, false) OR coalesce(v_owner_super, false)) THEN
      RAISE EXCEPTION 'ABORT: Table % owner (%) lacks BYPASSRLS', v_tbl, v_owner;
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 1. Durable Public Rate Limiting Storage & Atomic RPC (C-1)
-- ============================================================================

CREATE TABLE IF NOT EXISTS private.public_rate_limits (
  rate_key TEXT PRIMARY KEY CHECK (char_length(rate_key) BETWEEN 1 AND 160),
  request_count INTEGER NOT NULL CHECK (request_count >= 0),
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_public_rate_limits_cleanup
  ON private.public_rate_limits (updated_at);

REVOKE ALL ON TABLE private.public_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.public_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION private.cleanup_public_rate_limits(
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
    FROM private.public_rate_limits
    WHERE (locked_until IS NULL OR locked_until <= now())
      AND updated_at < now() - INTERVAL '30 minutes'
    LIMIT v_safe_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM private.public_rate_limits rl
  USING target
  WHERE rl.ctid = target.ctid;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION private.cleanup_public_rate_limits(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.cleanup_public_rate_limits(INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.consume_public_rate_limit(
  p_bucket TEXT,
  p_subject TEXT,
  p_max_requests INTEGER DEFAULT 60,
  p_window_seconds INTEGER DEFAULT 60,
  p_lockout_seconds INTEGER DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bucket TEXT := lower(trim(coalesce(p_bucket, '')));
  v_subject TEXT := left(trim(coalesce(p_subject, '')), 120);
  v_rate_key TEXT;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_count INTEGER := 0;
  v_locked_until TIMESTAMPTZ;
  v_allowed BOOLEAN := false;
  v_retry_after INTEGER := 0;
BEGIN
  IF v_bucket NOT IN ('queue_track', 'feedback_config', 'feedback_validate', 'feedback_submit') THEN
    RAISE EXCEPTION 'Invalid rate-limit bucket.';
  END IF;
  IF char_length(v_subject) < 1 THEN
    RAISE EXCEPTION 'Invalid rate-limit subject.';
  END IF;
  IF p_max_requests IS NULL OR p_max_requests < 1 OR p_max_requests > 300 THEN
    RAISE EXCEPTION 'Invalid p_max_requests (expected 1..300).';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds < 10 OR p_window_seconds > 3600 THEN
    RAISE EXCEPTION 'Invalid p_window_seconds (expected 10..3600).';
  END IF;
  IF p_lockout_seconds IS NULL OR p_lockout_seconds < 10 OR p_lockout_seconds > 3600 THEN
    RAISE EXCEPTION 'Invalid p_lockout_seconds (expected 10..3600).';
  END IF;

  v_rate_key := left(v_bucket || ':' || v_subject, 160);

  -- Periodic bounded cleanup (~2% of requests) to prevent unbounded table growth
  IF random() < 0.02 THEN
    PERFORM private.cleanup_public_rate_limits(50);
  END IF;

  INSERT INTO private.public_rate_limits AS rl (
    rate_key,
    request_count,
    window_started_at,
    locked_until,
    updated_at
  ) VALUES (
    v_rate_key,
    1,
    v_now,
    NULL,
    v_now
  )
  ON CONFLICT (rate_key) DO UPDATE SET
    request_count = CASE
      WHEN rl.locked_until IS NOT NULL AND rl.locked_until > v_now THEN
        LEAST(rl.request_count + 1, p_max_requests + 1)
      WHEN (rl.locked_until IS NOT NULL AND rl.locked_until <= v_now)
        OR (rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now) THEN
        1
      ELSE
        rl.request_count + 1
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
        NULL
      WHEN rl.request_count + 1 > p_max_requests THEN
        v_now + make_interval(secs => p_lockout_seconds)
      ELSE
        NULL
    END,
    updated_at = v_now
  RETURNING request_count, locked_until
  INTO v_count, v_locked_until;

  v_allowed := (v_count <= p_max_requests) AND (v_locked_until IS NULL OR v_locked_until <= v_now);

  IF NOT v_allowed THEN
    v_retry_after := GREATEST(
      1,
      ceil(extract(epoch FROM (coalesce(v_locked_until, v_now + make_interval(secs => p_lockout_seconds)) - v_now)))::integer
    );
  END IF;

  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'request_count', v_count,
    'max_requests', p_max_requests,
    'retry_after_seconds', v_retry_after
  );
END;
$$;

REVOKE ALL ON FUNCTION public.consume_public_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_public_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

-- ============================================================================
-- 2. Private Security Helpers: PII Redaction, Safe Parsing & Default Questionnaire
-- ============================================================================

CREATE OR REPLACE FUNCTION private.redact_public_pii(
  p_text TEXT,
  p_max_length INTEGER DEFAULT 500
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_clean TEXT;
  v_cap INTEGER := LEAST(GREATEST(coalesce(p_max_length, 500), 10), 1000);
BEGIN
  IF p_text IS NULL THEN
    RETURN NULL;
  END IF;

  -- Strip non-NUL ASCII control characters (PG text forbids NUL; keep \t, \n, \r), trim, and bound length
  v_clean := regexp_replace(p_text, E'[\\x01-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]', '', 'g');
  v_clean := nullif(trim(substring(v_clean FROM 1 FOR v_cap)), '');
  IF v_clean IS NULL THEN
    RETURN NULL;
  END IF;

  -- Redact Pakistani CNIC (12345-1234567-1)
  v_clean := regexp_replace(v_clean, '\y\d{5}-\d{7}-\d\y', '[REDACTED]', 'g');
  -- Redact email addresses
  v_clean := regexp_replace(v_clean, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}', '[REDACTED]', 'g');
  -- Redact international, spaced, parenthesized, and hyphenated phone numbers (9..15 digits)
  v_clean := regexp_replace(v_clean, '(?:\+?\(?\d[\s().-]*){9,15}', '[REDACTED]', 'g');
  -- Redact bare digit sequences of 9..15 digits
  v_clean := regexp_replace(v_clean, '\y\d{9,15}\y', '[REDACTED]', 'g');

  RETURN left(v_clean, v_cap);
END;
$$;

REVOKE ALL ON FUNCTION private.redact_public_pii(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.redact_public_pii(TEXT, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION private.safe_parse_bool(
  p_raw TEXT,
  p_fallback BOOLEAN DEFAULT false
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_val TEXT := lower(trim(coalesce(p_raw, '')));
BEGIN
  IF v_val = 'true' THEN
    RETURN true;
  ELSIF v_val = 'false' THEN
    RETURN false;
  END IF;
  RETURN coalesce(p_fallback, false);
END;
$$;

REVOKE ALL ON FUNCTION private.safe_parse_bool(TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.safe_parse_bool(TEXT, BOOLEAN) TO service_role;

CREATE OR REPLACE FUNCTION private.safe_parse_timestamptz(
  p_raw TEXT,
  p_fallback TIMESTAMPTZ
)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
  IF p_raw IS NULL OR trim(p_raw) = '' THEN
    RETURN p_fallback;
  END IF;
  RETURN trim(p_raw)::timestamptz;
EXCEPTION WHEN others THEN
  RETURN p_fallback;
END;
$$;

REVOKE ALL ON FUNCTION private.safe_parse_timestamptz(TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.safe_parse_timestamptz(TEXT, TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION private.get_qr_token_lifetime_hours()
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw TEXT;
BEGIN
  SELECT value
  INTO v_raw
  FROM private.system_settings
  WHERE key = 'qr_token_lifetime_hours'
  LIMIT 1;

  IF v_raw IS NOT NULL AND trim(v_raw) ~ '^[0-9]{1,3}$' THEN
    RETURN LEAST(72, GREATEST(1, trim(v_raw)::integer));
  END IF;
  -- Matches documented SystemSettings QR Public Token Lifetime (4 Hours)
  RETURN 4;
EXCEPTION WHEN undefined_table THEN
  RETURN 4;
END;
$$;

REVOKE ALL ON FUNCTION private.get_qr_token_lifetime_hours() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.get_qr_token_lifetime_hours() TO service_role;

CREATE OR REPLACE FUNCTION private.default_public_feedback_questionnaire()
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'code', 'default-service-feedback',
    'version_number', 1,
    'default_language', 'en',
    'supported_languages', jsonb_build_array('en', 'ur'),
    'title', jsonb_build_object(
      'en', 'Service Experience Feedback',
      'ur', 'سروس کے تجربے کے بارے میں رائے'
    ),
    'description', jsonb_build_object(
      'en', 'Help us improve our service quality by sharing your quick feedback.',
      'ur', 'اپنی قیمتی رائے دے کر ہماری خدمات کو بہتر بنانے میں مدد کریں۔'
    ),
    'welcome_text', jsonb_build_object(
      'en', 'How was your experience today?',
      'ur', 'آج آپ کا تجربہ کیسا رہا؟'
    ),
    'thank_you_text', jsonb_build_object(
      'en', 'Thank you for your valuable feedback!',
      'ur', 'آپ کی قیمتی رائے کا شکریہ!'
    ),
    'submission_rules', jsonb_build_object(
      'allowAnonymous', true,
      'requireTicketLink', false,
      'allowMultiplePerTicket', false,
      'ticketLinkWindowHours', 24,
      'requireCompletedTicket', false,
      'complaintScoreThreshold', 40
    ),
    'questions', jsonb_build_array(
      jsonb_build_object(
        'question_key', 'overall_experience',
        'question_type', 'emoji',
        'display_order', 1,
        'is_required', true,
        'is_enabled', true,
        'is_primary_score', true,
        'is_complaint_trigger', true,
        'label', jsonb_build_object('en', 'How satisfied are you with our overall service?', 'ur', 'آپ ہماری مجموعی سروس سے کتنے مطمئن ہیں؟'),
        'help_text', jsonb_build_object('en', 'Tap an expression to rate your experience', 'ur', 'اپنے تجربے کی درجہ بندی کے لیے انتخاب کریں'),
        'config', jsonb_build_object('scale', 5, 'complaintThreshold', 2)
      ),
      jsonb_build_object(
        'question_key', 'staff_courtesy',
        'question_type', 'rating',
        'display_order', 2,
        'is_required', true,
        'is_enabled', true,
        'is_primary_score', false,
        'is_complaint_trigger', true,
        'label', jsonb_build_object('en', 'Staff courtesy and helpfulness', 'ur', 'عملے کا رویہ اور تعاون'),
        'help_text', jsonb_build_object('en', 'Rate from 1 to 5 stars', 'ur', '1 سے 5 ستاروں تک درجہ دیں'),
        'config', jsonb_build_object('maxStars', 5, 'complaintThreshold', 2)
      ),
      jsonb_build_object(
        'question_key', 'waiting_time_fair',
        'question_type', 'yes_no',
        'display_order', 3,
        'is_required', false,
        'is_enabled', true,
        'is_primary_score', false,
        'is_complaint_trigger', false,
        'label', jsonb_build_object('en', 'Was your waiting time reasonable?', 'ur', 'کیا انتظار کا وقت مناسب تھا؟'),
        'help_text', '{}'::jsonb,
        'config', jsonb_build_object(
          'positiveValue', true,
          'yesLabel', jsonb_build_object('en', 'Yes', 'ur', 'جی ہاں'),
          'noLabel', jsonb_build_object('en', 'No', 'ur', 'نہیں')
        )
      ),
      jsonb_build_object(
        'question_key', 'improvement_areas',
        'question_type', 'checkbox',
        'display_order', 4,
        'is_required', false,
        'is_enabled', true,
        'is_primary_score', false,
        'is_complaint_trigger', false,
        'label', jsonb_build_object('en', 'Which areas could we improve?', 'ur', 'کن شعبوں میں بہتری کی گنجائش ہے؟'),
        'help_text', jsonb_build_object('en', 'Select all that apply', 'ur', 'متعلقہ نکات منتخب کریں'),
        'config', jsonb_build_object(
          'options', jsonb_build_array(
            jsonb_build_object('key', 'waiting_time', 'labels', jsonb_build_object('en', 'Waiting Time', 'ur', 'انتظار کا وقت'), 'isComplaintTrigger', true),
            jsonb_build_object('key', 'staff_behavior', 'labels', jsonb_build_object('en', 'Staff Behavior', 'ur', 'عملے کا رویہ'), 'isComplaintTrigger', true),
            jsonb_build_object('key', 'service_quality', 'labels', jsonb_build_object('en', 'Service Quality', 'ur', 'خدمات کا معیار')),
            jsonb_build_object('key', 'facilities', 'labels', jsonb_build_object('en', 'Cleanliness & Facilities', 'ur', 'صفائی اور سہولیات')),
            jsonb_build_object('key', 'information_clarity', 'labels', jsonb_build_object('en', 'Guidance & Signage', 'ur', 'رہنمائی اور معلومات'))
          )
        )
      ),
      jsonb_build_object(
        'question_key', 'comments',
        'question_type', 'free_text',
        'display_order', 5,
        'is_required', false,
        'is_enabled', true,
        'is_primary_score', false,
        'is_complaint_trigger', false,
        'label', jsonb_build_object('en', 'Additional comments or suggestions (optional)', 'ur', 'مزید تبصرے یا تجاویز (اختیاری)'),
        'help_text', jsonb_build_object('en', 'Please do not include personal phone numbers or ID numbers', 'ur', 'براہ کرم اپنا فون نمبر یا شناختی کارڈ نمبر نہ لکھیں'),
        'config', jsonb_build_object('maxLength', 500, 'isComplaintField', true)
      )
    )
  );
$$;

REVOKE ALL ON FUNCTION private.default_public_feedback_questionnaire() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.default_public_feedback_questionnaire() TO service_role;

-- ============================================================================
-- 3. Branch Feedback Questionnaires Projection Table (Read Model)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.branch_feedback_questionnaires (
  branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  questionnaire_id UUID NOT NULL,
  code TEXT NOT NULL CHECK (char_length(code) BETWEEN 1 AND 120),
  version_number INTEGER NOT NULL DEFAULT 1 CHECK (version_number >= 1),
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'archived')),
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  default_language TEXT NOT NULL DEFAULT 'en' CHECK (char_length(default_language) <= 16),
  supported_languages TEXT[] NOT NULL DEFAULT ARRAY['en', 'ur']::text[],
  title JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(title) = 'object'),
  description JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(description) = 'object'),
  welcome_text JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(welcome_text) = 'object'),
  thank_you_text JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(thank_you_text) = 'object'),
  submission_rules JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(submission_rules) = 'object'),
  questions JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(questions) = 'array'),
  channels TEXT[] NOT NULL DEFAULT ARRAY['qr', 'dispenser']::text[],
  published_at TIMESTAMPTZ,
  aggregate_sequence BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, questionnaire_id)
);

CREATE INDEX IF NOT EXISTS idx_branch_feedback_questionnaires_active
  ON public.branch_feedback_questionnaires (branch_id, is_active, is_default DESC, published_at DESC);

CREATE INDEX IF NOT EXISTS idx_branch_feedback_questionnaires_code
  ON public.branch_feedback_questionnaires (branch_id, lower(code));

ALTER TABLE public.branch_feedback_questionnaires ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_feedback_questionnaires FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS branch_feedback_questionnaires_require_aal ON public.branch_feedback_questionnaires;
CREATE POLICY branch_feedback_questionnaires_require_aal
  ON public.branch_feedback_questionnaires
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT private.is_aal_sufficient()));

DROP POLICY IF EXISTS branch_feedback_questionnaires_read_authorized_scope ON public.branch_feedback_questionnaires;
CREATE POLICY branch_feedback_questionnaires_read_authorized_scope
  ON public.branch_feedback_questionnaires
  FOR SELECT
  TO authenticated
  USING (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_auditor'::public.global_role))
    OR (SELECT private.is_active_branch_member(branch_id))
  );

REVOKE ALL ON public.branch_feedback_questionnaires FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.branch_feedback_questionnaires TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.branch_feedback_questionnaires TO service_role;

-- Safe backfill of published questionnaires already stored in public.ingested_events (H-6)
INSERT INTO public.branch_feedback_questionnaires (
  branch_id,
  questionnaire_id,
  code,
  version_number,
  status,
  is_default,
  is_active,
  default_language,
  supported_languages,
  title,
  description,
  welcome_text,
  thank_you_text,
  submission_rules,
  questions,
  channels,
  published_at,
  aggregate_sequence,
  updated_at
)
SELECT DISTINCT ON (ie.branch_id, ie.aggregate_id)
  ie.branch_id,
  ie.aggregate_id,
  left(coalesce(nullif(trim(ie.payload -> 'questionnaire' ->> 'code'), ''), 'questionnaire-' || left(ie.aggregate_id::text, 8)), 120),
  CASE
    WHEN trim(coalesce(ie.payload -> 'version' ->> 'version_number', '')) ~ '^[0-9]{1,9}$'
      THEN greatest(1, trim(ie.payload -> 'version' ->> 'version_number')::integer)
    WHEN ie.aggregate_sequence BETWEEN 1 AND 2147483647
      THEN ie.aggregate_sequence::integer
    ELSE 1
  END,
  CASE
    WHEN lower(trim(coalesce(ie.payload -> 'version' ->> 'status', 'published'))) = 'archived' THEN 'archived'
    ELSE 'published'
  END,
  CASE
    WHEN lower(trim(coalesce(ie.payload -> 'questionnaire' ->> 'is_default', ''))) IN ('true', 'false')
      THEN (ie.payload -> 'questionnaire' ->> 'is_default')::boolean
    ELSE false
  END,
  CASE
    WHEN lower(trim(coalesce(ie.payload -> 'questionnaire' ->> 'is_active', ''))) IN ('true', 'false')
      THEN (ie.payload -> 'questionnaire' ->> 'is_active')::boolean
    ELSE true
  END,
  left(coalesce(nullif(trim(ie.payload -> 'questionnaire' ->> 'default_language'), ''), 'en'), 16),
  CASE
    WHEN jsonb_typeof(ie.payload -> 'questionnaire' -> 'supported_languages') = 'array'
      AND jsonb_array_length(ie.payload -> 'questionnaire' -> 'supported_languages') > 0
      THEN ARRAY(SELECT left(trim(x), 16) FROM jsonb_array_elements_text(ie.payload -> 'questionnaire' -> 'supported_languages') AS x WHERE trim(x) <> '')
    ELSE ARRAY['en', 'ur']::text[]
  END,
  CASE
    WHEN jsonb_typeof(ie.payload -> 'version' -> 'title') = 'object' AND ie.payload -> 'version' -> 'title' <> '{}'::jsonb
      THEN ie.payload -> 'version' -> 'title'
    WHEN jsonb_typeof(ie.payload -> 'questionnaire' -> 'title') = 'object'
      THEN ie.payload -> 'questionnaire' -> 'title'
    ELSE '{}'::jsonb
  END,
  CASE WHEN jsonb_typeof(ie.payload -> 'questionnaire' -> 'description') = 'object' THEN ie.payload -> 'questionnaire' -> 'description' ELSE '{}'::jsonb END,
  CASE WHEN jsonb_typeof(ie.payload -> 'version' -> 'welcome_text') = 'object' THEN ie.payload -> 'version' -> 'welcome_text' ELSE '{}'::jsonb END,
  CASE WHEN jsonb_typeof(ie.payload -> 'version' -> 'thank_you_text') = 'object' THEN ie.payload -> 'version' -> 'thank_you_text' ELSE '{}'::jsonb END,
  CASE WHEN jsonb_typeof(ie.payload -> 'version' -> 'submission_rules') = 'object' THEN ie.payload -> 'version' -> 'submission_rules' ELSE '{}'::jsonb END,
  CASE
    WHEN jsonb_typeof(ie.payload -> 'questions') = 'array' AND jsonb_array_length(ie.payload -> 'questions') > 0
      THEN ie.payload -> 'questions'
    WHEN jsonb_typeof(ie.payload -> 'version' -> 'schema_snapshot' -> 'questions') = 'array'
      THEN ie.payload -> 'version' -> 'schema_snapshot' -> 'questions'
    ELSE '[]'::jsonb
  END,
  CASE
    WHEN jsonb_typeof(ie.payload -> 'questionnaire' -> 'channels') = 'array'
      AND jsonb_array_length(ie.payload -> 'questionnaire' -> 'channels') > 0
      THEN ARRAY(SELECT left(trim(x), 32) FROM jsonb_array_elements_text(ie.payload -> 'questionnaire' -> 'channels') AS x WHERE trim(x) <> '')
    ELSE ARRAY['qr', 'dispenser']::text[]
  END,
  private.safe_parse_timestamptz(ie.payload -> 'version' ->> 'published_at', ie.occurred_at),
  ie.aggregate_sequence,
  now()
FROM public.ingested_events ie
WHERE ie.aggregate_type = 'feedback_questionnaire'
  AND ie.event_type = 'feedback.questionnaire_published'
ORDER BY ie.branch_id, ie.aggregate_id, ie.aggregate_sequence DESC, ie.occurred_at DESC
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

-- ============================================================================
-- 4. Extend public.branch_feedback Additively for Configurable Questionnaires
-- ============================================================================

ALTER TABLE public.branch_feedback
  ALTER COLUMN rating DROP NOT NULL;

ALTER TABLE public.branch_feedback
  DROP CONSTRAINT IF EXISTS branch_feedback_rating_check;

ALTER TABLE public.branch_feedback
  ADD CONSTRAINT branch_feedback_rating_check
  CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5));

ALTER TABLE public.branch_feedback
  DROP CONSTRAINT IF EXISTS branch_feedback_channel_check;

ALTER TABLE public.branch_feedback
  ADD CONSTRAINT branch_feedback_channel_check
  CHECK (
    channel IN (
      'dispenser',
      'dispenser_kiosk',
      'tablet_kiosk',
      'counter_tablet',
      'mobile_qr',
      'web_portal',
      'public_web',
      'branch_desk'
    )
  );

ALTER TABLE public.branch_feedback
  ADD COLUMN IF NOT EXISTS questionnaire_id UUID,
  ADD COLUMN IF NOT EXISTS questionnaire_code TEXT,
  ADD COLUMN IF NOT EXISTS questionnaire_version INTEGER,
  ADD COLUMN IF NOT EXISTS language TEXT DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS answers JSONB,
  ADD COLUMN IF NOT EXISTS overall_score NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS is_complaint BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS complaint_reasons TEXT[] NOT NULL DEFAULT '{}';

-- ============================================================================
-- 5. Extend public.ingest_branch_event_batch with Safe Questionnaire Projection (H-6)
-- ============================================================================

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

      -- Ticket Aggregate projection
      ELSIF v_aggregate_type = 'ticket' THEN
        v_summary_date := (v_occurred_at AT TIME ZONE 'Asia/Karachi')::date;
        v_qr_hash := v_payload ->> 'qr_token_hash';

        IF v_event_type = 'ticket.created' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            coalesce(v_payload ->> 'ticket_number', 'UNKNOWN'),
            coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
              '00000000-0000-0000-0000-000000000000'::uuid
            ),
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
            counter_id = coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'counter_id')::uuid ELSE NULL END,
              counter_id
            ),
            call_count = CASE
              WHEN trim(coalesce(v_payload ->> 'call_count', '')) ~ '^[0-9]{1,6}$' THEN (v_payload ->> 'call_count')::int
              ELSE call_count + 1
            END,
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
            counter_id = coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'counter_id')::uuid ELSE NULL END,
              counter_id
            ),
            served_at = v_occurred_at,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id
            AND ticket_id = v_aggregate_id
            AND aggregate_sequence <= v_aggregate_sequence;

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
          SET status = 'skipped', aggregate_sequence = v_aggregate_sequence, updated_at = now()
          WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id AND aggregate_sequence <= v_aggregate_sequence;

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
          SET status = 'held', aggregate_sequence = v_aggregate_sequence, updated_at = now()
          WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.resumed' THEN
          UPDATE public.branch_current_tickets
          SET status = 'waiting', aggregate_sequence = v_aggregate_sequence, updated_at = now()
          WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.transferred' THEN
          UPDATE public.branch_current_tickets
          SET
            status = 'waiting',
            department_id = coalesce(
              CASE WHEN trim(coalesce(v_payload ->> 'to_department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'to_department_id')::uuid ELSE NULL END,
              CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
              department_id
            ),
            counter_id = NULL,
            aggregate_sequence = v_aggregate_sequence,
            updated_at = now()
          WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.cancelled' THEN
          UPDATE public.branch_current_tickets
          SET status = 'cancelled', aggregate_sequence = v_aggregate_sequence, updated_at = now()
          WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id AND aggregate_sequence <= v_aggregate_sequence;

        ELSIF v_event_type = 'ticket.cleared_pending' THEN
          UPDATE public.branch_current_tickets
          SET status = 'cleared', aggregate_sequence = v_aggregate_sequence, updated_at = now()
          WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id AND aggregate_sequence <= v_aggregate_sequence;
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

-- ============================================================================
-- 6. Head Office Feedback Analytics (Preserve AAL/RBAC + Safe Nullable Ratings)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_analytics_feedback_summary(
  p_branch_id UUID DEFAULT NULL,
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_start_date DATE := coalesce(p_start_date, (now() AT TIME ZONE 'Asia/Karachi')::date - INTERVAL '30 days');
  v_end_date DATE := coalesce(p_end_date, (now() AT TIME ZONE 'Asia/Karachi')::date);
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
  v_is_ho BOOLEAN := false;
  v_total INTEGER := 0;
  v_avg_rating NUMERIC := 0;
  v_csat_percentage NUMERIC := 0;
  v_nps_score NUMERIC := 0;
  v_stars_5 INTEGER := 0;
  v_stars_4 INTEGER := 0;
  v_stars_3 INTEGER := 0;
  v_stars_2 INTEGER := 0;
  v_stars_1 INTEGER := 0;
  v_cat_service INTEGER := 0;
  v_cat_wait INTEGER := 0;
  v_cat_staff INTEGER := 0;
  v_cat_facilities INTEGER := 0;
  v_cat_overall INTEGER := 0;
  v_daily_trend JSONB := '[]'::jsonb;
BEGIN
  IF NOT v_is_privileged_db_role THEN
    IF NOT (SELECT private.is_aal_sufficient()) THEN
      RAISE EXCEPTION 'Sufficient MFA / AAL verification is required.';
    END IF;

    v_is_ho := (
      (SELECT private.has_global_role('super_admin'::public.global_role))
      OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
      OR (SELECT private.has_global_role('head_office_auditor'::public.global_role))
    );

    IF p_branch_id IS NOT NULL AND NOT v_is_ho AND NOT (SELECT private.is_active_branch_member(p_branch_id)) THEN
      RAISE EXCEPTION 'Permission denied: Not authorized for the requested branch.';
    END IF;
  END IF;

  SELECT
    count(*),
    coalesce(round(avg(rating)::numeric, 1), 0),
    coalesce(round((count(*) FILTER (WHERE rating >= 4) * 100.0 / NULLIF(count(rating), 0))::numeric, 1), 0),
    coalesce(round((
      (count(*) FILTER (WHERE rating IN (4, 5)) - count(*) FILTER (WHERE rating IN (1, 2))) * 100.0 / NULLIF(count(rating), 0)
    )::numeric, 0), 0),
    count(*) FILTER (WHERE rating = 5),
    count(*) FILTER (WHERE rating = 4),
    count(*) FILTER (WHERE rating = 3),
    count(*) FILTER (WHERE rating = 2),
    count(*) FILTER (WHERE rating = 1),
    count(*) FILTER (WHERE 'service_quality' = ANY(categories)),
    count(*) FILTER (WHERE 'waiting_time' = ANY(categories)),
    count(*) FILTER (WHERE 'staff_behavior' = ANY(categories)),
    count(*) FILTER (WHERE 'facilities' = ANY(categories)),
    count(*) FILTER (WHERE 'overall_experience' = ANY(categories))
  INTO
    v_total, v_avg_rating, v_csat_percentage, v_nps_score,
    v_stars_5, v_stars_4, v_stars_3, v_stars_2, v_stars_1,
    v_cat_service, v_cat_wait, v_cat_staff, v_cat_facilities, v_cat_overall
  FROM public.branch_feedback bf
  WHERE (p_branch_id IS NULL OR bf.branch_id = p_branch_id)
    AND (bf.submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date
    AND (
      v_is_privileged_db_role
      OR v_is_ho
      OR (SELECT private.is_active_branch_member(bf.branch_id))
    );

  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'date', d.sub_date,
      'total_feedback', d.day_count,
      'avg_rating', coalesce(round(d.day_avg::numeric, 1), 0)
    ) ORDER BY d.sub_date ASC
  ), '[]'::jsonb)
  INTO v_daily_trend
  FROM (
    SELECT
      (bf.submitted_at AT TIME ZONE 'Asia/Karachi')::date AS sub_date,
      count(*) AS day_count,
      avg(bf.rating) AS day_avg
    FROM public.branch_feedback bf
    WHERE (p_branch_id IS NULL OR bf.branch_id = p_branch_id)
      AND (bf.submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date
      AND (
        v_is_privileged_db_role
        OR v_is_ho
        OR (SELECT private.is_active_branch_member(bf.branch_id))
      )
    GROUP BY (bf.submitted_at AT TIME ZONE 'Asia/Karachi')::date
  ) d;

  RETURN jsonb_build_object(
    'total_responses', v_total,
    'average_rating', v_avg_rating,
    'csat_percentage', v_csat_percentage,
    'nps_score', v_nps_score,
    'rating_breakdown', jsonb_build_object(
      'stars_5', v_stars_5, 'stars_4', v_stars_4, 'stars_3', v_stars_3,
      'stars_2', v_stars_2, 'stars_1', v_stars_1
    ),
    'category_breakdown', jsonb_build_object(
      'service_quality', v_cat_service, 'waiting_time', v_cat_wait,
      'staff_behavior', v_cat_staff, 'facilities', v_cat_facilities,
      'overall_experience', v_cat_overall
    ),
    'daily_trend', v_daily_trend,
    'date_range', jsonb_build_object('start_date', v_start_date, 'end_date', v_end_date),
    'generation_time', now()
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_analytics_feedback_list(
  p_branch_id UUID DEFAULT NULL,
  p_dept_id UUID DEFAULT NULL,
  p_rating INTEGER DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_start_date DATE DEFAULT NULL,
  p_end_date DATE DEFAULT NULL,
  p_search TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 50,
  p_offset INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_start_date DATE := coalesce(p_start_date, (now() AT TIME ZONE 'Asia/Karachi')::date - INTERVAL '30 days');
  v_end_date DATE := coalesce(p_end_date, (now() AT TIME ZONE 'Asia/Karachi')::date);
  v_limit INTEGER := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_offset INTEGER := greatest(coalesce(p_offset, 0), 0);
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
  v_is_ho BOOLEAN := false;
  v_total_records BIGINT := 0;
  v_rows JSONB := '[]'::jsonb;
BEGIN
  IF NOT v_is_privileged_db_role THEN
    IF NOT (SELECT private.is_aal_sufficient()) THEN
      RAISE EXCEPTION 'Sufficient MFA / AAL verification is required.';
    END IF;

    v_is_ho := (
      (SELECT private.has_global_role('super_admin'::public.global_role))
      OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
      OR (SELECT private.has_global_role('head_office_auditor'::public.global_role))
    );

    IF p_branch_id IS NOT NULL AND NOT v_is_ho AND NOT (SELECT private.is_active_branch_member(p_branch_id)) THEN
      RAISE EXCEPTION 'Permission denied: Not authorized for the requested branch.';
    END IF;
  END IF;

  SELECT count(*)
  INTO v_total_records
  FROM public.branch_feedback f
  WHERE (p_branch_id IS NULL OR f.branch_id = p_branch_id)
    AND (p_dept_id IS NULL OR f.department_id = p_dept_id)
    AND (p_rating IS NULL OR f.rating = p_rating)
    AND (p_category IS NULL OR p_category = ANY(f.categories))
    AND (f.submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date
    AND (p_search IS NULL OR p_search = '' OR f.ticket_number_snapshot ILIKE '%' || p_search || '%' OR f.comments ILIKE '%' || p_search || '%')
    AND (
      v_is_privileged_db_role
      OR v_is_ho
      OR (SELECT private.is_active_branch_member(f.branch_id))
    );

  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'id', f.id,
      'branch_id', f.branch_id,
      'branch_name', coalesce(b.name, 'Branch'),
      'branch_code', coalesce(b.code, 'BRANCH'),
      'department_id', f.department_id,
      'department_name', coalesce(d.name, 'General Service'),
      'ticket_number', f.ticket_number_snapshot,
      'rating', f.rating,
      'categories', f.categories,
      'comments', f.comments,
      'channel', f.channel,
      'questionnaire_code', f.questionnaire_code,
      'language', f.language,
      'overall_score', f.overall_score,
      'is_complaint', f.is_complaint,
      'submitted_at', f.submitted_at
    ) ORDER BY f.submitted_at DESC
  ), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT f.*
    FROM public.branch_feedback f
    WHERE (p_branch_id IS NULL OR f.branch_id = p_branch_id)
      AND (p_dept_id IS NULL OR f.department_id = p_dept_id)
      AND (p_rating IS NULL OR f.rating = p_rating)
      AND (p_category IS NULL OR p_category = ANY(f.categories))
      AND (f.submitted_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN v_start_date AND v_end_date
      AND (p_search IS NULL OR p_search = '' OR f.ticket_number_snapshot ILIKE '%' || p_search || '%' OR f.comments ILIKE '%' || p_search || '%')
      AND (
        v_is_privileged_db_role
        OR v_is_ho
        OR (SELECT private.is_active_branch_member(f.branch_id))
      )
    ORDER BY f.submitted_at DESC
    LIMIT v_limit
    OFFSET v_offset
  ) f
  LEFT JOIN public.branches b ON b.id = f.branch_id
  LEFT JOIN public.branch_departments d ON d.branch_id = f.branch_id AND d.department_id = f.department_id;

  RETURN jsonb_build_object(
    'total_records', v_total_records,
    'records', v_rows,
    'limit', v_limit,
    'offset', v_offset
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_analytics_feedback_summary(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_analytics_feedback_summary(uuid, date, date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_analytics_feedback_list(uuid, uuid, integer, text, date, date, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_analytics_feedback_list(uuid, uuid, integer, text, date, date, text, integer, integer) TO authenticated, service_role;

-- ============================================================================
-- 7. Hardened Public Queue Tracking RPC (C-1, H-3, H-4 — service_role ONLY)
-- ============================================================================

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
  v_counter_number INTEGER := NULL;
  v_counter_name TEXT := NULL;
  v_tz TEXT;
  v_branch_today DATE;
  v_ttl_hours INTEGER := private.get_qr_token_lifetime_hours();
  v_is_terminal BOOLEAN := false;
  v_serving_ticket TEXT := NULL;
  v_upcoming_tickets JSONB := '[]'::jsonb;
  v_waiting_ahead INTEGER := 0;
  v_avg_service_sec NUMERIC := 180;
  v_est_wait_minutes INTEGER := 0;
  v_feedback_submitted BOOLEAN := false;
  v_telemetry RECORD;
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) <> 64 OR lower(trim(p_token_hash)) !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('found', false, 'error', 'Invalid tracking token format.');
  END IF;

  v_hash := lower(trim(p_token_hash));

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
    t.qr_token_created_at,
    t.qr_token_revoked_at,
    t.updated_at
  INTO v_ticket
  FROM public.branch_current_tickets t
  WHERE t.qr_token_hash = v_hash;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'error', 'Ticket not found or tracking token has expired.');
  END IF;

  -- H-3: Reject revoked tokens
  IF v_ticket.qr_token_revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('found', false, 'error', 'This queue tracking token has been revoked by administration.');
  END IF;

  -- H-3: Require active branch status AND qr_tracking_enabled
  SELECT name, code, status, timezone, coalesce(qr_tracking_enabled, true) AS qr_tracking_enabled
  INTO v_branch
  FROM public.branches
  WHERE id = v_ticket.branch_id;

  IF NOT FOUND OR v_branch.status <> 'active' THEN
    RETURN jsonb_build_object('found', false, 'error', 'Public online queue tracking is currently unavailable for this branch.');
  END IF;

  IF NOT coalesce(v_branch.qr_tracking_enabled, true) THEN
    RETURN jsonb_build_object('found', false, 'error', 'Public online queue tracking is currently disabled for this branch.');
  END IF;

  -- H-4: Enforce configured QR tracking lifetime (default 4 hours)
  IF coalesce(v_ticket.qr_token_created_at, v_ticket.issued_at) < now() - make_interval(hours => v_ttl_hours) THEN
    RETURN jsonb_build_object('found', false, 'error', 'Ticket not found or tracking token has expired.');
  END IF;

  v_tz := coalesce(nullif(trim(v_branch.timezone), ''), 'Asia/Karachi');
  v_branch_today := (now() AT TIME ZONE v_tz)::date;
  v_is_terminal := lower(coalesce(v_ticket.status, '')) IN ('completed', 'cancelled', 'skipped', 'cleared');

  SELECT name, code, prefix
  INTO v_department
  FROM public.branch_departments
  WHERE branch_id = v_ticket.branch_id AND department_id = v_ticket.department_id;

  -- Counter details only for non-terminal called/serving tickets (initialized scalars prevent SQLSTATE 55000)
  IF NOT v_is_terminal AND v_ticket.counter_id IS NOT NULL THEN
    SELECT counter_number, counter_name
    INTO v_counter_number, v_counter_name
    FROM public.branch_current_counters
    WHERE branch_id = v_ticket.branch_id AND counter_id = v_ticket.counter_id;
  END IF;

  -- H-4: Suppress live queue data for terminal tickets; scope active queues strictly to branch operational day
  IF NOT v_is_terminal THEN
    SELECT current_ticket_number
    INTO v_serving_ticket
    FROM public.branch_current_counters
    WHERE branch_id = v_ticket.branch_id
      AND department_id = v_ticket.department_id
      AND current_ticket_number IS NOT NULL
      AND (last_seen_at AT TIME ZONE v_tz)::date = v_branch_today
    ORDER BY last_seen_at DESC
    LIMIT 1;

    IF v_serving_ticket IS NULL THEN
      SELECT ticket_number
      INTO v_serving_ticket
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status IN ('serving', 'called')
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
      ORDER BY coalesce(served_at, called_at, updated_at) DESC
      LIMIT 1;
    END IF;

    SELECT coalesce(jsonb_agg(u.ticket_number), '[]'::jsonb)
    INTO v_upcoming_tickets
    FROM (
      SELECT ticket_number
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
      ORDER BY
        CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END ASC,
        issued_at ASC
      LIMIT 5
    ) u;

    IF v_ticket.status = 'waiting' THEN
      SELECT count(*)
      INTO v_waiting_ahead
      FROM public.branch_current_tickets
      WHERE branch_id = v_ticket.branch_id
        AND department_id = v_ticket.department_id
        AND status = 'waiting'
        AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today
        AND (
          (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            < CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
          )
          OR (
            CASE WHEN lower(coalesce(priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            = CASE WHEN lower(coalesce(v_ticket.priority, 'normal')) IN ('urgent', 'vip', 'priority', 'high') THEN 0 ELSE 1 END
            AND issued_at < v_ticket.issued_at
          )
        );

      SELECT coalesce(avg_service_duration_seconds, 180)
      INTO v_avg_service_sec
      FROM public.branch_daily_summaries
      WHERE branch_id = v_ticket.branch_id
      ORDER BY summary_date DESC
      LIMIT 1;

      v_avg_service_sec := coalesce(v_avg_service_sec, 180);
      v_est_wait_minutes := round((v_waiting_ahead * v_avg_service_sec) / 60.0);
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.branch_feedback
    WHERE branch_id = v_ticket.branch_id
      AND qr_token_hash = v_hash
  ) INTO v_feedback_submitted;

  SELECT last_heartbeat_at, last_ingested_at, status
  INTO v_telemetry
  FROM public.branch_installation_telemetry
  WHERE branch_id = v_ticket.branch_id
  ORDER BY last_heartbeat_at DESC NULLS LAST
  LIMIT 1;

  RETURN jsonb_build_object(
    'found', true,
    'ticket_number', v_ticket.ticket_number,
    'status', v_ticket.status,
    'priority', v_ticket.priority,
    'branch_name', coalesce(v_branch.name, 'Regional Office'),
    'branch_code', coalesce(v_branch.code, 'BRANCH'),
    'city', NULL,
    'department_name', coalesce(v_department.name, 'General Service'),
    'department_code', coalesce(v_department.code, 'DEP'),
    'counter_number', v_counter_number,
    'counter_name', v_counter_name,
    'currently_serving_ticket', v_serving_ticket,
    'upcoming_tickets', v_upcoming_tickets,
    'queue_position', CASE WHEN v_ticket.status = 'waiting' THEN v_waiting_ahead + 1 ELSE 0 END,
    'waiting_ahead', v_waiting_ahead,
    'estimated_wait_minutes', v_est_wait_minutes,
    'issued_at', v_ticket.issued_at,
    'called_at', v_ticket.called_at,
    'served_at', v_ticket.served_at,
    'completed_at', v_ticket.completed_at,
    'last_updated_at', v_ticket.updated_at,
    'last_sync_at', v_telemetry.last_ingested_at,
    'branch_is_connected', coalesce(v_telemetry.status = 'active' AND v_telemetry.last_heartbeat_at >= now() - interval '5 minutes', false),
    'qr_tracking_enabled', true,
    'feedback_submitted', v_feedback_submitted,
    'server_time', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_track_ticket_by_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_track_ticket_by_token(TEXT) TO service_role;

-- ============================================================================
-- 8. Public Active Branches RPC (C-1 — service_role ONLY, Zero UUIDs)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_list_active_branches()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_branches JSONB := '[]'::jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'branch_code', b.code,
      'branch_name', b.name
    ) ORDER BY b.name ASC
  ), '[]'::jsonb)
  INTO v_branches
  FROM public.branches b
  WHERE b.status = 'active';

  RETURN jsonb_build_object(
    'branches', v_branches,
    'server_time', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_list_active_branches() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_list_active_branches() TO service_role;

-- ============================================================================
-- 9. Public Configurable Bilingual Questionnaire RPC (C-1 — service_role ONLY)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_get_branch_feedback_questionnaire(
  p_branch_ref TEXT,
  p_questionnaire_code TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ref TEXT := trim(coalesce(p_branch_ref, ''));
  v_q_code TEXT := lower(trim(coalesce(p_questionnaire_code, '')));
  v_branch RECORD;
  v_q RECORD;
  v_has_q BOOLEAN := false;
  v_sanitized_questions JSONB := '[]'::jsonb;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF v_ref = '' THEN
    RETURN jsonb_build_object('found', false, 'error', 'Branch selection is required.');
  END IF;

  SELECT id, code, name, status
  INTO v_branch
  FROM public.branches
  WHERE status = 'active'
    AND (
      upper(code) = upper(v_ref)
      OR (v_ref ~ v_uuid_regex AND id = v_ref::uuid)
    )
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'error', 'Selected branch is not available.');
  END IF;

  IF v_q_code <> '' THEN
    SELECT *
    INTO v_q
    FROM public.branch_feedback_questionnaires
    WHERE branch_id = v_branch.id
      AND is_active = true
      AND status = 'published'
      AND lower(code) = v_q_code
    ORDER BY version_number DESC
    LIMIT 1;
    v_has_q := FOUND;
  END IF;

  IF NOT v_has_q THEN
    SELECT *
    INTO v_q
    FROM public.branch_feedback_questionnaires
    WHERE branch_id = v_branch.id
      AND is_active = true
      AND status = 'published'
    ORDER BY is_default DESC, published_at DESC NULLS LAST, version_number DESC
    LIMIT 1;
    v_has_q := FOUND;
  END IF;

  IF v_has_q THEN
    SELECT coalesce(jsonb_agg(
      jsonb_build_object(
        'question_key', coalesce(q ->> 'question_key', q ->> 'questionKey'),
        'question_type', coalesce(q ->> 'question_type', q ->> 'questionType', 'rating'),
        'display_order', CASE
          WHEN trim(coalesce(q ->> 'display_order', q ->> 'displayOrder', '')) ~ '^[0-9]{1,5}$'
            THEN trim(coalesce(q ->> 'display_order', q ->> 'displayOrder'))::integer
          ELSE 0
        END,
        'is_required', private.safe_parse_bool(coalesce(q ->> 'is_required', q ->> 'isRequired'), false),
        'is_enabled', private.safe_parse_bool(coalesce(q ->> 'is_enabled', q ->> 'isEnabled'), true),
        'is_primary_score', private.safe_parse_bool(coalesce(q ->> 'is_primary_score', q ->> 'isPrimaryScore'), false),
        'is_complaint_trigger', private.safe_parse_bool(coalesce(q ->> 'is_complaint_trigger', q ->> 'isComplaintTrigger'), false),
        'label', coalesce(q -> 'label', '{}'::jsonb),
        'help_text', coalesce(q -> 'help_text', q -> 'helpText', '{}'::jsonb),
        'config', coalesce(q -> 'config', '{}'::jsonb)
      )
      ORDER BY CASE
        WHEN trim(coalesce(q ->> 'display_order', q ->> 'displayOrder', '')) ~ '^[0-9]{1,5}$'
          THEN trim(coalesce(q ->> 'display_order', q ->> 'displayOrder'))::integer
        ELSE 0
      END ASC
    ), '[]'::jsonb)
    INTO v_sanitized_questions
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_q.questions) = 'array' THEN v_q.questions ELSE '[]'::jsonb END) AS q
    WHERE private.safe_parse_bool(coalesce(q ->> 'is_enabled', q ->> 'isEnabled'), true) = true;

    RETURN jsonb_build_object(
      'found', true,
      'source', 'branch_synced',
      'branch_code', v_branch.code,
      'branch_name', v_branch.name,
      'questionnaire', jsonb_build_object(
        'code', v_q.code,
        'version_number', v_q.version_number,
        'default_language', v_q.default_language,
        'supported_languages', to_jsonb(v_q.supported_languages),
        'title', v_q.title,
        'description', v_q.description,
        'welcome_text', v_q.welcome_text,
        'thank_you_text', v_q.thank_you_text,
        'submission_rules', v_q.submission_rules,
        'questions', v_sanitized_questions
      ),
      'server_time', now()
    );
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'source', 'default_bilingual',
    'branch_code', v_branch.code,
    'branch_name', v_branch.name,
    'questionnaire', private.default_public_feedback_questionnaire(),
    'server_time', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_get_branch_feedback_questionnaire(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_get_branch_feedback_questionnaire(TEXT, TEXT) TO service_role;

-- ============================================================================
-- 10. Public Queue Number Validation RPC (C-1, H-1, H-3 — service_role ONLY)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_validate_branch_ticket(
  p_branch_ref TEXT,
  p_ticket_number TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ref TEXT := trim(coalesce(p_branch_ref, ''));
  v_ticket_num TEXT := upper(trim(coalesce(p_ticket_number, '')));
  v_branch RECORD;
  v_q_rules JSONB := '{}'::jsonb;
  v_window_hours INTEGER := 24;
  v_require_completed BOOLEAN := false;
  v_ticket RECORD;
  v_dept_name TEXT;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF v_ref = '' THEN
    RETURN jsonb_build_object('valid', false, 'message', 'Please select a branch first.');
  END IF;

  IF v_ticket_num = '' OR char_length(v_ticket_num) > 30 THEN
    RETURN jsonb_build_object('valid', false, 'message', 'Enter a valid queue number.');
  END IF;

  SELECT id, code, name, timezone
  INTO v_branch
  FROM public.branches
  WHERE status = 'active'
    AND (
      upper(code) = upper(v_ref)
      OR (v_ref ~ v_uuid_regex AND id = v_ref::uuid)
    )
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'message', 'Selected branch is not active.');
  END IF;

  -- Load configured ticketLinkWindowHours & requireCompletedTicket from active questionnaire
  SELECT submission_rules
  INTO v_q_rules
  FROM public.branch_feedback_questionnaires
  WHERE branch_id = v_branch.id
    AND is_active = true
    AND status = 'published'
  ORDER BY is_default DESC, published_at DESC NULLS LAST, version_number DESC
  LIMIT 1;

  IF v_q_rules IS NULL THEN
    v_q_rules := private.default_public_feedback_questionnaire() -> 'submission_rules';
  END IF;

  IF trim(coalesce(v_q_rules ->> 'ticketLinkWindowHours', '')) ~ '^[0-9]{1,3}$' THEN
    v_window_hours := LEAST(168, GREATEST(1, trim(v_q_rules ->> 'ticketLinkWindowHours')::integer));
  END IF;
  v_require_completed := private.safe_parse_bool(v_q_rules ->> 'requireCompletedTicket', false);

  SELECT t.ticket_number, t.department_id, t.status, t.issued_at
  INTO v_ticket
  FROM public.branch_current_tickets t
  WHERE t.branch_id = v_branch.id
    AND upper(trim(t.ticket_number)) = v_ticket_num
    AND t.issued_at >= now() - make_interval(hours => v_window_hours)
  ORDER BY t.issued_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'valid', false,
      'message', 'Queue number was not found for the selected branch within the active feedback window.'
    );
  END IF;

  IF v_require_completed AND lower(coalesce(v_ticket.status, '')) <> 'completed' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'message', 'Feedback for this branch can only be linked to a completed queue ticket.'
    );
  END IF;

  SELECT d.name
  INTO v_dept_name
  FROM public.branch_departments d
  WHERE d.branch_id = v_branch.id AND d.department_id = v_ticket.department_id;

  RETURN jsonb_build_object(
    'valid', true,
    'ticket_number', v_ticket.ticket_number,
    'department_name', coalesce(v_dept_name, 'General Service'),
    'message', 'Queue number verified for ' || v_branch.name || '.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_validate_branch_ticket(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_validate_branch_ticket(TEXT, TEXT) TO service_role;

-- ============================================================================
-- 11. Hardened Public Branch Feedback Submission RPC (C-1, H-1, H-3, H-5)
--     Enforces full server-side questionnaire schema, submission_rules,
--     active branch, token ownership/revocation, and strict PII/option guards.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_submit_branch_feedback(
  p_branch_ref TEXT,
  p_ticket_number TEXT DEFAULT NULL,
  p_token_hash TEXT DEFAULT NULL,
  p_questionnaire_code TEXT DEFAULT NULL,
  p_questionnaire_version INTEGER DEFAULT NULL,
  p_language TEXT DEFAULT 'en',
  p_answers JSONB DEFAULT '[]'::jsonb,
  p_rating INTEGER DEFAULT NULL,
  p_categories TEXT[] DEFAULT '{}',
  p_comments TEXT DEFAULT NULL,
  p_channel TEXT DEFAULT 'public_web',
  p_idempotency_key UUID DEFAULT NULL,
  p_client_ip TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ref TEXT := trim(coalesce(p_branch_ref, ''));
  v_ticket_num TEXT := upper(trim(coalesce(p_ticket_number, '')));
  v_lang TEXT := lower(trim(coalesce(p_language, 'en')));
  v_channel TEXT := lower(trim(coalesce(p_channel, 'public_web')));
  v_key UUID := coalesce(p_idempotency_key, gen_random_uuid());
  v_branch RECORD;
  v_ticket RECORD;
  v_token_ticket RECORD;
  v_q_row RECORD;
  v_default_q JSONB := private.default_public_feedback_questionnaire();
  v_active_questions JSONB;
  v_rules JSONB;
  v_questionnaire_id UUID := NULL;
  v_questionnaire_code TEXT := 'default-service-feedback';
  v_questionnaire_version INTEGER := 1;
  v_thank_you JSONB := v_default_q -> 'thank_you_text';
  v_allow_multiple BOOLEAN := false;
  v_require_ticket_link BOOLEAN := false;
  v_require_completed BOOLEAN := false;
  v_ticket_window_hours INTEGER := 24;
  v_ttl_hours INTEGER := private.get_qr_token_lifetime_hours();
  v_rating_enabled BOOLEAN := false;
  v_comments_enabled BOOLEAN := false;
  v_ticket_id UUID := NULL;
  v_dept_id UUID := NULL;
  v_ticket_snapshot TEXT := NULL;
  v_hash CHAR(64) := NULL;
  v_derived_rating INTEGER := NULL;
  v_overall_score NUMERIC(5,2) := NULL;
  v_is_complaint BOOLEAN := false;
  v_complaint_reasons TEXT[] := '{}';
  v_categories TEXT[] := '{}';
  v_allowed_cat_keys TEXT[] := ARRAY['overall_experience', 'service_quality', 'waiting_time', 'staff_behavior', 'facilities']::text[];
  v_sanitized_comments TEXT := NULL;
  v_sanitized_answers JSONB := '[]'::jsonb;
  v_answered_keys TEXT[] := '{}';
  v_ans JSONB;
  v_q_def JSONB;
  v_ans_key TEXT;
  v_ans_type TEXT;
  v_def_type TEXT;
  v_ans_text TEXT;
  v_ans_num NUMERIC;
  v_ans_bool BOOLEAN;
  v_ans_opts JSONB;
  v_opt_val TEXT;
  v_allowed_opts TEXT[];
  v_max_stars INTEGER;
  v_scale_min NUMERIC;
  v_scale_max NUMERIC;
  v_max_text_len INTEGER;
  v_req_key TEXT;
  v_cat_item TEXT;
  v_score_sum NUMERIC := 0;
  v_score_count INTEGER := 0;
  v_star_sum NUMERIC := 0;
  v_star_count INTEGER := 0;
  v_ref_code TEXT;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_slug_regex CONSTANT TEXT := '^[a-z][a-z0-9_-]{1,63}$';
BEGIN
  IF v_ref = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'BRANCH_REQUIRED', 'error', 'Please select an active branch.');
  END IF;

  -- H-3: Require active branch
  SELECT id, code, name, timezone
  INTO v_branch
  FROM public.branches
  WHERE status = 'active'
    AND (
      upper(code) = upper(v_ref)
      OR (v_ref ~ v_uuid_regex AND id = v_ref::uuid)
    )
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_BRANCH', 'error', 'Selected branch was not found or is inactive.');
  END IF;

  IF v_lang NOT IN ('en', 'ur') THEN
    v_lang := 'en';
  END IF;

  IF v_channel NOT IN ('public_web', 'mobile_qr', 'web_portal', 'dispenser_kiosk') THEN
    v_channel := 'public_web';
  END IF;

  -- Resolve authoritative published questionnaire for this branch (or default bilingual)
  SELECT *
  INTO v_q_row
  FROM public.branch_feedback_questionnaires
  WHERE branch_id = v_branch.id
    AND is_active = true
    AND status = 'published'
    AND (p_questionnaire_code IS NULL OR trim(p_questionnaire_code) = '' OR lower(code) = lower(trim(p_questionnaire_code)))
  ORDER BY is_default DESC, published_at DESC NULLS LAST, version_number DESC
  LIMIT 1;

  IF FOUND THEN
    v_questionnaire_id := v_q_row.questionnaire_id;
    v_questionnaire_code := v_q_row.code;
    v_questionnaire_version := v_q_row.version_number;
    IF jsonb_typeof(v_q_row.thank_you_text) = 'object' AND v_q_row.thank_you_text <> '{}'::jsonb THEN
      v_thank_you := v_q_row.thank_you_text;
    END IF;
    v_rules := coalesce(v_q_row.submission_rules, '{}'::jsonb);
    v_active_questions := coalesce(v_q_row.questions, '[]'::jsonb);
  ELSE
    v_questionnaire_code := coalesce(nullif(trim(p_questionnaire_code), ''), 'default-service-feedback');
    v_questionnaire_version := greatest(1, coalesce(p_questionnaire_version, 1));
    v_rules := v_default_q -> 'submission_rules';
    v_active_questions := v_default_q -> 'questions';
  END IF;

  -- Extract submission_rules (H-1, MEDIUM-2 safe boolean parsing)
  v_allow_multiple := private.safe_parse_bool(v_rules ->> 'allowMultiplePerTicket', false);
  v_require_ticket_link := private.safe_parse_bool(v_rules ->> 'requireTicketLink', false);
  v_require_completed := private.safe_parse_bool(v_rules ->> 'requireCompletedTicket', false);
  IF trim(coalesce(v_rules ->> 'ticketLinkWindowHours', '')) ~ '^[0-9]{1,3}$' THEN
    v_ticket_window_hours := LEAST(168, GREATEST(1, trim(v_rules ->> 'ticketLinkWindowHours')::integer));
  END IF;

  -- Determine enabled rating/comments permissions & allowed option keys from active questionnaire (H-1, H-5)
  SELECT
    EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_active_questions) q
      WHERE private.safe_parse_bool(coalesce(q ->> 'is_enabled', q ->> 'isEnabled'), true) = true
        AND lower(coalesce(q ->> 'question_type', q ->> 'questionType', '')) IN ('rating', 'emoji', 'numeric_scale')
    ),
    EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_active_questions) q
      WHERE private.safe_parse_bool(coalesce(q ->> 'is_enabled', q ->> 'isEnabled'), true) = true
        AND lower(coalesce(q ->> 'question_type', q ->> 'questionType', '')) = 'free_text'
    )
  INTO v_rating_enabled, v_comments_enabled;

  SELECT coalesce(
    array_cat(
      v_allowed_cat_keys,
      array_agg(DISTINCT lower(trim(opt ->> 'key'))) FILTER (WHERE trim(coalesce(opt ->> 'key', '')) ~ v_slug_regex)
    ),
    v_allowed_cat_keys
  )
  INTO v_allowed_cat_keys
  FROM jsonb_array_elements(v_active_questions) q,
       jsonb_array_elements(
         CASE WHEN jsonb_typeof(q -> 'config' -> 'options') = 'array' THEN q -> 'config' -> 'options' ELSE '[]'::jsonb END
       ) opt
  WHERE private.safe_parse_bool(coalesce(q ->> 'is_enabled', q ->> 'isEnabled'), true) = true;

  -- H-1: Reject disabled top-level rating or comments
  IF p_rating IS NOT NULL AND NOT v_rating_enabled THEN
    RETURN jsonb_build_object('success', false, 'code', 'RATING_DISABLED', 'error', 'Ratings are not enabled for this questionnaire.');
  END IF;

  IF p_comments IS NOT NULL AND trim(p_comments) <> '' AND NOT v_comments_enabled THEN
    RETURN jsonb_build_object('success', false, 'code', 'COMMENTS_DISABLED', 'error', 'Comments are not enabled for this questionnaire.');
  END IF;

  -- H-3: Strict token ownership, revocation, and TTL validation (never persist unmatched/cross-branch hash)
  IF p_token_hash IS NOT NULL AND trim(p_token_hash) <> '' THEN
    IF length(trim(p_token_hash)) <> 64 OR lower(trim(p_token_hash)) !~ '^[0-9a-f]{64}$' THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_TRACKING_TOKEN', 'error', 'Invalid tracking token.');
    END IF;

    v_hash := lower(trim(p_token_hash));
    SELECT branch_id, ticket_id, ticket_number, department_id, status, issued_at, qr_token_created_at, qr_token_revoked_at
    INTO v_token_ticket
    FROM public.branch_current_tickets
    WHERE qr_token_hash = v_hash
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_TRACKING_TOKEN', 'error', 'Tracking token was not found or has expired.');
    END IF;

    IF v_token_ticket.qr_token_revoked_at IS NOT NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'TOKEN_REVOKED', 'error', 'This tracking token has been revoked.');
    END IF;

    IF v_token_ticket.branch_id <> v_branch.id THEN
      RETURN jsonb_build_object('success', false, 'code', 'CROSS_BRANCH_TOKEN', 'error', 'Tracking token does not belong to the selected branch.');
    END IF;

    IF coalesce(v_token_ticket.qr_token_created_at, v_token_ticket.issued_at) < now() - make_interval(hours => GREATEST(v_ttl_hours, v_ticket_window_hours)) THEN
      RETURN jsonb_build_object('success', false, 'code', 'TOKEN_EXPIRED', 'error', 'This tracking token has expired.');
    END IF;

    IF v_require_completed AND lower(coalesce(v_token_ticket.status, '')) <> 'completed' THEN
      RETURN jsonb_build_object('success', false, 'code', 'TICKET_NOT_COMPLETED', 'error', 'Feedback can only be submitted after your ticket is completed.');
    END IF;

    v_ticket_id := v_token_ticket.ticket_id;
    v_dept_id := v_token_ticket.department_id;
    v_ticket_snapshot := v_token_ticket.ticket_number;
  END IF;

  -- H-1 & H-3: Optional queue number validation against selected branch & ticketLinkWindowHours
  IF v_ticket_num <> '' THEN
    IF char_length(v_ticket_num) > 30 THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_QUEUE_NUMBER', 'error', 'Queue number format is invalid.');
    END IF;

    SELECT t.ticket_id, t.ticket_number, t.department_id, t.status
    INTO v_ticket
    FROM public.branch_current_tickets t
    WHERE t.branch_id = v_branch.id
      AND upper(trim(t.ticket_number)) = v_ticket_num
      AND t.issued_at >= now() - make_interval(hours => v_ticket_window_hours)
    ORDER BY t.issued_at DESC
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'INVALID_QUEUE_NUMBER',
        'error', 'The entered queue number does not match a recent ticket at the selected branch. Please verify it or leave the queue number empty.'
      );
    END IF;

    IF v_require_completed AND lower(coalesce(v_ticket.status, '')) <> 'completed' THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'TICKET_NOT_COMPLETED',
        'error', 'Feedback can only be linked after your queue ticket service is completed.'
      );
    END IF;

    IF v_ticket_id IS NOT NULL AND v_ticket_id <> v_ticket.ticket_id THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'TICKET_TOKEN_MISMATCH',
        'error', 'Entered queue number does not match the provided tracking token.'
      );
    END IF;

    v_ticket_id := v_ticket.ticket_id;
    v_dept_id := v_ticket.department_id;
    v_ticket_snapshot := v_ticket.ticket_number;
  END IF;

  -- H-1: Enforce submission_rules.requireTicketLink
  IF v_require_ticket_link AND v_ticket_id IS NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'TICKET_LINK_REQUIRED',
      'error', 'A valid queue number is required for this branch feedback questionnaire.'
    );
  END IF;

  -- Prevent duplicate submission for the same ticket when allowMultiplePerTicket is false
  IF v_ticket_id IS NOT NULL AND NOT v_allow_multiple AND EXISTS (
    SELECT 1 FROM public.branch_feedback
    WHERE branch_id = v_branch.id
      AND ticket_id = v_ticket_id
      AND coalesce(questionnaire_code, 'default-service-feedback') = v_questionnaire_code
      AND idempotency_key <> v_key
  ) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'DUPLICATE_TICKET_FEEDBACK',
      'error', 'Feedback has already been submitted for this queue number.'
    );
  END IF;

  -- H-1 & H-5: Strictly validate every answer against the active questionnaire schema
  IF p_answers IS NOT NULL THEN
    IF jsonb_typeof(p_answers) <> 'array' THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_ANSWERS', 'error', 'Answers payload must be an array.');
    END IF;

    FOR v_ans IN SELECT value FROM jsonb_array_elements(p_answers) AS value LOOP
      IF jsonb_typeof(v_ans) <> 'object' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_ANSWERS', 'error', 'Each answer entry must be an object.');
      END IF;

      v_ans_key := lower(trim(coalesce(v_ans ->> 'question_key', '')));
      v_ans_type := lower(trim(coalesce(v_ans ->> 'question_type', '')));

      IF v_ans_key = '' OR v_ans_key !~ v_slug_regex THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_QUESTION_KEY', 'error', 'Invalid question key supplied.');
      END IF;

      -- Find matching ENABLED question in authoritative questionnaire
      SELECT q
      INTO v_q_def
      FROM jsonb_array_elements(v_active_questions) AS q
      WHERE lower(trim(coalesce(q ->> 'question_key', q ->> 'questionKey', ''))) = v_ans_key
        AND private.safe_parse_bool(coalesce(q ->> 'is_enabled', q ->> 'isEnabled'), true) = true
      LIMIT 1;

      IF v_q_def IS NULL THEN
        RETURN jsonb_build_object(
          'success', false,
          'code', 'INVALID_QUESTION_KEY',
          'error', 'Question "' || v_ans_key || '" is not enabled in the active questionnaire.'
        );
      END IF;

      v_def_type := lower(trim(coalesce(v_q_def ->> 'question_type', v_q_def ->> 'questionType', '')));
      IF v_ans_type <> '' AND v_ans_type <> v_def_type THEN
        RETURN jsonb_build_object(
          'success', false,
          'code', 'INVALID_QUESTION_TYPE',
          'error', 'Question type mismatch for "' || v_ans_key || '".'
        );
      END IF;
      v_ans_type := v_def_type;

      v_ans_text := NULL;
      v_ans_num := NULL;
      v_ans_bool := NULL;
      v_ans_opts := NULL;

      IF v_ans_type IN ('rating', 'emoji') THEN
        v_max_stars := LEAST(5, GREATEST(3, coalesce(
          CASE WHEN trim(coalesce(v_q_def -> 'config' ->> 'maxStars', v_q_def -> 'config' ->> 'scale', '')) ~ '^[0-9]+$'
            THEN trim(coalesce(v_q_def -> 'config' ->> 'maxStars', v_q_def -> 'config' ->> 'scale'))::integer
            ELSE 5 END,
          5
        )));
        IF trim(coalesce(v_ans ->> 'numeric_value', '')) !~ '^[0-9]+$' THEN
          RETURN jsonb_build_object('success', false, 'code', 'INVALID_ANSWER_VALUE', 'error', 'Invalid rating value for "' || v_ans_key || '".');
        END IF;
        v_ans_num := (v_ans ->> 'numeric_value')::numeric;
        IF v_ans_num < 1 OR v_ans_num > v_max_stars THEN
          RETURN jsonb_build_object('success', false, 'code', 'INVALID_ANSWER_VALUE', 'error', 'Rating out of allowed range for "' || v_ans_key || '".');
        END IF;
        v_star_sum := v_star_sum + v_ans_num;
        v_star_count := v_star_count + 1;
        v_score_sum := v_score_sum + ((v_ans_num / v_max_stars::numeric) * 100.0);
        v_score_count := v_score_count + 1;
        IF v_ans_num <= 2 THEN
          v_is_complaint := true;
          v_complaint_reasons := array_append(v_complaint_reasons, v_ans_key);
        END IF;
        v_answered_keys := array_append(v_answered_keys, v_ans_key);

      ELSIF v_ans_type = 'numeric_scale' THEN
        v_scale_min := coalesce(CASE WHEN trim(coalesce(v_q_def -> 'config' ->> 'min', '')) ~ '^[0-9]+$' THEN (v_q_def -> 'config' ->> 'min')::numeric ELSE 0 END, 0);
        v_scale_max := coalesce(CASE WHEN trim(coalesce(v_q_def -> 'config' ->> 'max', '')) ~ '^[0-9]+$' THEN (v_q_def -> 'config' ->> 'max')::numeric ELSE 10 END, 10);
        IF trim(coalesce(v_ans ->> 'numeric_value', '')) !~ '^[0-9]+(\.[0-9]+)?$' THEN
          RETURN jsonb_build_object('success', false, 'code', 'INVALID_ANSWER_VALUE', 'error', 'Invalid scale value for "' || v_ans_key || '".');
        END IF;
        v_ans_num := (v_ans ->> 'numeric_value')::numeric;
        IF v_ans_num < v_scale_min OR v_ans_num > v_scale_max THEN
          RETURN jsonb_build_object('success', false, 'code', 'INVALID_ANSWER_VALUE', 'error', 'Scale value out of range for "' || v_ans_key || '".');
        END IF;
        v_score_sum := v_score_sum + (((v_ans_num - v_scale_min) / NULLIF(v_scale_max - v_scale_min, 0)) * 100.0);
        v_score_count := v_score_count + 1;
        v_star_sum := v_star_sum + GREATEST(1, LEAST(5, round((((v_ans_num - v_scale_min) / NULLIF(v_scale_max - v_scale_min, 0)) * 4.0) + 1.0)::int));
        v_star_count := v_star_count + 1;
        IF v_ans_num <= (v_scale_min + ((v_scale_max - v_scale_min) * 0.4)) THEN
          v_is_complaint := true;
          v_complaint_reasons := array_append(v_complaint_reasons, v_ans_key);
        END IF;
        v_answered_keys := array_append(v_answered_keys, v_ans_key);

      ELSIF v_ans_type = 'yes_no' THEN
        IF lower(trim(coalesce(v_ans ->> 'boolean_value', ''))) NOT IN ('true', 'false') THEN
          RETURN jsonb_build_object('success', false, 'code', 'INVALID_ANSWER_VALUE', 'error', 'Invalid yes/no value for "' || v_ans_key || '".');
        END IF;
        v_ans_bool := (v_ans ->> 'boolean_value')::boolean;
        v_score_sum := v_score_sum + CASE WHEN v_ans_bool THEN 100.0 ELSE 0.0 END;
        v_score_count := v_score_count + 1;
        IF NOT v_ans_bool THEN
          v_complaint_reasons := array_append(v_complaint_reasons, v_ans_key);
        END IF;
        v_answered_keys := array_append(v_answered_keys, v_ans_key);

      ELSIF v_ans_type IN ('multiple_choice', 'checkbox') THEN
        IF jsonb_typeof(v_ans -> 'option_values') <> 'array' THEN
          RETURN jsonb_build_object('success', false, 'code', 'INVALID_OPTION_VALUE', 'error', 'Options must be provided as an array for "' || v_ans_key || '".');
        END IF;
        IF v_ans_type = 'multiple_choice' AND jsonb_array_length(v_ans -> 'option_values') > 1 THEN
          RETURN jsonb_build_object('success', false, 'code', 'INVALID_OPTION_VALUE', 'error', 'Only one option may be selected for "' || v_ans_key || '".');
        END IF;

        SELECT coalesce(array_agg(lower(trim(o ->> 'key'))), '{}'::text[])
        INTO v_allowed_opts
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(v_q_def -> 'config' -> 'options') = 'array' THEN v_q_def -> 'config' -> 'options' ELSE '[]'::jsonb END
        ) AS o
        WHERE trim(coalesce(o ->> 'key', '')) <> '';

        v_ans_opts := '[]'::jsonb;
        FOR v_opt_val IN SELECT lower(trim(x)) FROM jsonb_array_elements_text(v_ans -> 'option_values') AS x LOOP
          IF v_opt_val = '' OR v_opt_val !~ v_slug_regex OR NOT (v_opt_val = ANY(v_allowed_opts)) THEN
            RETURN jsonb_build_object(
              'success', false,
              'code', 'INVALID_OPTION_VALUE',
              'error', 'Invalid option value supplied for "' || v_ans_key || '".'
            );
          END IF;
          v_ans_opts := v_ans_opts || jsonb_build_array(v_opt_val);
          v_categories := array_append(v_categories, v_opt_val);
        END LOOP;

        IF jsonb_array_length(v_ans_opts) > 0 THEN
          v_answered_keys := array_append(v_answered_keys, v_ans_key);
        END IF;

      ELSIF v_ans_type = 'free_text' THEN
        v_max_text_len := LEAST(1000, GREATEST(50, coalesce(
          CASE WHEN trim(coalesce(v_q_def -> 'config' ->> 'maxLength', '')) ~ '^[0-9]{1,4}$'
            THEN trim(v_q_def -> 'config' ->> 'maxLength')::integer
            ELSE 500 END,
          500
        )));
        v_ans_text := private.redact_public_pii(v_ans ->> 'text_value', v_max_text_len);
        IF v_ans_text IS NOT NULL THEN
          v_answered_keys := array_append(v_answered_keys, v_ans_key);
          IF v_sanitized_comments IS NULL THEN
            v_sanitized_comments := v_ans_text;
          ELSE
            v_sanitized_comments := left(v_sanitized_comments || '; ' || v_ans_text, 1000);
          END IF;
        END IF;
      END IF;

      v_sanitized_answers := v_sanitized_answers || jsonb_build_array(
        jsonb_strip_nulls(jsonb_build_object(
          'question_key', v_ans_key,
          'question_type', v_ans_type,
          'numeric_value', v_ans_num,
          'boolean_value', v_ans_bool,
          'option_values', v_ans_opts,
          'text_value', v_ans_text
        ))
      );
    END LOOP;
  END IF;

  -- H-1: Enforce all required enabled questions were answered
  FOR v_req_key IN
    SELECT lower(trim(coalesce(q ->> 'question_key', q ->> 'questionKey', '')))
    FROM jsonb_array_elements(v_active_questions) AS q
    WHERE private.safe_parse_bool(coalesce(q ->> 'is_enabled', q ->> 'isEnabled'), true) = true
      AND private.safe_parse_bool(coalesce(q ->> 'is_required', q ->> 'isRequired'), false) = true
  LOOP
    IF v_req_key <> '' AND NOT (v_req_key = ANY(v_answered_keys)) THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'MISSING_REQUIRED_QUESTION',
        'error', 'Required question "' || v_req_key || '" must be answered.'
      );
    END IF;
  END LOOP;

  -- Optional explicit comments parameter (only if comments enabled; redacted via H-5 helper)
  IF p_comments IS NOT NULL AND trim(p_comments) <> '' THEN
    v_ans_text := private.redact_public_pii(p_comments, 500);
    IF v_ans_text IS NOT NULL THEN
      IF v_sanitized_comments IS NULL THEN
        v_sanitized_comments := v_ans_text;
      ELSIF position(v_ans_text IN v_sanitized_comments) = 0 THEN
        v_sanitized_comments := left(v_sanitized_comments || '; ' || v_ans_text, 1000);
      END IF;
    END IF;
  END IF;

  -- H-5: Strictly validate supplied p_categories against allowed questionnaire/category keys
  IF p_categories IS NOT NULL AND array_length(p_categories, 1) > 0 THEN
    FOREACH v_cat_item IN ARRAY p_categories LOOP
      v_cat_item := lower(trim(coalesce(v_cat_item, '')));
      IF v_cat_item = '' OR v_cat_item !~ v_slug_regex OR NOT (v_cat_item = ANY(v_allowed_cat_keys)) THEN
        RETURN jsonb_build_object(
          'success', false,
          'code', 'INVALID_CATEGORY',
          'error', 'Unsupported feedback category supplied.'
        );
      END IF;
      v_categories := array_append(v_categories, v_cat_item);
    END LOOP;
  END IF;

  SELECT coalesce(array_agg(DISTINCT lower(trim(c))) FILTER (WHERE trim(c) <> ''), ARRAY['overall_experience']::text[])
  INTO v_categories
  FROM unnest(v_categories) AS c;

  -- Compute nullable 1..5 rating ONLY if rating is enabled and answered/supplied
  IF v_rating_enabled THEN
    IF p_rating IS NOT NULL AND p_rating BETWEEN 1 AND 5 THEN
      v_derived_rating := p_rating;
    ELSIF v_star_count > 0 THEN
      v_derived_rating := LEAST(5, GREATEST(1, round(v_star_sum / v_star_count)::int));
    ELSE
      v_derived_rating := NULL;
    END IF;
  ELSE
    v_derived_rating := NULL;
  END IF;

  IF v_score_count > 0 THEN
    v_overall_score := round((v_score_sum / v_score_count)::numeric, 2);
  ELSIF v_derived_rating IS NOT NULL THEN
    v_overall_score := round(((v_derived_rating / 5.0) * 100.0)::numeric, 2);
  END IF;

  IF jsonb_array_length(v_sanitized_answers) = 0 AND v_derived_rating IS NULL AND v_sanitized_comments IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'EMPTY_SUBMISSION', 'error', 'Please complete at least one feedback question before submitting.');
  END IF;

  INSERT INTO public.branch_feedback (
    branch_id, department_id, ticket_id, qr_token_hash, ticket_number_snapshot,
    rating, categories, comments, channel, idempotency_key, client_ip, submitted_at,
    questionnaire_id, questionnaire_code, questionnaire_version, language,
    answers, overall_score, is_complaint, complaint_reasons
  ) VALUES (
    v_branch.id, v_dept_id, v_ticket_id, v_hash, v_ticket_snapshot,
    v_derived_rating, v_categories, v_sanitized_comments, v_channel, v_key, p_client_ip, now(),
    v_questionnaire_id, v_questionnaire_code, v_questionnaire_version, v_lang,
    v_sanitized_answers, v_overall_score, v_is_complaint, v_complaint_reasons
  )
  ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

  v_ref_code := 'FB-' || upper(v_branch.code) || '-' || upper(left(replace(v_key::text, '-', ''), 8));

  RETURN jsonb_build_object(
    'success', true,
    'reference_code', v_ref_code,
    'branch_code', v_branch.code,
    'branch_name', v_branch.name,
    'ticket_number', v_ticket_snapshot,
    'submitted_at', now(),
    'thank_you_text', v_thank_you,
    'message', coalesce(v_thank_you ->> v_lang, v_thank_you ->> 'en', 'Thank you for your feedback!')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_submit_branch_feedback(
  TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, JSONB, INTEGER, TEXT[], TEXT, TEXT, UUID, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_submit_branch_feedback(
  TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, JSONB, INTEGER, TEXT[], TEXT, TEXT, UUID, TEXT
) TO service_role;

-- ============================================================================
-- 12. Harden Legacy public_submit_ticket_feedback (C-1, H-3, H-4, H-5)
--     Strictly service_role ONLY; enforces active branch, revocation & TTL.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_submit_ticket_feedback(
  p_token_hash TEXT,
  p_rating INTEGER,
  p_categories TEXT[] DEFAULT '{}',
  p_comments TEXT DEFAULT NULL,
  p_channel TEXT DEFAULT 'mobile_qr',
  p_idempotency_key UUID DEFAULT NULL,
  p_client_ip TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_hash CHAR(64);
  v_ticket RECORD;
  v_key UUID;
  v_ttl_hours INTEGER := GREATEST(private.get_qr_token_lifetime_hours(), 24);
  v_sanitized_comments TEXT;
  v_valid_categories TEXT[] := '{}';
  v_cat TEXT;
BEGIN
  IF p_rating IS NULL OR p_rating < 1 OR p_rating > 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Rating must be an integer between 1 and 5.');
  END IF;

  IF p_token_hash IS NULL OR length(trim(p_token_hash)) <> 64 OR lower(trim(p_token_hash)) !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('success', false, 'error', 'A valid tracking token is required.');
  END IF;

  v_key := coalesce(p_idempotency_key, gen_random_uuid());
  v_sanitized_comments := private.redact_public_pii(p_comments, 500);

  IF p_categories IS NOT NULL THEN
    FOREACH v_cat IN ARRAY p_categories LOOP
      IF lower(trim(v_cat)) IN ('service_quality', 'waiting_time', 'staff_behavior', 'facilities', 'overall_experience') THEN
        v_valid_categories := array_append(v_valid_categories, lower(trim(v_cat)));
      END IF;
    END LOOP;
  END IF;

  v_hash := lower(trim(p_token_hash));

  -- H-3 & H-4: Require active branch, unrevoked token, and non-expired window
  SELECT t.branch_id, t.ticket_id, t.ticket_number, t.department_id,
         t.issued_at, t.qr_token_created_at, t.qr_token_revoked_at, b.status AS branch_status
  INTO v_ticket
  FROM public.branch_current_tickets t
  JOIN public.branches b ON b.id = t.branch_id
  WHERE t.qr_token_hash = v_hash;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Tracking token was not found or has expired.');
  END IF;

  IF v_ticket.branch_status <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Feedback is not available for this branch.');
  END IF;

  IF v_ticket.qr_token_revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'This tracking token has been revoked.');
  END IF;

  IF coalesce(v_ticket.qr_token_created_at, v_ticket.issued_at) < now() - make_interval(hours => v_ttl_hours) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Tracking token was not found or has expired.');
  END IF;

  INSERT INTO public.branch_feedback (
    branch_id, department_id, ticket_id, qr_token_hash, ticket_number_snapshot,
    rating, categories, comments, channel, idempotency_key, client_ip, submitted_at
  ) VALUES (
    v_ticket.branch_id, v_ticket.department_id, v_ticket.ticket_id, v_hash, v_ticket.ticket_number,
    p_rating, v_valid_categories, v_sanitized_comments, coalesce(p_channel, 'mobile_qr'), v_key, p_client_ip, now()
  )
  ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

  RETURN jsonb_build_object(
    'success', true,
    'message', 'Feedback received. Thank you for rating our service!',
    'idempotency_key', v_key
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_submit_ticket_feedback(TEXT, INTEGER, TEXT[], TEXT, TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_submit_ticket_feedback(TEXT, INTEGER, TEXT[], TEXT, TEXT, UUID, TEXT) TO service_role;

-- ============================================================================
-- 13. Dedicated Feedback Token Resolver RPC (MEDIUM-4 — service_role ONLY)
--     Resolves legacy dedicated-feedback QR (?t=...) within the configured
--     feedback submission window (default 24h) WITHOUT exposing live queue
--     state and WITHOUT weakening the 4h tracking TTL in public_track_ticket_by_token.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_resolve_feedback_token(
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
  v_q_rules JSONB := '{}'::jsonb;
  v_window_hours INTEGER := 24;
  v_ttl_hours INTEGER := private.get_qr_token_lifetime_hours();
  v_dept_name TEXT;
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) <> 64 OR lower(trim(p_token_hash)) !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('found', false, 'error', 'Invalid tracking token.');
  END IF;

  v_hash := lower(trim(p_token_hash));

  SELECT
    t.branch_id,
    t.ticket_number,
    t.department_id,
    t.issued_at,
    t.qr_token_created_at,
    t.qr_token_revoked_at,
    b.code AS branch_code,
    b.name AS branch_name,
    b.status AS branch_status
  INTO v_ticket
  FROM public.branch_current_tickets t
  JOIN public.branches b ON b.id = t.branch_id
  WHERE t.qr_token_hash = v_hash
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'error', 'Tracking token was not found or has expired.');
  END IF;

  IF v_ticket.branch_status <> 'active' THEN
    RETURN jsonb_build_object('found', false, 'error', 'Feedback is not available for this branch.');
  END IF;

  IF v_ticket.qr_token_revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('found', false, 'error', 'This tracking token has been revoked.');
  END IF;

  SELECT submission_rules
  INTO v_q_rules
  FROM public.branch_feedback_questionnaires
  WHERE branch_id = v_ticket.branch_id
    AND is_active = true
    AND status = 'published'
  ORDER BY is_default DESC, published_at DESC NULLS LAST, version_number DESC
  LIMIT 1;

  IF v_q_rules IS NULL THEN
    v_q_rules := private.default_public_feedback_questionnaire() -> 'submission_rules';
  END IF;

  IF trim(coalesce(v_q_rules ->> 'ticketLinkWindowHours', '')) ~ '^[0-9]{1,3}$' THEN
    v_window_hours := LEAST(168, GREATEST(1, trim(v_q_rules ->> 'ticketLinkWindowHours')::integer));
  END IF;

  IF coalesce(v_ticket.qr_token_created_at, v_ticket.issued_at) < now() - make_interval(hours => GREATEST(v_ttl_hours, v_window_hours)) THEN
    RETURN jsonb_build_object('found', false, 'error', 'This tracking token has expired.');
  END IF;

  SELECT d.name
  INTO v_dept_name
  FROM public.branch_departments d
  WHERE d.branch_id = v_ticket.branch_id
    AND d.department_id = v_ticket.department_id
  LIMIT 1;

  -- Minimal feedback pre-fill payload ONLY (zero live queue numbers, counters, or internal UUIDs)
  RETURN jsonb_build_object(
    'found', true,
    'branch_code', v_ticket.branch_code,
    'branch_name', v_ticket.branch_name,
    'ticket_number', v_ticket.ticket_number,
    'department_name', coalesce(v_dept_name, 'General Service')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.public_resolve_feedback_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_resolve_feedback_token(TEXT) TO service_role;

-- ============================================================================
-- 14. Defensive Overload Privilege Sweep (Item 10)
--     Revokes PUBLIC, anon, and authenticated EXECUTE from EVERY overload of
--     Edge-only public RPCs in schema public (including any legacy/manual
--     overloads), without altering admin RPCs or service_role permissions.
-- ============================================================================

DO $$
DECLARE
  v_fn RECORD;
BEGIN
  FOR v_fn IN
    SELECT
      p.oid,
      p.proname,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'public_track_ticket_by_token',
        'public_list_active_branches',
        'public_get_branch_feedback_questionnaire',
        'public_validate_branch_ticket',
        'public_submit_branch_feedback',
        'public_submit_ticket_feedback',
        'public_resolve_feedback_token',
        'consume_public_rate_limit'
      )
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated',
      v_fn.proname,
      v_fn.identity_args
    );
  END LOOP;
END $$;

COMMIT;
