-- ============================================================================
-- Migration: 20261216000100_wave25a_branch_integration_endpoints.sql
-- Description: Wave 2.5A — Complete Missing Branch Integration Endpoints
--              (`branch-revoke`, `branch-rotate-key`, `branch-feedback-sync`).
--
-- Changes:
--   1. Pre-flight ownership & BYPASSRLS assertion on owner role `postgres`.
--   2. Head Office global questionnaire template storage
--      (`public.global_feedback_templates` &
--       `public.global_feedback_template_versions`) with forced RLS,
--      restrictive AAL1/AAL2 session check (`private.is_aal_sufficient()`),
--      monotonic microsecond `updated_at` cursor guarantee, and seeded
--      canonical Head Office default bilingual template matching
--      `private.default_public_feedback_questionnaire()`.
--   3. Additive feedback synchronization metadata on
--      `public.branch_feedback_questionnaires` (`version_id`) and
--      `public.branch_feedback` (`questionnaire_version_id`, `origin_source`),
--      with idempotent backfill and triggers that tag cloud-originated QR
--      submissions (`origin_source = 'cloud_qr'`) vs branch-ingested
--      submissions (`origin_source = 'branch_sync'`) without rewriting
--      `public.ingest_branch_event_batch`.
--   4. Atomic, service_role-only branch integration RPCs:
--        - `public.branch_revoke_installation_by_key_hash`
--        - `public.branch_rotate_installation_key_by_hash`
--        - `public.get_branch_feedback_sync_payload`
--      preserving terminal revocation, retired-key protection
--      (`private.revoked_branch_api_keys`), exact installation & branch
--      identity enforcement, cross-branch isolation, and immutable audit logs.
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

CREATE SCHEMA IF NOT EXISTS private;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ============================================================================
-- 1. HEAD OFFICE GLOBAL FEEDBACK TEMPLATES (FORCED RLS + AAL ENFORCEMENT)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.global_feedback_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (char_length(code) BETWEEN 2 AND 120 AND code = lower(code)),
  allow_branch_customization BOOLEAN NOT NULL DEFAULT TRUE,
  is_mandatory BOOLEAN NOT NULL DEFAULT FALSE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  organization_profile TEXT NOT NULL DEFAULT 'universal' CHECK (char_length(organization_profile) BETWEEN 1 AND 64),
  default_language TEXT NOT NULL DEFAULT 'en' CHECK (char_length(default_language) BETWEEN 2 AND 16),
  supported_languages TEXT[] NOT NULL DEFAULT ARRAY['en', 'ur']::text[],
  title JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(title) = 'object'),
  description JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(description) = 'object'),
  channels TEXT[] NOT NULL DEFAULT ARRAY['qr', 'dispenser']::text[],
  active_version_id UUID,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_global_feedback_templates_updated_at
  ON public.global_feedback_templates (updated_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS public.global_feedback_template_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id UUID NOT NULL REFERENCES public.global_feedback_templates(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'archived')),
  title JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(title) = 'object'),
  welcome_text JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(welcome_text) = 'object'),
  thank_you_text JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(thank_you_text) = 'object'),
  submission_rules JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(submission_rules) = 'object'),
  schema_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(schema_snapshot) = 'object'),
  schema_checksum TEXT,
  questions JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(questions) = 'array'),
  published_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (template_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_global_feedback_template_versions_lookup
  ON public.global_feedback_template_versions (template_id, version_number DESC);

ALTER TABLE public.global_feedback_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.global_feedback_templates FORCE ROW LEVEL SECURITY;

ALTER TABLE public.global_feedback_template_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.global_feedback_template_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS global_feedback_templates_require_aal ON public.global_feedback_templates;
CREATE POLICY global_feedback_templates_require_aal
  ON public.global_feedback_templates
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT private.is_aal_sufficient()));

DROP POLICY IF EXISTS global_feedback_templates_read_authorized_scope ON public.global_feedback_templates;
CREATE POLICY global_feedback_templates_read_authorized_scope
  ON public.global_feedback_templates
  FOR SELECT
  TO authenticated
  USING (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_auditor'::public.global_role))
    OR EXISTS (
      SELECT 1
      FROM public.branch_memberships bm
      JOIN public.branches b ON b.id = bm.branch_id
      WHERE bm.user_id = (SELECT auth.uid())
        AND bm.is_active = true
        AND b.status <> 'inactive'::public.branch_status
    )
  );

DROP POLICY IF EXISTS global_feedback_template_versions_require_aal ON public.global_feedback_template_versions;
CREATE POLICY global_feedback_template_versions_require_aal
  ON public.global_feedback_template_versions
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT private.is_aal_sufficient()));

DROP POLICY IF EXISTS global_feedback_template_versions_read_authorized_scope ON public.global_feedback_template_versions;
CREATE POLICY global_feedback_template_versions_read_authorized_scope
  ON public.global_feedback_template_versions
  FOR SELECT
  TO authenticated
  USING (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_auditor'::public.global_role))
    OR EXISTS (
      SELECT 1
      FROM public.branch_memberships bm
      JOIN public.branches b ON b.id = bm.branch_id
      WHERE bm.user_id = (SELECT auth.uid())
        AND bm.is_active = true
        AND b.status <> 'inactive'::public.branch_status
    )
  );

REVOKE ALL ON public.global_feedback_templates FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.global_feedback_template_versions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.global_feedback_templates TO authenticated;
GRANT SELECT ON public.global_feedback_template_versions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.global_feedback_templates TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.global_feedback_template_versions TO service_role;

-- Ensure strictly unique microsecond updated_at on global_feedback_templates for pure ISO-8601 cursor pagination
CREATE OR REPLACE FUNCTION private.ensure_monotonic_global_template_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_max_ts TIMESTAMPTZ;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.updated_at IS NULL OR NEW.updated_at <= OLD.updated_at) THEN
    NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + INTERVAL '1 microsecond');
  ELSIF NEW.updated_at IS NULL THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  SELECT MAX(updated_at)
  INTO v_max_ts
  FROM public.global_feedback_templates
  WHERE id <> NEW.id;

  IF v_max_ts IS NOT NULL AND NEW.updated_at <= v_max_ts THEN
    NEW.updated_at := v_max_ts + INTERVAL '1 microsecond';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.ensure_monotonic_global_template_updated_at() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.ensure_monotonic_global_template_updated_at() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_global_feedback_templates_monotonic_ts ON public.global_feedback_templates;
CREATE TRIGGER trg_global_feedback_templates_monotonic_ts
  BEFORE INSERT OR UPDATE ON public.global_feedback_templates
  FOR EACH ROW
  EXECUTE FUNCTION private.ensure_monotonic_global_template_updated_at();

-- Seed canonical Head Office default bilingual template matching private.default_public_feedback_questionnaire()
DO $$
DECLARE
  v_tpl_id CONSTANT UUID := '00000000-0000-4000-8000-00000000f001'::uuid;
  v_ver_id CONSTANT UUID := '00000000-0000-4000-8000-00000000f101'::uuid;
  v_def JSONB := private.default_public_feedback_questionnaire();
  v_questions JSONB;
  v_snapshot JSONB;
  v_checksum TEXT;
BEGIN
  v_questions := jsonb_build_array(
    jsonb_build_object(
      'id', '00000000-0000-4000-8000-00000000f201',
      'questionKey', 'overall_experience',
      'questionType', 'emoji',
      'displayOrder', 1,
      'isRequired', true,
      'isEnabled', true,
      'isLocked', false,
      'isPrimaryScore', true,
      'isComplaintTrigger', true,
      'label', jsonb_build_object('en', 'How satisfied are you with our overall service?', 'ur', 'آپ ہماری مجموعی سروس سے کتنے مطمئن ہیں؟'),
      'helpText', jsonb_build_object('en', 'Tap an expression to rate your experience', 'ur', 'اپنے تجربے کی درجہ بندی کے لیے انتخاب کریں'),
      'config', jsonb_build_object('scale', 5, 'complaintThreshold', 2)
    ),
    jsonb_build_object(
      'id', '00000000-0000-4000-8000-00000000f202',
      'questionKey', 'staff_courtesy',
      'questionType', 'rating',
      'displayOrder', 2,
      'isRequired', true,
      'isEnabled', true,
      'isLocked', false,
      'isPrimaryScore', false,
      'isComplaintTrigger', true,
      'label', jsonb_build_object('en', 'Staff courtesy and helpfulness', 'ur', 'عملے کا رویہ اور تعاون'),
      'helpText', jsonb_build_object('en', 'Rate from 1 to 5 stars', 'ur', '1 سے 5 ستاروں تک درجہ دیں'),
      'config', jsonb_build_object('maxStars', 5, 'complaintThreshold', 2)
    ),
    jsonb_build_object(
      'id', '00000000-0000-4000-8000-00000000f203',
      'questionKey', 'waiting_time_fair',
      'questionType', 'yes_no',
      'displayOrder', 3,
      'isRequired', false,
      'isEnabled', true,
      'isLocked', false,
      'isPrimaryScore', false,
      'isComplaintTrigger', false,
      'label', jsonb_build_object('en', 'Was your waiting time reasonable?', 'ur', 'کیا انتظار کا وقت مناسب تھا؟'),
      'helpText', '{}'::jsonb,
      'config', jsonb_build_object(
        'positiveValue', true,
        'yesLabel', jsonb_build_object('en', 'Yes', 'ur', 'جی ہاں'),
        'noLabel', jsonb_build_object('en', 'No', 'ur', 'نہیں')
      )
    ),
    jsonb_build_object(
      'id', '00000000-0000-4000-8000-00000000f204',
      'questionKey', 'improvement_areas',
      'questionType', 'checkbox',
      'displayOrder', 4,
      'isRequired', false,
      'isEnabled', true,
      'isLocked', false,
      'isPrimaryScore', false,
      'isComplaintTrigger', false,
      'label', jsonb_build_object('en', 'Which areas could we improve?', 'ur', 'کن شعبوں میں بہتری کی گنجائش ہے؟'),
      'helpText', jsonb_build_object('en', 'Select all that apply', 'ur', 'متعلقہ نکات منتخب کریں'),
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
      'id', '00000000-0000-4000-8000-00000000f205',
      'questionKey', 'comments',
      'questionType', 'free_text',
      'displayOrder', 5,
      'isRequired', false,
      'isEnabled', true,
      'isLocked', false,
      'isPrimaryScore', false,
      'isComplaintTrigger', false,
      'label', jsonb_build_object('en', 'Additional comments or suggestions (optional)', 'ur', 'مزید تبصرے یا تجاویز (اختیاری)'),
      'helpText', jsonb_build_object('en', 'Please do not include personal phone numbers or ID numbers', 'ur', 'براہ کرم اپنا فون نمبر یا شناختی کارڈ نمبر نہ لکھیں'),
      'config', jsonb_build_object('maxLength', 500, 'isComplaintField', true)
    )
  );

  v_snapshot := jsonb_build_object(
    'questionnaireId', v_tpl_id,
    'versionId', v_ver_id,
    'versionNumber', 1,
    'title', coalesce(v_def -> 'title', '{}'::jsonb),
    'welcomeText', coalesce(v_def -> 'welcome_text', '{}'::jsonb),
    'thankYouText', coalesce(v_def -> 'thank_you_text', '{}'::jsonb),
    'submissionRules', coalesce(v_def -> 'submission_rules', '{}'::jsonb),
    'supportedLanguages', jsonb_build_array('en', 'ur'),
    'defaultLanguage', 'en',
    'questions', v_questions
  );
  v_checksum := encode(extensions.digest(convert_to(v_snapshot::text, 'UTF8'), 'sha256'), 'hex');

  INSERT INTO public.global_feedback_templates (
    id,
    code,
    allow_branch_customization,
    is_mandatory,
    is_default,
    is_active,
    is_deleted,
    organization_profile,
    default_language,
    supported_languages,
    title,
    description,
    channels,
    active_version_id
  ) VALUES (
    v_tpl_id,
    'ho-default-service-feedback',
    true,
    false,
    false,
    true,
    false,
    'universal',
    'en',
    ARRAY['en', 'ur']::text[],
    coalesce(v_def -> 'title', '{}'::jsonb),
    coalesce(v_def -> 'description', '{}'::jsonb),
    ARRAY['qr', 'dispenser']::text[],
    v_ver_id
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.global_feedback_template_versions (
    id,
    template_id,
    version_number,
    status,
    title,
    welcome_text,
    thank_you_text,
    submission_rules,
    schema_snapshot,
    schema_checksum,
    questions
  ) VALUES (
    v_ver_id,
    v_tpl_id,
    1,
    'published',
    coalesce(v_def -> 'title', '{}'::jsonb),
    coalesce(v_def -> 'welcome_text', '{}'::jsonb),
    coalesce(v_def -> 'thank_you_text', '{}'::jsonb),
    coalesce(v_def -> 'submission_rules', '{}'::jsonb),
    v_snapshot,
    v_checksum,
    v_questions
  )
  ON CONFLICT (id) DO NOTHING;
END;
$$;

-- ============================================================================
-- 2. ADDITIVE BRANCH FEEDBACK VERSION & ORIGIN METADATA
-- ============================================================================

ALTER TABLE public.branch_feedback_questionnaires
  ADD COLUMN IF NOT EXISTS version_id UUID;

-- Backfill version_id on existing branch_feedback_questionnaires from ingested_events
WITH latest_ver AS (
  SELECT DISTINCT ON (ie.branch_id, ie.aggregate_id)
    ie.branch_id,
    ie.aggregate_id AS questionnaire_id,
    trim(ie.payload -> 'version' ->> 'id')::uuid AS version_id
  FROM public.ingested_events ie
  WHERE ie.event_type = 'feedback.questionnaire_published'
    AND trim(coalesce(ie.payload -> 'version' ->> 'id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  ORDER BY ie.branch_id, ie.aggregate_id, ie.aggregate_sequence DESC, ie.ingested_at DESC
)
UPDATE public.branch_feedback_questionnaires bfq
SET version_id = lv.version_id
FROM latest_ver lv
WHERE bfq.branch_id = lv.branch_id
  AND bfq.questionnaire_id = lv.questionnaire_id
  AND bfq.version_id IS NULL;

-- Automatically populate version_id whenever ingest_branch_event_batch projects a published questionnaire
CREATE OR REPLACE FUNCTION private.populate_branch_questionnaire_version_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_resolved_ver UUID;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.version_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.version_id IS DISTINCT FROM OLD.version_id AND NEW.version_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT trim(ie.payload -> 'version' ->> 'id')::uuid
  INTO v_resolved_ver
  FROM public.ingested_events ie
  WHERE ie.branch_id = NEW.branch_id
    AND ie.aggregate_id = NEW.questionnaire_id
    AND ie.event_type = 'feedback.questionnaire_published'
    AND trim(coalesce(ie.payload -> 'version' ->> 'id', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  ORDER BY (ie.aggregate_sequence = NEW.aggregate_sequence) DESC, ie.aggregate_sequence DESC, ie.ingested_at DESC
  LIMIT 1;

  IF v_resolved_ver IS NOT NULL THEN
    NEW.version_id := v_resolved_ver;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.populate_branch_questionnaire_version_id() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.populate_branch_questionnaire_version_id() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_populate_branch_questionnaire_version_id ON public.branch_feedback_questionnaires;
CREATE TRIGGER trg_populate_branch_questionnaire_version_id
  BEFORE INSERT OR UPDATE ON public.branch_feedback_questionnaires
  FOR EACH ROW
  EXECUTE FUNCTION private.populate_branch_questionnaire_version_id();

-- Add questionnaire_version_id and origin_source to public.branch_feedback
ALTER TABLE public.branch_feedback
  ADD COLUMN IF NOT EXISTS questionnaire_version_id UUID,
  ADD COLUMN IF NOT EXISTS origin_source TEXT;

UPDATE public.branch_feedback
SET origin_source = CASE
  WHEN installation_id IS NULL THEN 'cloud_qr'
  ELSE 'branch_sync'
END
WHERE origin_source IS NULL;

ALTER TABLE public.branch_feedback
  ALTER COLUMN origin_source SET NOT NULL;

ALTER TABLE public.branch_feedback
  DROP CONSTRAINT IF EXISTS branch_feedback_origin_source_check;

ALTER TABLE public.branch_feedback
  ADD CONSTRAINT branch_feedback_origin_source_check
  CHECK (origin_source IN ('branch_sync', 'cloud_qr'));

-- Backfill questionnaire_id and questionnaire_version_id on existing cloud_qr rows
UPDATE public.branch_feedback bf
SET questionnaire_version_id = bfq.version_id
FROM public.branch_feedback_questionnaires bfq
WHERE bf.origin_source = 'cloud_qr'
  AND bf.questionnaire_version_id IS NULL
  AND bf.branch_id = bfq.branch_id
  AND bf.questionnaire_id = bfq.questionnaire_id
  AND bfq.version_id IS NOT NULL;

UPDATE public.branch_feedback
SET questionnaire_id = '00000000-0000-4000-8000-00000000f001'::uuid,
    questionnaire_version_id = '00000000-0000-4000-8000-00000000f101'::uuid
WHERE origin_source = 'cloud_qr'
  AND (questionnaire_id IS NULL OR questionnaire_version_id IS NULL);

CREATE INDEX IF NOT EXISTS idx_branch_feedback_cloud_qr_sync
  ON public.branch_feedback (branch_id, submitted_at ASC, id ASC)
  WHERE origin_source = 'cloud_qr';

-- Trigger populating origin_source, questionnaire_version_id, and strictly monotonic submitted_at for cloud_qr rows
CREATE OR REPLACE FUNCTION private.populate_branch_feedback_sync_metadata()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ver_id UUID;
  v_max_ts TIMESTAMPTZ;
BEGIN
  IF NEW.origin_source IS NULL THEN
    NEW.origin_source := CASE
      WHEN NEW.installation_id IS NULL THEN 'cloud_qr'
      ELSE 'branch_sync'
    END;
  END IF;

  IF NEW.origin_source = 'cloud_qr' THEN
    IF NEW.questionnaire_id IS NOT NULL AND NEW.questionnaire_version_id IS NULL THEN
      SELECT bfq.version_id
      INTO v_ver_id
      FROM public.branch_feedback_questionnaires bfq
      WHERE bfq.branch_id = NEW.branch_id
        AND bfq.questionnaire_id = NEW.questionnaire_id
      LIMIT 1;

      IF v_ver_id IS NULL THEN
        SELECT gtv.id
        INTO v_ver_id
        FROM public.global_feedback_template_versions gtv
        WHERE gtv.template_id = NEW.questionnaire_id
          AND gtv.status = 'published'
        ORDER BY gtv.version_number DESC
        LIMIT 1;
      END IF;

      NEW.questionnaire_version_id := v_ver_id;
    END IF;

    IF NEW.questionnaire_id IS NULL OR NEW.questionnaire_version_id IS NULL THEN
      NEW.questionnaire_id := '00000000-0000-4000-8000-00000000f001'::uuid;
      NEW.questionnaire_version_id := '00000000-0000-4000-8000-00000000f101'::uuid;
    END IF;

    IF NEW.submitted_at IS NULL THEN
      NEW.submitted_at := clock_timestamp();
    END IF;

    SELECT MAX(bf.submitted_at)
    INTO v_max_ts
    FROM public.branch_feedback bf
    WHERE bf.branch_id = NEW.branch_id
      AND bf.origin_source = 'cloud_qr';

    IF v_max_ts IS NOT NULL AND NEW.submitted_at <= v_max_ts THEN
      NEW.submitted_at := v_max_ts + INTERVAL '1 microsecond';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.populate_branch_feedback_sync_metadata() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.populate_branch_feedback_sync_metadata() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_populate_branch_feedback_sync_metadata ON public.branch_feedback;
CREATE TRIGGER trg_populate_branch_feedback_sync_metadata
  BEFORE INSERT ON public.branch_feedback
  FOR EACH ROW
  EXECUTE FUNCTION private.populate_branch_feedback_sync_metadata();

-- ============================================================================
-- 3. BRANCH SELF-REVOCATION RPC (`POST /functions/v1/branch-revoke`)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.branch_revoke_installation_by_key_hash(
  p_api_key_hash TEXT,
  p_expected_branch_id UUID DEFAULT NULL,
  p_expected_installation_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL,
  p_client_ip TEXT DEFAULT NULL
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
  v_hash TEXT := lower(trim(coalesce(p_api_key_hash, '')));
  v_clean_ip TEXT := left(nullif(trim(coalesce(p_client_ip, '')), ''), 64);
  v_reason TEXT;
  v_existing public.branch_installations;
  v_installation public.branch_installations;
BEGIN
  IF NOT v_is_privileged_db_role THEN
    RAISE EXCEPTION 'Permission denied: service_role required.' USING errcode = '42501';
  END IF;

  IF v_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid branch installation credentials.' USING errcode = '40100';
  END IF;

  SELECT *
  INTO v_existing
  FROM public.branch_installations
  WHERE api_key_hash = v_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid branch installation credentials.' USING errcode = '40100';
  END IF;

  IF p_expected_branch_id IS NOT NULL AND p_expected_branch_id <> v_existing.branch_id THEN
    RAISE EXCEPTION 'Cross-branch revocation rejected: declared branch_id does not match authenticated branch.'
      USING errcode = '40302';
  END IF;

  IF p_expected_installation_id IS NOT NULL AND p_expected_installation_id <> v_existing.id THEN
    RAISE EXCEPTION 'Installation identity mismatch rejected: declared installation_id does not match authenticated installation.'
      USING errcode = '40304';
  END IF;

  -- Idempotent repeat call on an already-revoked installation: preserve original metadata & avoid duplicate audit rows
  IF v_existing.status = 'revoked'::public.branch_installation_status OR v_existing.revoked_at IS NOT NULL THEN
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
      coalesce(nullif(trim(coalesce(v_existing.revocation_reason, '')), ''), 'branch_administrator_disconnected')
    )
    ON CONFLICT (api_key_hash) DO NOTHING;

    RETURN jsonb_build_object(
      'success', true,
      'revoked', true,
      'already_revoked', true,
      'installation_id', v_existing.id,
      'branch_id', v_existing.branch_id,
      'revoked_at', v_existing.revoked_at,
      'server_time', now()
    );
  END IF;

  v_reason := coalesce(
    nullif(left(trim(coalesce(private.redact_public_pii(p_reason, 200), '')), 200), ''),
    'branch_administrator_disconnected'
  );

  UPDATE public.branch_installations
  SET status = 'revoked'::public.branch_installation_status,
      revoked_at = now(),
      revoked_by = NULL,
      revocation_reason = v_reason,
      last_ip_address = coalesce(v_clean_ip, last_ip_address),
      updated_at = now()
  WHERE id = v_existing.id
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
    NULL,
    'branch_device'::public.audit_actor_type,
    'branch_installation.self_revoked',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_strip_nulls(
      jsonb_build_object(
        'installation_code', v_installation.installation_code,
        'api_key_prefix', v_installation.api_key_prefix,
        'previous_status', v_existing.status::text,
        'reason', v_reason,
        'client_ip', v_clean_ip
      )
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'revoked', true,
    'already_revoked', false,
    'installation_id', v_installation.id,
    'branch_id', v_installation.branch_id,
    'revoked_at', v_installation.revoked_at,
    'server_time', now()
  );
END;
$$;

ALTER FUNCTION public.branch_revoke_installation_by_key_hash(TEXT, UUID, UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.branch_revoke_installation_by_key_hash(TEXT, UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.branch_revoke_installation_by_key_hash(TEXT, UUID, UUID, TEXT, TEXT) TO service_role;

-- ============================================================================
-- 4. BRANCH ATOMIC KEY ROTATION RPC (`POST /functions/v1/branch-rotate-key`)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.branch_rotate_installation_key_by_hash(
  p_api_key_hash TEXT,
  p_expected_branch_id UUID DEFAULT NULL,
  p_expected_installation_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL,
  p_client_ip TEXT DEFAULT NULL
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
  v_hash TEXT := lower(trim(coalesce(p_api_key_hash, '')));
  v_clean_ip TEXT := left(nullif(trim(coalesce(p_client_ip, '')), ''), 64);
  v_reason TEXT;
  v_existing public.branch_installations;
  v_branch_code TEXT;
  v_branch_name TEXT;
  v_branch_status public.branch_status;
  v_raw_api_key TEXT;
  v_new_prefix TEXT;
  v_new_hash TEXT;
  v_installation public.branch_installations;
  v_attempt INTEGER;
  v_rotated BOOLEAN := false;
BEGIN
  IF NOT v_is_privileged_db_role THEN
    RAISE EXCEPTION 'Permission denied: service_role required.' USING errcode = '42501';
  END IF;

  IF v_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid branch installation credentials.' USING errcode = '40100';
  END IF;

  SELECT bi.*
  INTO v_existing
  FROM public.branch_installations bi
  WHERE bi.api_key_hash = v_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid branch installation credentials.' USING errcode = '40100';
  END IF;

  IF v_existing.status = 'revoked'::public.branch_installation_status OR v_existing.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Branch installation has been revoked.' USING errcode = '40300';
  END IF;

  IF v_existing.status = 'suspended'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Branch installation is currently suspended.' USING errcode = '40301';
  END IF;

  IF v_existing.status <> 'active'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Branch installation is not active.' USING errcode = '40301';
  END IF;

  SELECT b.code, b.name, b.status
  INTO v_branch_code, v_branch_name, v_branch_status
  FROM public.branches b
  WHERE b.id = v_existing.branch_id;

  IF NOT FOUND OR v_branch_status <> 'active'::public.branch_status THEN
    RAISE EXCEPTION 'Target branch is not active.' USING errcode = '40305';
  END IF;

  IF p_expected_branch_id IS NOT NULL AND p_expected_branch_id <> v_existing.branch_id THEN
    RAISE EXCEPTION 'Cross-branch key rotation rejected: declared branch_id does not match authenticated branch.'
      USING errcode = '40302';
  END IF;

  IF p_expected_installation_id IS NOT NULL AND p_expected_installation_id <> v_existing.id THEN
    RAISE EXCEPTION 'Installation identity mismatch rejected: declared installation_id does not match authenticated installation.'
      USING errcode = '40304';
  END IF;

  v_reason := coalesce(
    nullif(left(trim(coalesce(private.redact_public_pii(p_reason, 200), '')), 200), ''),
    'branch_scheduled_key_rotation'
  );

  FOR v_attempt IN 1..5 LOOP
    v_raw_api_key := 'inst_live_' || encode(extensions.gen_random_bytes(32), 'hex');
    v_new_prefix := left(v_raw_api_key, 16);
    v_new_hash := encode(extensions.digest(convert_to(v_raw_api_key, 'UTF8'), 'sha256'), 'hex');

    IF v_new_hash = v_existing.api_key_hash THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM private.revoked_branch_api_keys r
      WHERE r.api_key_hash = v_new_hash
    ) THEN
      CONTINUE;
    END IF;

    BEGIN
      -- Updating api_key_hash invokes enforce_branch_installation_lifecycle_trg,
      -- which atomically retires OLD.api_key_hash into private.revoked_branch_api_keys.
      UPDATE public.branch_installations
      SET api_key_prefix = v_new_prefix,
          api_key_hash = v_new_hash,
          last_ip_address = coalesce(v_clean_ip, last_ip_address),
          updated_at = now()
      WHERE id = v_existing.id
        AND status = 'active'::public.branch_installation_status
        AND revoked_at IS NULL
      RETURNING * INTO v_installation;

      IF FOUND THEN
        v_rotated := true;
        EXIT;
      END IF;
    EXCEPTION
      WHEN unique_violation THEN
        v_rotated := false;
    END;
  END LOOP;

  IF NOT v_rotated THEN
    RAISE EXCEPTION 'Unable to provision unique rotated installation credentials after 5 attempts.';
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
    NULL,
    'branch_device'::public.audit_actor_type,
    'branch_installation.key_rotated_by_device',
    'branch_installation',
    v_installation.id::text,
    'success'::public.audit_outcome,
    jsonb_strip_nulls(
      jsonb_build_object(
        'installation_code', v_installation.installation_code,
        'previous_prefix', v_existing.api_key_prefix,
        'new_prefix', v_installation.api_key_prefix,
        'reason', v_reason,
        'client_ip', v_clean_ip
      )
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'rotated', true,
    'installation_id', v_installation.id,
    'branch_id', v_installation.branch_id,
    'branch_code', v_branch_code,
    'branch_name', v_branch_name,
    'installation_code', v_installation.installation_code,
    'display_name', v_installation.display_name,
    'api_key', v_raw_api_key,
    'api_key_prefix', v_installation.api_key_prefix,
    'previous_api_key_prefix', v_existing.api_key_prefix,
    'rotated_at', v_installation.updated_at,
    'server_time', now()
  );
END;
$$;

ALTER FUNCTION public.branch_rotate_installation_key_by_hash(TEXT, UUID, UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.branch_rotate_installation_key_by_hash(TEXT, UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.branch_rotate_installation_key_by_hash(TEXT, UUID, UUID, TEXT, TEXT) TO service_role;

-- ============================================================================
-- 5. BRANCH FEEDBACK PULL SYNC RPC (`GET /functions/v1/branch-feedback-sync`)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_branch_feedback_sync_payload(
  p_installation_id UUID,
  p_templates_since TIMESTAMPTZ DEFAULT NULL,
  p_qr_since TIMESTAMPTZ DEFAULT NULL,
  p_limit INTEGER DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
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
  v_branch_id UUID;
  v_inst_status public.branch_installation_status;
  v_revoked_at TIMESTAMPTZ;
  v_branch_status public.branch_status;
  v_limit INTEGER := LEAST(GREATEST(coalesce(p_limit, 50), 1), 200);
  v_templates JSONB := '[]'::jsonb;
  v_templates_max_ts TIMESTAMPTZ := NULL;
  v_templates_cursor TEXT := NULL;
  v_submissions JSONB := '[]'::jsonb;
  v_qr_max_ts TIMESTAMPTZ := NULL;
  v_qr_cursor TEXT := NULL;
  v_sub RECORD;
  v_q_questions JSONB;
  v_answers_out JSONB;
  v_ans_elem JSONB;
  v_q_def JSONB;
  v_q_key TEXT;
  v_q_type TEXT;
  v_q_id UUID;
  v_q_label JSONB;
  v_num_val NUMERIC;
  v_norm_score NUMERIC;
  v_bool_val BOOLEAN;
  v_opt_vals JSONB;
  v_text_val TEXT;
  v_complaint_flag BOOLEAN;
  v_max_stars NUMERIC;
  v_scale_min NUMERIC;
  v_scale_max NUMERIC;
  v_mapped_complaint_status TEXT;
  v_default_tpl_id CONSTANT UUID := '00000000-0000-4000-8000-00000000f001'::uuid;
  v_default_ver_id CONSTANT UUID := '00000000-0000-4000-8000-00000000f101'::uuid;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF NOT v_is_privileged_db_role THEN
    RAISE EXCEPTION 'Permission denied: service_role required.' USING errcode = '42501';
  END IF;

  SELECT bi.branch_id, bi.status, bi.revoked_at, b.status
  INTO v_branch_id, v_inst_status, v_revoked_at, v_branch_status
  FROM public.branch_installations bi
  JOIN public.branches b ON b.id = bi.branch_id
  WHERE bi.id = p_installation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: Installation not found.' USING errcode = '40100';
  END IF;

  IF v_inst_status = 'revoked'::public.branch_installation_status OR v_revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Branch installation has been revoked.' USING errcode = '40300';
  END IF;

  IF v_inst_status = 'suspended'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Branch installation is currently suspended.' USING errcode = '40301';
  END IF;

  IF v_inst_status <> 'active'::public.branch_installation_status THEN
    RAISE EXCEPTION 'Branch installation is not active.' USING errcode = '40301';
  END IF;

  IF v_branch_status <> 'active'::public.branch_status THEN
    RAISE EXCEPTION 'Target branch is not active.' USING errcode = '40305';
  END IF;

  -- 1. Head Office Global Questionnaire Templates (scope = 'global' on Universal)
  WITH page_templates AS (
    SELECT t.*
    FROM public.global_feedback_templates t
    WHERE p_templates_since IS NULL OR t.updated_at > p_templates_since
    ORDER BY t.updated_at ASC, t.id ASC
    LIMIT v_limit
  )
  SELECT
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', pt.id,
          'code', pt.code,
          'allowBranchCustomization', pt.allow_branch_customization,
          'isMandatory', pt.is_mandatory,
          'isDefault', pt.is_default,
          'isActive', pt.is_active,
          'isDeleted', pt.is_deleted,
          'organizationProfile', pt.organization_profile,
          'defaultLanguage', pt.default_language,
          'supportedLanguages', to_jsonb(pt.supported_languages),
          'title', pt.title,
          'description', pt.description,
          'channels', to_jsonb(pt.channels),
          'updatedAt', to_char(pt.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'versions', coalesce(
            (
              SELECT jsonb_agg(
                jsonb_build_object(
                  'id', v.id,
                  'versionNumber', v.version_number,
                  'status', v.status,
                  'title', v.title,
                  'welcomeText', v.welcome_text,
                  'thankYouText', v.thank_you_text,
                  'submissionRules', v.submission_rules,
                  'schemaSnapshot', v.schema_snapshot,
                  'schemaChecksum', v.schema_checksum,
                  'publishedAt', to_char(v.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                  'questions', coalesce(
                    (
                      SELECT jsonb_agg(
                        jsonb_build_object(
                          'id', CASE
                            WHEN trim(coalesce(q.elem ->> 'id', '')) ~ v_uuid_regex
                              THEN trim(q.elem ->> 'id')::uuid
                            ELSE NULL
                          END,
                          'questionKey', coalesce(q.elem ->> 'questionKey', q.elem ->> 'question_key'),
                          'questionType', coalesce(q.elem ->> 'questionType', q.elem ->> 'question_type'),
                          'displayOrder', coalesce(
                            CASE
                              WHEN trim(coalesce(q.elem ->> 'displayOrder', q.elem ->> 'display_order', '')) ~ '^[0-9]{1,6}$'
                                THEN trim(coalesce(q.elem ->> 'displayOrder', q.elem ->> 'display_order'))::integer
                              ELSE q.ord::integer
                            END,
                            q.ord::integer
                          ),
                          'isRequired', private.safe_parse_bool(coalesce(q.elem ->> 'isRequired', q.elem ->> 'is_required'), false),
                          'isEnabled', private.safe_parse_bool(coalesce(q.elem ->> 'isEnabled', q.elem ->> 'is_enabled'), true),
                          'isLocked', private.safe_parse_bool(coalesce(q.elem ->> 'isLocked', q.elem ->> 'is_locked'), false),
                          'isPrimaryScore', private.safe_parse_bool(coalesce(q.elem ->> 'isPrimaryScore', q.elem ->> 'is_primary_score'), false),
                          'isComplaintTrigger', private.safe_parse_bool(coalesce(q.elem ->> 'isComplaintTrigger', q.elem ->> 'is_complaint_trigger'), false),
                          'label', CASE WHEN pg_catalog.jsonb_typeof(q.elem -> 'label') = 'object' THEN q.elem -> 'label' ELSE '{}'::jsonb END,
                          'helpText', CASE
                            WHEN pg_catalog.jsonb_typeof(coalesce(q.elem -> 'helpText', q.elem -> 'help_text')) = 'object'
                              THEN coalesce(q.elem -> 'helpText', q.elem -> 'help_text')
                            ELSE '{}'::jsonb
                          END,
                          'config', CASE WHEN pg_catalog.jsonb_typeof(q.elem -> 'config') = 'object' THEN q.elem -> 'config' ELSE '{}'::jsonb END
                        )
                        ORDER BY q.ord
                      )
                      FROM pg_catalog.jsonb_array_elements(v.questions) WITH ORDINALITY AS q(elem, ord)
                    ),
                    '[]'::jsonb
                  )
                )
                ORDER BY v.version_number ASC
              )
              FROM public.global_feedback_template_versions v
              WHERE v.template_id = pt.id
            ),
            '[]'::jsonb
          )
        )
        ORDER BY pt.updated_at ASC, pt.id ASC
      ),
      '[]'::jsonb
    ),
    MAX(pt.updated_at)
  INTO v_templates, v_templates_max_ts
  FROM page_templates pt;

  IF v_templates_max_ts IS NOT NULL THEN
    v_templates_cursor := to_char(v_templates_max_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  ELSIF p_templates_since IS NOT NULL THEN
    v_templates_cursor := to_char(p_templates_since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  ELSE
    v_templates_cursor := NULL;
  END IF;

  -- 2. Cloud-Originated QR Submissions Scoped Strictly to Authenticated v_branch_id
  FOR v_sub IN
    SELECT
      bf.id,
      bf.submission_id,
      bf.branch_id,
      coalesce(bf.questionnaire_id, v_default_tpl_id) AS questionnaire_id,
      coalesce(bf.questionnaire_version_id, bfq.version_id, v_default_ver_id) AS questionnaire_version_id,
      bf.ticket_id,
      bf.ticket_number_snapshot,
      bf.department_id,
      bd.name AS department_name_snapshot,
      bf.language,
      bf.rating,
      bf.overall_score,
      bf.categories,
      bf.comments,
      bf.answers,
      bf.is_complaint,
      bf.complaint_reasons,
      bf.complaint_status,
      bf.idempotency_key,
      bf.submitted_at,
      coalesce(bfq.questions, gtv.questions, '[]'::jsonb) AS resolved_questions
    FROM public.branch_feedback bf
    LEFT JOIN public.branch_departments bd
      ON bd.branch_id = v_branch_id
     AND bd.department_id = bf.department_id
    LEFT JOIN public.branch_feedback_questionnaires bfq
      ON bfq.branch_id = v_branch_id
     AND bfq.questionnaire_id = bf.questionnaire_id
    LEFT JOIN public.global_feedback_template_versions gtv
      ON gtv.id = coalesce(bf.questionnaire_version_id, v_default_ver_id)
    WHERE bf.branch_id = v_branch_id
      AND bf.origin_source = 'cloud_qr'
      AND (p_qr_since IS NULL OR bf.submitted_at > p_qr_since)
    ORDER BY bf.submitted_at ASC, bf.id ASC
    LIMIT v_limit
  LOOP
    v_q_questions := coalesce(v_sub.resolved_questions, '[]'::jsonb);
    v_answers_out := '[]'::jsonb;

    IF v_sub.answers IS NOT NULL
       AND pg_catalog.jsonb_typeof(v_sub.answers) = 'array'
       AND pg_catalog.jsonb_array_length(v_sub.answers) > 0
    THEN
      FOR v_ans_elem IN SELECT value FROM pg_catalog.jsonb_array_elements(v_sub.answers) AS value LOOP
        IF pg_catalog.jsonb_typeof(v_ans_elem) <> 'object' THEN
          CONTINUE;
        END IF;

        v_q_key := coalesce(
          nullif(trim(v_ans_elem ->> 'questionKey'), ''),
          nullif(trim(v_ans_elem ->> 'question_key'), '')
        );
        IF v_q_key IS NULL THEN
          CONTINUE;
        END IF;

        SELECT q
        INTO v_q_def
        FROM pg_catalog.jsonb_array_elements(v_q_questions) AS q
        WHERE lower(trim(coalesce(q ->> 'questionKey', q ->> 'question_key', ''))) = lower(v_q_key)
        LIMIT 1;

        v_q_type := lower(coalesce(
          nullif(trim(v_ans_elem ->> 'questionType'), ''),
          nullif(trim(v_ans_elem ->> 'question_type'), ''),
          nullif(trim(coalesce(v_q_def ->> 'questionType', v_q_def ->> 'question_type', '')), ''),
          'free_text'
        ));

        v_q_id := CASE
          WHEN trim(coalesce(v_ans_elem ->> 'questionId', v_ans_elem ->> 'question_id', v_q_def ->> 'id', '')) ~ v_uuid_regex
            THEN trim(coalesce(v_ans_elem ->> 'questionId', v_ans_elem ->> 'question_id', v_q_def ->> 'id'))::uuid
          ELSE NULL
        END;

        v_q_label := CASE
          WHEN pg_catalog.jsonb_typeof(coalesce(v_ans_elem -> 'questionLabelSnapshot', v_ans_elem -> 'question_label_snapshot', v_q_def -> 'label')) = 'object'
            THEN coalesce(v_ans_elem -> 'questionLabelSnapshot', v_ans_elem -> 'question_label_snapshot', v_q_def -> 'label')
          ELSE '{}'::jsonb
        END;

        v_num_val := CASE
          WHEN trim(coalesce(v_ans_elem ->> 'numericValue', v_ans_elem ->> 'numeric_value', '')) ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN trim(coalesce(v_ans_elem ->> 'numericValue', v_ans_elem ->> 'numeric_value'))::numeric
          ELSE NULL
        END;

        v_bool_val := CASE
          WHEN lower(trim(coalesce(v_ans_elem ->> 'booleanValue', v_ans_elem ->> 'boolean_value', ''))) IN ('true', 'false')
            THEN lower(trim(coalesce(v_ans_elem ->> 'booleanValue', v_ans_elem ->> 'boolean_value')))::boolean
          ELSE NULL
        END;

        v_opt_vals := CASE
          WHEN pg_catalog.jsonb_typeof(coalesce(v_ans_elem -> 'optionValues', v_ans_elem -> 'option_values')) = 'array'
            THEN coalesce(v_ans_elem -> 'optionValues', v_ans_elem -> 'option_values')
          ELSE NULL
        END;

        v_text_val := private.redact_public_pii(
          coalesce(v_ans_elem ->> 'textValue', v_ans_elem ->> 'text_value'),
          1000
        );

        IF trim(coalesce(v_ans_elem ->> 'normalizedScore', v_ans_elem ->> 'normalized_score', '')) ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
          v_norm_score := trim(coalesce(v_ans_elem ->> 'normalizedScore', v_ans_elem ->> 'normalized_score'))::numeric;
        ELSIF v_q_type IN ('rating', 'emoji') AND v_num_val IS NOT NULL THEN
          v_max_stars := coalesce(
            CASE
              WHEN trim(coalesce(v_q_def -> 'config' ->> 'maxStars', v_q_def -> 'config' ->> 'scale', '')) ~ '^[0-9]+$'
                THEN GREATEST(1, trim(coalesce(v_q_def -> 'config' ->> 'maxStars', v_q_def -> 'config' ->> 'scale'))::numeric)
              ELSE 5
            END,
            5
          );
          v_norm_score := round((v_num_val / v_max_stars) * 100.0, 2);
        ELSIF v_q_type = 'numeric_scale' AND v_num_val IS NOT NULL THEN
          v_scale_min := coalesce(CASE WHEN trim(coalesce(v_q_def -> 'config' ->> 'min', '')) ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (v_q_def -> 'config' ->> 'min')::numeric ELSE 0 END, 0);
          v_scale_max := coalesce(CASE WHEN trim(coalesce(v_q_def -> 'config' ->> 'max', '')) ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (v_q_def -> 'config' ->> 'max')::numeric ELSE 10 END, 10);
          v_norm_score := CASE
            WHEN v_scale_max > v_scale_min THEN round(((v_num_val - v_scale_min) / (v_scale_max - v_scale_min)) * 100.0, 2)
            ELSE NULL
          END;
        ELSIF v_q_type = 'yes_no' AND v_bool_val IS NOT NULL THEN
          v_norm_score := CASE WHEN v_bool_val THEN 100.0 ELSE 0.0 END;
        ELSE
          v_norm_score := NULL;
        END IF;

        v_complaint_flag := coalesce(
          CASE
            WHEN lower(trim(coalesce(v_ans_elem ->> 'isComplaintFlag', v_ans_elem ->> 'is_complaint_flag', ''))) IN ('true', 'false')
              THEN lower(trim(coalesce(v_ans_elem ->> 'isComplaintFlag', v_ans_elem ->> 'is_complaint_flag')))::boolean
            ELSE NULL
          END,
          (v_q_type IN ('rating', 'emoji') AND v_num_val IS NOT NULL AND v_num_val <= 2),
          false
        );

        v_answers_out := v_answers_out || jsonb_build_array(
          jsonb_build_object(
            'questionId', v_q_id,
            'questionKey', v_q_key,
            'questionType', v_q_type,
            'questionLabelSnapshot', v_q_label,
            'numericValue', v_num_val,
            'normalizedScore', v_norm_score,
            'booleanValue', v_bool_val,
            'optionValues', v_opt_vals,
            'textValue', v_text_val,
            'isComplaintFlag', v_complaint_flag
          )
        );
      END LOOP;
    ELSE
      -- Legacy v1 QR token submissions (public_submit_ticket_feedback) compatibility synthesis
      IF v_sub.rating IS NOT NULL THEN
        v_answers_out := v_answers_out || jsonb_build_array(
          jsonb_build_object(
            'questionId', '00000000-0000-4000-8000-00000000f201'::uuid,
            'questionKey', 'overall_experience',
            'questionType', 'emoji',
            'questionLabelSnapshot', jsonb_build_object('en', 'How satisfied are you with our overall service?'),
            'numericValue', v_sub.rating,
            'normalizedScore', round((v_sub.rating::numeric / 5.0) * 100.0, 2),
            'booleanValue', NULL,
            'optionValues', NULL,
            'textValue', NULL,
            'isComplaintFlag', (v_sub.rating <= 2)
          )
        );
      END IF;

      IF v_sub.comments IS NOT NULL AND trim(v_sub.comments) <> '' THEN
        v_answers_out := v_answers_out || jsonb_build_array(
          jsonb_build_object(
            'questionId', '00000000-0000-4000-8000-00000000f205'::uuid,
            'questionKey', 'comments',
            'questionType', 'free_text',
            'questionLabelSnapshot', jsonb_build_object('en', 'Additional comments or suggestions (optional)'),
            'numericValue', NULL,
            'normalizedScore', NULL,
            'booleanValue', NULL,
            'optionValues', NULL,
            'textValue', private.redact_public_pii(v_sub.comments, 1000),
            'isComplaintFlag', false
          )
        );
      END IF;
    END IF;

    v_mapped_complaint_status := CASE
      WHEN NOT coalesce(v_sub.is_complaint, false) THEN 'none'
      WHEN lower(trim(coalesce(v_sub.complaint_status, ''))) IN ('resolved', 'closed', 'dismissed') THEN 'resolved'
      WHEN lower(trim(coalesce(v_sub.complaint_status, ''))) IN ('reviewed', 'in_review', 'in_progress', 'escalated') THEN 'reviewed'
      ELSE 'open'
    END;

    v_submissions := v_submissions || jsonb_build_array(
      jsonb_build_object(
        'id', coalesce(v_sub.submission_id, v_sub.id),
        'branchId', v_branch_id,
        'questionnaireId', v_sub.questionnaire_id,
        'questionnaireVersionId', v_sub.questionnaire_version_id,
        'ticketId', v_sub.ticket_id,
        'ticketNumberSnapshot', v_sub.ticket_number_snapshot,
        'departmentId', v_sub.department_id,
        'departmentNameSnapshot', v_sub.department_name_snapshot,
        'serviceId', NULL,
        'serviceNameSnapshot', NULL,
        'isAnonymous', (v_sub.ticket_id IS NULL),
        'language', coalesce(nullif(trim(v_sub.language), ''), 'en'),
        'overallScore', CASE
          WHEN v_sub.overall_score IS NOT NULL THEN v_sub.overall_score
          WHEN v_sub.rating IS NOT NULL THEN round((v_sub.rating::numeric / 5.0) * 100.0, 2)
          ELSE NULL
        END,
        'ratingEquivalent', CASE
          WHEN v_sub.rating IS NOT NULL THEN v_sub.rating::numeric
          ELSE NULL
        END,
        'isComplaint', coalesce(v_sub.is_complaint, false),
        'complaintReasons', to_jsonb(coalesce(v_sub.complaint_reasons, '{}'::text[])),
        'complaintStatus', v_mapped_complaint_status,
        'idempotencyKey', v_sub.idempotency_key,
        'submittedAt', to_char(v_sub.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'answers', v_answers_out
      )
    );

    v_qr_max_ts := v_sub.submitted_at;
  END LOOP;

  IF v_qr_max_ts IS NOT NULL THEN
    v_qr_cursor := to_char(v_qr_max_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  ELSIF p_qr_since IS NOT NULL THEN
    v_qr_cursor := to_char(p_qr_since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  ELSE
    v_qr_cursor := NULL;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'branch_id', v_branch_id,
    'installation_id', p_installation_id,
    'globalTemplates', v_templates,
    'qrSubmissions', v_submissions,
    'templatesCursor', v_templates_cursor,
    'qrCursor', v_qr_cursor,
    'server_time', now()
  );
END;
$$;

ALTER FUNCTION public.get_branch_feedback_sync_payload(UUID, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_branch_feedback_sync_payload(UUID, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_branch_feedback_sync_payload(UUID, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER) TO service_role;

COMMIT;
