-- ============================================================================
-- Migration: 20261215000400_align_pii_validation_and_redact_feedback_ingestion.sql
-- Description: Wave 2.1 — PII Protection & Cross-Repository Contract Alignment.
--
-- Changes:
--   1. Pre-flight ownership & BYPASSRLS assertion on owner role `postgres`.
--   2. Synchronizes `private.jsonb_contains_prohibited_pii(JSONB)` with the
--      canonical 47-key union (Portal 32 + Universal 15 secret keys) using
--      normalized recursive key matching (`lower + trim + strip [-_[:space:]]+`)
--      across `payload`, `metadata`, and `actor`.
--   3. Upgrades `private.redact_public_pii(TEXT, INTEGER)` to redact
--      recognizable credentials/secrets (PEM keys, URL credentials, JWTs,
--      `inst_live_`/`inst_test_`, `ACT-`, Supabase/provider API keys, Bearer/Basic,
--      explicit secret assignments) in addition to CNICs, emails, and phones,
--      running redaction BEFORE final length capping.
--   4. Adds `private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB)` to
--      redact legacy `feedback.submitted` (`payload.comments`) and v2
--      `feedback.submission_created` (`payload.answers[].text_value`) prior to
--      database persistence.
--   5. Updates `private.reject_prohibited_pii_in_ingested_event()` BEFORE INSERT
--      trigger on `public.ingested_events` to enforce the 47-key prohibition
--      (SQLSTATE `42201`) and redact feedback payloads even on direct inserts.
--   6. Updates `public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER)`
--      to apply `private.sanitize_ingested_feedback_payload` before inserting
--      into `public.ingested_events`, so sanitized content is stored consistently
--      in both `ingested_events.payload` and `branch_feedback` projections
--      (comments + answers) while preserving 100% of C-1/C-2/C-4/H-4/H-5/H-6.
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
-- 1. CANONICAL 47-KEY RECURSIVE SQL-LAYER PII & SECRET KEY DETECTOR
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;

CREATE OR REPLACE FUNCTION private.jsonb_contains_prohibited_pii(
  p_value JSONB
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  WITH RECURSIVE nodes(val) AS (
    SELECT p_value
    WHERE p_value IS NOT NULL
      AND pg_catalog.jsonb_typeof(p_value) IN ('object', 'array')
    UNION ALL
    SELECT child.val
    FROM nodes n
    CROSS JOIN LATERAL (
      SELECT e.value AS val
      FROM pg_catalog.jsonb_each(n.val) AS e
      WHERE pg_catalog.jsonb_typeof(n.val) = 'object'
        AND pg_catalog.jsonb_typeof(e.value) IN ('object', 'array')
      UNION ALL
      SELECT elem AS val
      FROM pg_catalog.jsonb_array_elements(n.val) AS elem
      WHERE pg_catalog.jsonb_typeof(n.val) = 'array'
        AND pg_catalog.jsonb_typeof(elem) IN ('object', 'array')
    ) child
  )
  SELECT EXISTS (
    SELECT 1
    FROM nodes n
    CROSS JOIN LATERAL pg_catalog.jsonb_object_keys(n.val) AS k
    WHERE pg_catalog.jsonb_typeof(n.val) = 'object'
      AND pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.btrim(k)), '[-_[:space:]]+', '', 'g') = ANY (ARRAY[
        -- Direct patient & person identifiers (PII) — 11 keys
        'patientname',
        'name',
        'applicantname',
        'customername',
        'citizenname',
        'respondentname',
        'complainantname',
        'fullname',
        'firstname',
        'lastname',
        'fathername',
        -- Direct phone, national ID & email identifiers (PII) — 11 keys
        'patientphone',
        'phone',
        'phonenumber',
        'mobile',
        'mobilenumber',
        'contactnumber',
        'cnic',
        'nationalid',
        'email',
        'emailaddress',
        'patientemail',
        -- Authentication secrets, passwords & PINs — 9 keys
        'password',
        'encryptedpassword',
        'passwordhash',
        'userpassword',
        'passphrase',
        'pin',
        'userpin',
        'devicepin',
        'authpin',
        -- Workstation, device, login, OAuth & security tokens — 10 keys
        'devicetoken',
        'devicelogintoken',
        'operatorlogintoken',
        'viewtoken',
        'sessiontoken',
        'accesstoken',
        'refreshtoken',
        'authtoken',
        'authenticationtoken',
        'bearertoken',
        -- Cryptographic & API secrets — 6 keys
        'apikey',
        'secret',
        'clientsecret',
        'apisecret',
        'sharedsecret',
        'privatekey'
      ])
  );
$$;

ALTER FUNCTION private.jsonb_contains_prohibited_pii(JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.jsonb_contains_prohibited_pii(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.jsonb_contains_prohibited_pii(JSONB) TO service_role;

-- ============================================================================
-- 2. ENHANCED FEEDBACK PII & CREDENTIAL REDACTION HELPERS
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
  v_pre_cap INTEGER := GREATEST(v_cap * 4, 4000);
BEGIN
  IF p_text IS NULL THEN
    RETURN NULL;
  END IF;

  -- Strip non-NUL ASCII control characters (PG text forbids NUL; keep \t, \n, \r), trim, and bound before regex passes
  v_clean := regexp_replace(p_text, E'[\\x01-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]', '', 'g');
  v_clean := nullif(btrim(substring(v_clean FROM 1 FOR v_pre_cap)), '');
  IF v_clean IS NULL THEN
    RETURN NULL;
  END IF;

  -- 1. Redact recognizable credentials & secrets BEFORE email/phone passes
  v_clean := regexp_replace(
    v_clean,
    '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----',
    '[REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----',
    '[REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '(https?|postgres(?:ql)?|mysql|redis|amqps?|ftp)://[^[:space:]/@:]+:[^[:space:]@]+@',
    '\1://[REDACTED]@',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '\yeyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}',
    '[REDACTED]',
    'g'
  );
  v_clean := regexp_replace(
    v_clean,
    '\yinst_(?:live|test)_[A-Za-z0-9_-]{6,}',
    '[REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '\yACT-[A-Za-z0-9]{4,}-[A-Za-z0-9]{4,}\y',
    '[REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '\ysb_(?:secret|publishable)_[A-Za-z0-9_-]{12,}',
    '[REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '\ysbp_[A-Za-z0-9]{20,}',
    '[REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '\y(Bearer|Basic)[[:space:]]+[A-Za-z0-9._~+/=-]{8,}',
    '\1 [REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '\y(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})',
    '[REDACTED]',
    'g'
  );
  v_clean := regexp_replace(
    v_clean,
    '\y(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})',
    '[REDACTED]',
    'g'
  );
  v_clean := regexp_replace(
    v_clean,
    '\y(?:AKIA|ASIA)[0-9A-Z]{16}\y',
    '[REDACTED]',
    'g'
  );
  v_clean := regexp_replace(
    v_clean,
    '\yAIza[0-9A-Za-z_-]{35}\y',
    '[REDACTED]',
    'g'
  );
  v_clean := regexp_replace(
    v_clean,
    '\yxox[baprs]-[A-Za-z0-9-]{10,}',
    '[REDACTED]',
    'g'
  );
  -- Explicit key=value / key:value secret assignments (excludes bare "token" for queue ticket tokens)
  v_clean := regexp_replace(
    v_clean,
    '\y((?:user_?|encrypted_?)?password|passwd|passphrase|api[_-]?key|api[_-]?secret|client[_-]?secret|shared[_-]?secret|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|auth(?:entication)?[_-]?token|bearer[_-]?token|device[_-]?(?:login[_-]?)?token|operator[_-]?login[_-]?token|view[_-]?token|x-branch-key|x-api-key)[[:space:]]*[:=][[:space:]]*["'']?[^[:space:],;''"`]{4,}["'']?',
    '\1=[REDACTED]',
    'gi'
  );
  v_clean := regexp_replace(
    v_clean,
    '\y((?:user|device|auth)[_-]?pin|pin)[[:space:]]*[:=][[:space:]]*["'']?[0-9]{4,8}["'']?',
    '\1=[REDACTED]',
    'gi'
  );

  -- 2. Redact Pakistani CNIC (12345-1234567-1 or 12345 1234567 1)
  v_clean := regexp_replace(v_clean, '\y\d{5}[[:space:]-]+\d{7}[[:space:]-]+\d\y', '[REDACTED]', 'g');
  -- 3. Redact email addresses
  v_clean := regexp_replace(v_clean, '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}', '[REDACTED]', 'g');
  -- 4. Redact international, parenthesized, spaced, and hyphenated phone numbers (9..15 digits)
  v_clean := regexp_replace(v_clean, '\+?\(?\d(?:[[:space:]().-]*\d){8,14}', '[REDACTED]', 'g');
  -- 5. Redact bare digit sequences of 9..15 digits
  v_clean := regexp_replace(v_clean, '\y\d{9,15}\y', '[REDACTED]', 'g');

  RETURN nullif(btrim(left(v_clean, v_cap)), '');
END;
$$;

ALTER FUNCTION private.redact_public_pii(TEXT, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.redact_public_pii(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.redact_public_pii(TEXT, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION private.sanitize_ingested_feedback_payload(
  p_aggregate_type TEXT,
  p_event_type TEXT,
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_agg TEXT := pg_catalog.lower(pg_catalog.btrim(coalesce(p_aggregate_type, '')));
  v_evt TEXT := pg_catalog.lower(pg_catalog.btrim(coalesce(p_event_type, '')));
  v_redacted TEXT;
  v_answers JSONB;
BEGIN
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RETURN p_payload;
  END IF;

  -- Legacy v1 feedback.submitted: redact payload.comments before persistence
  IF v_agg = 'feedback' AND v_evt = 'feedback.submitted' THEN
    IF (p_payload ? 'comments') AND pg_catalog.jsonb_typeof(p_payload -> 'comments') = 'string' THEN
      v_redacted := private.redact_public_pii(p_payload ->> 'comments', 1000);
      RETURN pg_catalog.jsonb_set(
        p_payload,
        ARRAY['comments'],
        CASE WHEN v_redacted IS NULL THEN 'null'::jsonb ELSE pg_catalog.to_jsonb(v_redacted) END,
        false
      );
    END IF;
    RETURN p_payload;
  END IF;

  -- Universal Feedback v2 feedback.submission_created: redact payload.answers[].text_value before persistence
  IF v_agg = 'feedback_submission' AND v_evt = 'feedback.submission_created' THEN
    IF (p_payload ? 'answers') AND pg_catalog.jsonb_typeof(p_payload -> 'answers') = 'array' THEN
      SELECT coalesce(
        pg_catalog.jsonb_agg(
          CASE
            WHEN pg_catalog.jsonb_typeof(item.elem) = 'object'
              AND (item.elem ? 'text_value')
              AND pg_catalog.jsonb_typeof(item.elem -> 'text_value') = 'string'
            THEN pg_catalog.jsonb_set(
              item.elem,
              ARRAY['text_value'],
              CASE
                WHEN private.redact_public_pii(item.elem ->> 'text_value', 1000) IS NULL
                  THEN 'null'::jsonb
                ELSE pg_catalog.to_jsonb(private.redact_public_pii(item.elem ->> 'text_value', 1000))
              END,
              false
            )
            ELSE item.elem
          END
          ORDER BY item.ord
        ),
        '[]'::jsonb
      )
      INTO v_answers
      FROM pg_catalog.jsonb_array_elements(p_payload -> 'answers') WITH ORDINALITY AS item(elem, ord);

      RETURN pg_catalog.jsonb_set(p_payload, ARRAY['answers'], v_answers, false);
    END IF;
    RETURN p_payload;
  END IF;

  RETURN p_payload;
END;
$$;

ALTER FUNCTION private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.sanitize_ingested_feedback_payload(TEXT, TEXT, JSONB) TO service_role;

-- Defense-in-depth table boundary trigger on public.ingested_events:
--   1. Rejects any canonical prohibited PII/secret key across payload, metadata, actor (42201).
--   2. Redacts feedback text fields before storage even on direct table inserts.
CREATE OR REPLACE FUNCTION private.reject_prohibited_pii_in_ingested_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF private.jsonb_contains_prohibited_pii(NEW.payload)
     OR private.jsonb_contains_prohibited_pii(NEW.metadata)
     OR private.jsonb_contains_prohibited_pii(NEW.actor)
  THEN
    RAISE EXCEPTION 'Event rejected: prohibited PII or sensitive secret field detected.'
      USING errcode = '42201';
  END IF;

  NEW.payload := private.sanitize_ingested_feedback_payload(NEW.aggregate_type, NEW.event_type, NEW.payload);

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.reject_prohibited_pii_in_ingested_event() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.reject_prohibited_pii_in_ingested_event() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS ingested_events_reject_pii_trg ON public.ingested_events;
CREATE TRIGGER ingested_events_reject_pii_trg
  BEFORE INSERT ON public.ingested_events
  FOR EACH ROW
  EXECUTE FUNCTION private.reject_prohibited_pii_in_ingested_event();

-- ============================================================================
-- 3. public.ingest_branch_event_batch WITH PRE-PERSISTENCE FEEDBACK REDACTION
-- ============================================================================
CREATE OR REPLACE FUNCTION public.ingest_branch_event_batch(
  p_installation_id UUID,
  p_events JSONB,
  p_client_ip TEXT DEFAULT NULL,
  p_protocol_version INTEGER DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_branch_id UUID;
  v_status public.branch_installation_status;
  v_revoked_at TIMESTAMPTZ;
  v_min_protocol_version INTEGER;
  v_effective_protocol_version INTEGER;
  v_protocol_version INTEGER := coalesce(p_protocol_version, 1);
  v_batch_size INTEGER := 0;
  v_raw_event JSONB;
  v_raw_branch_id TEXT;
  v_raw_inst_id TEXT;
  v_raw_event_id TEXT;
  v_raw_agg_id TEXT;
  v_raw_agg_type TEXT;
  v_raw_event_type TEXT;
  v_raw_seq_text TEXT;
  v_raw_occurred_at TEXT;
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
  v_existing_event_branch UUID;
  v_current_watermark BIGINT;
  v_agg_key TEXT;
  v_is_ticket_placeholder BOOLEAN;
  v_stale_aggregates TEXT[] := '{}';
  v_accepted_ids UUID[] := '{}';
  v_accepted_count INTEGER := 0;
  v_duplicate_count INTEGER := 0;
  v_stale_count INTEGER := 0;
  v_stale_events JSONB := '[]'::jsonb;
  v_inserted BOOLEAN;
  v_summary_date DATE;
  v_wait_sec INTEGER;
  v_serv_sec INTEGER;
  v_dept_id UUID;
  v_counter_id UUID;
  v_ticket_number TEXT;
  v_has_ticket_number BOOLEAN;
  v_ticket_priority TEXT;
  v_ticket_call_count INTEGER;
  v_raw_ticket_status TEXT;
  v_ticket_status TEXT;
  v_issued_at TIMESTAMPTZ;
  v_called_at TIMESTAMPTZ;
  v_served_at TIMESTAMPTZ;
  v_completed_at TIMESTAMPTZ;
  v_qr_hash CHAR(64);
  v_fb_dept_id UUID;
  v_fb_ticket_id UUID;
  v_fb_idempotency UUID;
  v_fb_rating INTEGER;
  v_fb_categories TEXT[];
  v_fb_comments TEXT;
  v_fb_channel TEXT;
  v_fb_submitted_at TIMESTAMPTZ;
  v_fb_is_complaint BOOLEAN;
  v_fb_complaint_status TEXT;
  v_fb_target_id UUID;
  v_q_obj JSONB;
  v_v_obj JSONB;
  v_q_questions JSONB;
  v_q_ver INTEGER;
  v_q_supported_langs TEXT[];
  v_q_channels TEXT[];
  v_sentinel_dept CONSTANT UUID := '00000000-0000-0000-0000-000000000000'::uuid;
  v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF v_protocol_version NOT IN (1, 2) THEN
    RAISE EXCEPTION 'Invalid sync protocol version %. Supported versions: 1, 2.', v_protocol_version
      USING errcode = '22023';
  END IF;

  -- Strict payload validation: NEVER coerce NULL or non-array payloads into an empty heartbeat
  IF p_events IS NULL OR pg_catalog.jsonb_typeof(p_events) <> 'array' THEN
    RAISE EXCEPTION 'p_events must be a JSON array.' USING errcode = '22023';
  END IF;

  v_batch_size := pg_catalog.jsonb_array_length(p_events);

  IF v_batch_size > 100 THEN
    RAISE EXCEPTION 'Batch exceeds maximum limit of 100 events.' USING errcode = '22023';
  END IF;

  -- Lock installation row to serialize protocol ratchet & verify H-4 lifecycle status atomically
  SELECT branch_id, status, revoked_at, sync_protocol_version
  INTO v_branch_id, v_status, v_revoked_at, v_min_protocol_version
  FROM public.branch_installations
  WHERE id = p_installation_id
  FOR UPDATE;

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

  -- Protocol version ratchet: once upgraded to v2, reject downgraded v1 without
  -- revoking credentials or modifying installation status.
  IF v_protocol_version < v_min_protocol_version THEN
    RAISE EXCEPTION 'SYNC_PROTOCOL_DOWNGRADE_REJECTED: Sync protocol v% is rejected after installation upgraded to v%.',
      v_protocol_version, v_min_protocol_version
      USING errcode = '40303';
  END IF;

  -- ==========================================================================
  -- Atomic pre-validation pass over ALL events before any journal/projection write:
  --   1. Structural object & envelope validation (22023)
  --   2. C-1 cross-branch spoofing prevention (40302)
  --   3. H-5 installation identity verification (40304)
  --   4. H-5 recursive SQL-layer PII & secret rejection across payload, metadata, actor (42201)
  -- ==========================================================================
  FOR v_raw_event IN SELECT * FROM pg_catalog.jsonb_array_elements(p_events) LOOP
    IF v_raw_event IS NULL OR pg_catalog.jsonb_typeof(v_raw_event) <> 'object' THEN
      RAISE EXCEPTION 'Each event entry must be a JSON object.' USING errcode = '22023';
    END IF;

    -- C-1: Cross-branch spoofing check
    IF (v_raw_event ? 'branch_id') AND (v_raw_event -> 'branch_id') <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'branch_id') <> 'string' THEN
        RAISE EXCEPTION 'Cross-branch spoofing rejected.' USING errcode = '40302';
      END IF;
      v_raw_branch_id := trim(coalesce(v_raw_event ->> 'branch_id', ''));
      IF v_raw_branch_id = '' OR v_raw_branch_id !~ v_uuid_regex OR v_raw_branch_id::uuid <> v_branch_id THEN
        RAISE EXCEPTION 'Cross-branch spoofing rejected.' USING errcode = '40302';
      END IF;
    END IF;

    -- H-5: Installation identity verification (every non-null submitted installation_id MUST match)
    IF (v_raw_event ? 'installation_id') AND (v_raw_event -> 'installation_id') <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'installation_id') <> 'string' THEN
        RAISE EXCEPTION 'Installation identity mismatch rejected.' USING errcode = '40304';
      END IF;
      v_raw_inst_id := v_raw_event ->> 'installation_id';
      IF v_raw_inst_id IS NULL OR v_raw_inst_id !~ v_uuid_regex OR v_raw_inst_id::uuid <> p_installation_id THEN
        RAISE EXCEPTION 'Installation identity mismatch rejected.' USING errcode = '40304';
      END IF;
    END IF;

    -- Required envelope field validation (avoid raw PostgreSQL cast/check errors)
    v_raw_event_id := trim(coalesce(v_raw_event ->> 'event_id', ''));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'event_id') <> 'string' OR v_raw_event_id !~ v_uuid_regex THEN
      RAISE EXCEPTION 'Invalid or missing event_id.' USING errcode = '22023';
    END IF;

    v_raw_agg_id := trim(coalesce(v_raw_event ->> 'aggregate_id', ''));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'aggregate_id') <> 'string' OR v_raw_agg_id !~ v_uuid_regex THEN
      RAISE EXCEPTION 'Invalid or missing aggregate_id.' USING errcode = '22023';
    END IF;

    v_raw_agg_type := lower(trim(coalesce(v_raw_event ->> 'aggregate_type', '')));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'aggregate_type') <> 'string'
       OR v_raw_agg_type NOT IN (
         'ticket',
         'counter',
         'department',
         'dispenser',
         'sequence_reset',
         'branch_sync',
         'feedback',
         'feedback_submission',
         'feedback_questionnaire',
         'feedback_complaint'
       ) THEN
      RAISE EXCEPTION 'Unsupported or missing aggregate_type.' USING errcode = '22023';
    END IF;

    v_raw_event_type := lower(trim(coalesce(v_raw_event ->> 'event_type', '')));
    IF pg_catalog.jsonb_typeof(v_raw_event -> 'event_type') <> 'string'
       OR char_length(v_raw_event_type) < 3
       OR char_length(v_raw_event_type) > 80 THEN
      RAISE EXCEPTION 'Invalid or missing event_type.' USING errcode = '22023';
    END IF;

    IF (v_raw_event ? 'schema_version') AND (v_raw_event -> 'schema_version') <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'schema_version') <> 'string'
         OR char_length(trim(coalesce(v_raw_event ->> 'schema_version', ''))) NOT BETWEEN 1 AND 20 THEN
        RAISE EXCEPTION 'Invalid schema_version.' USING errcode = '22023';
      END IF;
    END IF;

    IF (v_raw_event ? 'aggregate_sequence') AND (v_raw_event -> 'aggregate_sequence') <> 'null'::jsonb THEN
      v_raw_seq_text := trim(coalesce(v_raw_event ->> 'aggregate_sequence', ''));
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'aggregate_sequence') NOT IN ('number', 'string')
         OR v_raw_seq_text !~ '^[0-9]{1,19}$' THEN
        RAISE EXCEPTION 'Invalid aggregate_sequence.' USING errcode = '22023';
      END IF;
      BEGIN
        IF v_raw_seq_text::bigint < 0 THEN
          RAISE EXCEPTION 'Invalid aggregate_sequence.' USING errcode = '22023';
        END IF;
      EXCEPTION WHEN numeric_value_out_of_range OR invalid_text_representation THEN
        RAISE EXCEPTION 'Invalid aggregate_sequence.' USING errcode = '22023';
      END;
    END IF;

    IF (v_raw_event ? 'occurred_at') AND (v_raw_event -> 'occurred_at') <> 'null'::jsonb THEN
      v_raw_occurred_at := trim(coalesce(v_raw_event ->> 'occurred_at', ''));
      IF pg_catalog.jsonb_typeof(v_raw_event -> 'occurred_at') <> 'string'
         OR v_raw_occurred_at = ''
         OR private.safe_parse_timestamptz(v_raw_occurred_at, NULL) IS NULL THEN
        RAISE EXCEPTION 'Invalid occurred_at timestamp.' USING errcode = '22023';
      END IF;
    END IF;

    IF (v_raw_event ? 'payload')
       AND (v_raw_event -> 'payload') <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(v_raw_event -> 'payload') <> 'object' THEN
      RAISE EXCEPTION 'Event payload must be a JSON object.' USING errcode = '22023';
    END IF;

    IF (v_raw_event ? 'actor')
       AND (v_raw_event -> 'actor') <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(v_raw_event -> 'actor') <> 'object' THEN
      RAISE EXCEPTION 'Event actor must be a JSON object.' USING errcode = '22023';
    END IF;

    IF (v_raw_event ? 'metadata')
       AND (v_raw_event -> 'metadata') <> 'null'::jsonb
       AND pg_catalog.jsonb_typeof(v_raw_event -> 'metadata') <> 'object' THEN
      RAISE EXCEPTION 'Event metadata must be a JSON object.' USING errcode = '22023';
    END IF;

    -- H-5: Defense-in-depth SQL-layer PII & secret validation
    IF private.jsonb_contains_prohibited_pii(v_raw_event -> 'payload')
       OR private.jsonb_contains_prohibited_pii(v_raw_event -> 'metadata')
       OR private.jsonb_contains_prohibited_pii(v_raw_event -> 'actor')
    THEN
      RAISE EXCEPTION 'Event rejected: prohibited PII or sensitive secret field detected.'
        USING errcode = '42201';
    END IF;
  END LOOP;

  -- ==========================================================================
  -- Main ingestion & projection loop (C-4 watermarks, idempotency, projections)
  -- ==========================================================================
  FOR v_event IN SELECT * FROM pg_catalog.jsonb_to_recordset(p_events) AS x(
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
    v_schema_version := coalesce(nullif(trim(coalesce(v_event.schema_version, '')), ''), '1.0.0');
    v_occurred_at := coalesce(v_event.occurred_at, now());
    v_actor := coalesce(v_event.actor, '{}'::jsonb);
    v_payload := coalesce(v_event.payload, '{}'::jsonb);
    v_metadata := coalesce(v_event.metadata, '{}'::jsonb);

    -- C-1: Cross-branch spoofing defense (second guard)
    IF v_event.branch_id IS NOT NULL AND v_event.branch_id <> v_branch_id THEN
      RAISE EXCEPTION 'Cross-branch spoofing rejected.' USING errcode = '40302';
    END IF;

    -- H-5: Installation identity defense (second guard)
    IF v_event.installation_id IS NOT NULL AND v_event.installation_id <> p_installation_id THEN
      RAISE EXCEPTION 'Installation identity mismatch rejected.' USING errcode = '40304';
    END IF;

    -- Idempotency check BEFORE stale-sequence evaluation so retries of already
    -- committed events are acknowledged as duplicates rather than flagged stale.
    SELECT branch_id
    INTO v_existing_event_branch
    FROM public.ingested_events
    WHERE event_id = v_event_id;

    IF FOUND THEN
      IF v_existing_event_branch <> v_branch_id THEN
        RAISE EXCEPTION 'Cross-branch event_id collision rejected.' USING errcode = '40302';
      END IF;
      v_accepted_ids := array_append(v_accepted_ids, v_event_id);
      v_duplicate_count := v_duplicate_count + 1;
      CONTINUE;
    END IF;

    -- Protocol v2 safe stale-sequence guard: check authoritative watermark BEFORE
    -- writing to public.ingested_events so stale events are NOT permanently burned
    -- by ingested_events(event_id) idempotency and can be re-sequenced and retried.
    IF v_protocol_version >= 2
      AND v_aggregate_type IN (
        'counter',
        'department',
        'ticket',
        'feedback_questionnaire',
        'feedback_complaint',
        'feedback_submission',
        'feedback'
      )
    THEN
      v_agg_key := v_aggregate_type || ':' || v_aggregate_id::text;
      v_current_watermark := private.get_aggregate_watermark(v_branch_id, v_aggregate_type, v_aggregate_id);

      v_is_ticket_placeholder := false;
      IF v_aggregate_type = 'ticket' AND v_event_type = 'ticket.created' THEN
        SELECT (ticket_number = 'UNKNOWN' OR department_id = v_sentinel_dept)
        INTO v_is_ticket_placeholder
        FROM public.branch_current_tickets
        WHERE branch_id = v_branch_id AND ticket_id = v_aggregate_id;
        v_is_ticket_placeholder := coalesce(v_is_ticket_placeholder, false);
      END IF;

      IF (
        (v_current_watermark IS NOT NULL AND v_aggregate_sequence <= v_current_watermark AND NOT v_is_ticket_placeholder)
        OR (v_agg_key = ANY(v_stale_aggregates))
      ) THEN
        IF NOT (v_agg_key = ANY(v_stale_aggregates)) THEN
          v_stale_aggregates := array_append(v_stale_aggregates, v_agg_key);
        END IF;

        v_stale_count := v_stale_count + 1;
        v_stale_events := v_stale_events || jsonb_build_array(
          jsonb_build_object(
            'event_id', v_event_id,
            'aggregate_type', v_aggregate_type,
            'aggregate_id', v_aggregate_id,
            'event_type', v_event_type,
            'incoming_sequence', v_aggregate_sequence,
            'current_watermark', coalesce(v_current_watermark, 0),
            'required_min_sequence', coalesce(v_current_watermark, 0) + 1,
            'code', CASE
              WHEN v_current_watermark IS NOT NULL AND v_aggregate_sequence <= v_current_watermark
                THEN 'STALE_AGGREGATE_SEQUENCE'
              ELSE 'STALE_AGGREGATE_FIFO_DEFERRED'
            END,
            'reason', CASE
              WHEN v_current_watermark IS NOT NULL AND v_aggregate_sequence <= v_current_watermark
                THEN format(
                  'Incoming aggregate_sequence (%s) is not greater than authoritative cloud watermark (%s). Advance local sequence and retry without quarantining.',
                  v_aggregate_sequence,
                  v_current_watermark
                )
              ELSE 'Event deferred behind an earlier stale-sequence event for the same aggregate. Refresh watermarks and retry in order.'
            END,
            'permanent', false,
            'retryable', true
          )
        );
        CONTINUE;
      END IF;
    END IF;

    -- Wave 2.1: Redact feedback PII & credentials BEFORE persisting to immutable ingested_events
    -- so ingested_events.payload and branch_feedback projections store sanitized text consistently.
    v_payload := private.sanitize_ingested_feedback_payload(v_aggregate_type, v_event_type, v_payload);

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

      -- Department Aggregate projection (with BIGINT aggregate_sequence & safe delete)
      IF v_aggregate_type = 'department' THEN
        IF v_event_type = 'department.deleted' THEN
          INSERT INTO public.branch_departments (
            branch_id, department_id, name, code, prefix, active, aggregate_sequence, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            left(coalesce(nullif(trim(v_payload ->> 'department_name'), ''), 'Department ' || left(v_aggregate_id::text, 8)), 120),
            left(coalesce(nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 30),
            left(coalesce(nullif(trim(v_payload ->> 'prefix'), ''), nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 20),
            false,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, department_id) DO UPDATE
          SET active = false,
              aggregate_sequence = excluded.aggregate_sequence,
              updated_at = now()
          WHERE public.branch_departments.aggregate_sequence <= excluded.aggregate_sequence;
        ELSE
          INSERT INTO public.branch_departments (
            branch_id, department_id, name, code, prefix, active, aggregate_sequence, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            left(coalesce(nullif(trim(v_payload ->> 'department_name'), ''), 'Department ' || v_aggregate_id::text), 120),
            left(coalesce(nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 30),
            left(coalesce(nullif(trim(v_payload ->> 'prefix'), ''), nullif(trim(v_payload ->> 'code'), ''), 'DEP'), 20),
            CASE WHEN lower(trim(coalesce(v_payload ->> 'active', ''))) IN ('true', 'false') THEN (v_payload ->> 'active')::boolean ELSE true END,
            v_aggregate_sequence,
            now()
          )
          ON CONFLICT (branch_id, department_id) DO UPDATE
          SET name = CASE
                WHEN nullif(trim(coalesce(v_payload ->> 'department_name', '')), '') IS NOT NULL
                  THEN excluded.name
                ELSE public.branch_departments.name
              END,
              code = CASE
                WHEN nullif(trim(coalesce(v_payload ->> 'code', '')), '') IS NOT NULL
                  THEN excluded.code
                ELSE public.branch_departments.code
              END,
              prefix = CASE
                WHEN nullif(trim(coalesce(v_payload ->> 'prefix', v_payload ->> 'code', '')), '') IS NOT NULL
                  THEN excluded.prefix
                ELSE public.branch_departments.prefix
              END,
              active = CASE
                WHEN lower(trim(coalesce(v_payload ->> 'active', ''))) IN ('true', 'false')
                  THEN excluded.active
                ELSE public.branch_departments.active
              END,
              aggregate_sequence = excluded.aggregate_sequence,
              updated_at = now()
          WHERE public.branch_departments.aggregate_sequence <= excluded.aggregate_sequence;
        END IF;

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

      -- Ticket Aggregate projection (C-4: strict sequence ordering, safe UPSERTs, ticket.updated support)
      ELSIF v_aggregate_type = 'ticket' THEN
        v_summary_date := (v_occurred_at AT TIME ZONE 'Asia/Karachi')::date;

        v_has_ticket_number := nullif(trim(coalesce(v_payload ->> 'ticket_number', '')), '') IS NOT NULL;
        v_ticket_number := left(coalesce(nullif(trim(coalesce(v_payload ->> 'ticket_number', '')), ''), 'UNKNOWN'), 30);

        v_dept_id := CASE
          WHEN v_event_type = 'ticket.transferred' THEN coalesce(
            CASE WHEN trim(coalesce(v_payload ->> 'to_department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'to_department_id')::uuid ELSE NULL END,
            CASE WHEN trim(coalesce(v_payload ->> 'transferred_to', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'transferred_to')::uuid ELSE NULL END,
            CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END
          )
          ELSE CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END
        END;

        v_counter_id := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'counter_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'assigned_counter_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'assigned_counter_id')::uuid ELSE NULL END
        );

        v_ticket_priority := nullif(left(trim(coalesce(v_payload ->> 'priority', '')), 30), '');
        v_ticket_call_count := CASE
          WHEN trim(coalesce(v_payload ->> 'call_count', '')) ~ '^[0-9]{1,6}$' THEN (v_payload ->> 'call_count')::int
          ELSE NULL
        END;

        v_qr_hash := CASE
          WHEN nullif(trim(coalesce(v_payload ->> 'qr_token_hash', '')), '') IS NOT NULL
            AND char_length(trim(v_payload ->> 'qr_token_hash')) <= 64
            THEN trim(v_payload ->> 'qr_token_hash')
          ELSE NULL
        END;

        v_issued_at := private.safe_parse_timestamptz(v_payload ->> 'issued_at', v_occurred_at);
        v_called_at := private.safe_parse_timestamptz(coalesce(v_payload ->> 'called_at', v_payload ->> 'recalled_at'), v_occurred_at);
        v_served_at := private.safe_parse_timestamptz(v_payload ->> 'served_at', v_occurred_at);
        v_completed_at := private.safe_parse_timestamptz(v_payload ->> 'completed_at', v_occurred_at);

        IF v_event_type = 'ticket.created' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            'waiting',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            ticket_number = CASE
              WHEN branch_current_tickets.aggregate_sequence < excluded.aggregate_sequence AND v_has_ticket_number THEN excluded.ticket_number
              WHEN branch_current_tickets.ticket_number = 'UNKNOWN' AND v_has_ticket_number THEN excluded.ticket_number
              ELSE branch_current_tickets.ticket_number
            END,
            department_id = CASE
              WHEN branch_current_tickets.aggregate_sequence < excluded.aggregate_sequence AND v_dept_id IS NOT NULL THEN v_dept_id
              WHEN branch_current_tickets.department_id = v_sentinel_dept AND v_dept_id IS NOT NULL THEN v_dept_id
              ELSE branch_current_tickets.department_id
            END,
            priority = CASE
              WHEN branch_current_tickets.aggregate_sequence < excluded.aggregate_sequence AND v_ticket_priority IS NOT NULL THEN v_ticket_priority
              WHEN branch_current_tickets.priority = 'normal' AND v_ticket_priority IS NOT NULL THEN v_ticket_priority
              ELSE branch_current_tickets.priority
            END,
            issued_at = LEAST(branch_current_tickets.issued_at, excluded.issued_at),
            qr_token_hash = coalesce(branch_current_tickets.qr_token_hash, excluded.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = GREATEST(branch_current_tickets.aggregate_sequence, excluded.aggregate_sequence),
            updated_at = now();

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_issued, last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_issued = branch_daily_summaries.total_tickets_issued + 1,
              last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
              updated_at = now();

        ELSIF v_event_type IN ('ticket.called', 'ticket.recalled') THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'called',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 1),
            v_issued_at,
            v_called_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'called',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = CASE
              WHEN v_ticket_call_count IS NOT NULL THEN v_ticket_call_count
              ELSE branch_current_tickets.call_count + 1
            END,
            called_at = excluded.called_at,
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

          IF v_event_type = 'ticket.called' THEN
            INSERT INTO public.branch_daily_summaries (
              branch_id, summary_date, total_tickets_called, last_event_at, updated_at
            ) VALUES (
              v_branch_id, v_summary_date, 1, v_occurred_at, now()
            )
            ON CONFLICT (branch_id, summary_date) DO UPDATE
            SET total_tickets_called = branch_daily_summaries.total_tickets_called + 1,
                last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
                updated_at = now();
          END IF;

        ELSIF v_event_type = 'ticket.serving' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'serving',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 1),
            v_issued_at,
            private.safe_parse_timestamptz(v_payload ->> 'called_at', NULL),
            v_served_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'serving',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            called_at = coalesce(excluded.called_at, branch_current_tickets.called_at),
            served_at = excluded.served_at,
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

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

          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, completed_at, aggregate_sequence,
            qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'completed',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 1),
            v_issued_at,
            private.safe_parse_timestamptz(v_payload ->> 'called_at', NULL),
            private.safe_parse_timestamptz(v_payload ->> 'served_at', NULL),
            v_completed_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'completed',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            called_at = coalesce(excluded.called_at, branch_current_tickets.called_at),
            served_at = coalesce(excluded.served_at, branch_current_tickets.served_at),
            completed_at = excluded.completed_at,
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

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
              last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
              updated_at = now();

        ELSIF v_event_type = 'ticket.skipped' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'skipped',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'skipped',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

          INSERT INTO public.branch_daily_summaries (
            branch_id, summary_date, total_tickets_skipped, last_event_at, updated_at
          ) VALUES (
            v_branch_id, v_summary_date, 1, v_occurred_at, now()
          )
          ON CONFLICT (branch_id, summary_date) DO UPDATE
          SET total_tickets_skipped = branch_daily_summaries.total_tickets_skipped + 1,
              last_event_at = GREATEST(branch_daily_summaries.last_event_at, excluded.last_event_at),
              updated_at = now();

        ELSIF v_event_type = 'ticket.held' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'held',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'held',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = v_counter_id,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.resumed' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            NULL,
            'waiting',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'waiting',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = NULL,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.transferred' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, completed_at, aggregate_sequence,
            qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            NULL,
            'waiting',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            NULL,
            NULL,
            NULL,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'waiting',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = NULL,
            called_at = NULL,
            served_at = NULL,
            completed_at = NULL,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.cancelled' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            'cancelled',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'cancelled',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = coalesce(v_counter_id, branch_current_tickets.counter_id),
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.cleared_pending' THEN
          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, aggregate_sequence, qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            NULL,
            'cleared',
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = 'cleared',
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = NULL,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;

        ELSIF v_event_type = 'ticket.updated' THEN
          v_raw_ticket_status := lower(trim(coalesce(v_payload ->> 'status', '')));
          v_ticket_status := CASE
            WHEN v_raw_ticket_status = 'hold' THEN 'held'
            WHEN v_raw_ticket_status = 'resumed' THEN 'waiting'
            WHEN v_raw_ticket_status IN (
              'waiting', 'called', 'serving', 'completed', 'skipped',
              'held', 'transferred', 'pending', 'cleared', 'cancelled'
            ) THEN v_raw_ticket_status
            ELSE NULL
          END;

          INSERT INTO public.branch_current_tickets (
            branch_id, ticket_id, ticket_number, department_id, counter_id, status, priority,
            call_count, issued_at, called_at, served_at, completed_at, aggregate_sequence,
            qr_token_hash, qr_token_created_at, updated_at
          ) VALUES (
            v_branch_id,
            v_aggregate_id,
            v_ticket_number,
            coalesce(v_dept_id, v_sentinel_dept),
            v_counter_id,
            coalesce(v_ticket_status, 'waiting'),
            coalesce(v_ticket_priority, 'normal'),
            coalesce(v_ticket_call_count, 0),
            v_issued_at,
            private.safe_parse_timestamptz(v_payload ->> 'called_at', NULL),
            private.safe_parse_timestamptz(v_payload ->> 'served_at', NULL),
            private.safe_parse_timestamptz(v_payload ->> 'completed_at', NULL),
            v_aggregate_sequence,
            v_qr_hash,
            CASE WHEN v_qr_hash IS NOT NULL THEN v_issued_at ELSE NULL END,
            now()
          )
          ON CONFLICT (branch_id, ticket_id) DO UPDATE
          SET
            status = coalesce(v_ticket_status, branch_current_tickets.status),
            ticket_number = CASE WHEN v_has_ticket_number THEN excluded.ticket_number ELSE branch_current_tickets.ticket_number END,
            department_id = coalesce(v_dept_id, branch_current_tickets.department_id),
            counter_id = CASE
              WHEN (v_payload ? 'counter_id') OR (v_payload ? 'assigned_counter_id') THEN v_counter_id
              WHEN v_ticket_status IN ('waiting', 'held', 'cleared') THEN NULL
              ELSE branch_current_tickets.counter_id
            END,
            priority = coalesce(v_ticket_priority, branch_current_tickets.priority),
            call_count = coalesce(v_ticket_call_count, branch_current_tickets.call_count),
            called_at = coalesce(excluded.called_at, branch_current_tickets.called_at),
            served_at = coalesce(excluded.served_at, branch_current_tickets.served_at),
            completed_at = coalesce(excluded.completed_at, branch_current_tickets.completed_at),
            qr_token_hash = coalesce(excluded.qr_token_hash, branch_current_tickets.qr_token_hash),
            qr_token_created_at = coalesce(branch_current_tickets.qr_token_created_at, excluded.qr_token_created_at),
            aggregate_sequence = excluded.aggregate_sequence,
            updated_at = now()
          WHERE branch_current_tickets.aggregate_sequence <= excluded.aggregate_sequence;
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
          idempotency_key, submitted_at, client_ip, created_at, aggregate_sequence
        ) VALUES (
          v_branch_id,
          p_installation_id,
          CASE WHEN trim(coalesce(v_payload ->> 'department_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'department_id')::uuid ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'ticket_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'ticket_id')::uuid ELSE NULL END,
          v_payload ->> 'qr_token_hash',
          v_payload ->> 'ticket_number_snapshot',
          CASE WHEN trim(coalesce(v_payload ->> 'rating', '')) ~ '^[1-5]$' THEN (v_payload ->> 'rating')::int ELSE 5 END,
          CASE
            WHEN pg_catalog.jsonb_typeof(v_payload -> 'categories') = 'array'
              THEN ARRAY(SELECT left(lower(trim(x)), 64) FROM pg_catalog.jsonb_array_elements_text(v_payload -> 'categories') AS x WHERE trim(x) <> '')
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
          now(),
          v_aggregate_sequence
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
        ELSIF pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN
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
          FROM pg_catalog.jsonb_array_elements(v_payload -> 'answers') AS a;
        END IF;

        SELECT coalesce(array_agg(DISTINCT cat) FILTER (WHERE cat IS NOT NULL AND cat <> ''), ARRAY['overall_experience']::text[])
        INTO v_fb_categories
        FROM (
          SELECT left(lower(trim(r)), 64) AS cat
          FROM pg_catalog.jsonb_array_elements_text(CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'complaint_reasons') = 'array' THEN v_payload -> 'complaint_reasons' ELSE '[]'::jsonb END) AS r
          UNION ALL
          SELECT left(lower(trim(a ->> 'question_key')), 64) AS cat
          FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE '[]'::jsonb END) AS a
          WHERE coalesce(trim(a ->> 'question_key'), '') <> ''
        ) cats;

        IF v_fb_categories IS NULL OR array_length(v_fb_categories, 1) IS NULL THEN
          v_fb_categories := ARRAY['overall_experience']::text[];
        END IF;

        SELECT nullif(trim(string_agg(trim(a ->> 'text_value'), '; ')), '')
        INTO v_fb_comments
        FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE '[]'::jsonb END) AS a
        WHERE coalesce(trim(a ->> 'text_value'), '') <> '';

        IF v_fb_comments IS NULL AND pg_catalog.jsonb_typeof(v_payload -> 'complaint_reasons') = 'array' AND pg_catalog.jsonb_array_length(v_payload -> 'complaint_reasons') > 0 THEN
          SELECT nullif(trim(string_agg(trim(r), ', ')), '')
          INTO v_fb_comments
          FROM pg_catalog.jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r;
        END IF;

        v_fb_comments := private.redact_public_pii(v_fb_comments, 1000);

        v_fb_channel := lower(trim(coalesce(v_payload ->> 'channel', 'dispenser_kiosk')));
        IF v_fb_channel = 'dispenser' THEN
          v_fb_channel := 'dispenser_kiosk';
        ELSIF v_fb_channel NOT IN ('dispenser', 'dispenser_kiosk', 'tablet_kiosk', 'counter_tablet', 'mobile_qr', 'web_portal', 'public_web', 'branch_desk') THEN
          v_fb_channel := 'dispenser_kiosk';
        END IF;

        v_fb_submitted_at := private.safe_parse_timestamptz(v_payload ->> 'submitted_at', v_occurred_at);
        v_fb_is_complaint := CASE
          WHEN lower(trim(coalesce(v_payload ->> 'is_complaint', ''))) IN ('true', 'false')
            THEN (v_payload ->> 'is_complaint')::boolean
          ELSE false
        END;
        v_fb_complaint_status := CASE
          WHEN v_fb_is_complaint THEN left(lower(trim(coalesce(nullif(v_payload ->> 'complaint_status', ''), 'open'))), 40)
          ELSE NULL
        END;

        INSERT INTO public.branch_feedback (
          branch_id, installation_id, department_id, ticket_id, qr_token_hash,
          ticket_number_snapshot, rating, categories, comments, channel,
          idempotency_key, submitted_at, client_ip, created_at,
          questionnaire_id, language, answers, overall_score, is_complaint, complaint_reasons,
          complaint_status, aggregate_sequence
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
          CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'answers') = 'array' THEN v_payload -> 'answers' ELSE NULL END,
          CASE WHEN trim(coalesce(v_payload ->> 'overall_score', '')) ~ '^[0-9]+(\.[0-9]+)?$' THEN LEAST(100, GREATEST(0, (v_payload ->> 'overall_score')::numeric))::numeric(5,2) ELSE NULL END,
          v_fb_is_complaint,
          CASE
            WHEN pg_catalog.jsonb_typeof(v_payload -> 'complaint_reasons') = 'array'
              THEN ARRAY(SELECT left(trim(r), 64) FROM pg_catalog.jsonb_array_elements_text(v_payload -> 'complaint_reasons') AS r WHERE trim(r) <> '')
            ELSE '{}'::text[]
          END,
          v_fb_complaint_status,
          v_aggregate_sequence
        )
        ON CONFLICT (branch_id, idempotency_key) DO NOTHING;

      -- Universal Feedback v2 complaint lifecycle updates
      ELSIF v_aggregate_type = 'feedback_complaint'
        OR (v_aggregate_type IN ('feedback_submission', 'feedback') AND v_event_type LIKE 'feedback.complaint%')
      THEN
        v_fb_target_id := coalesce(
          CASE WHEN trim(coalesce(v_payload ->> 'submission_id', '')) ~ v_uuid_regex THEN trim(v_payload ->> 'submission_id')::uuid ELSE NULL END,
          v_aggregate_id
        );
        v_fb_complaint_status := left(
          lower(trim(coalesce(
            nullif(v_payload ->> 'complaint_status', ''),
            nullif(v_payload ->> 'status', ''),
            'open'
          ))),
          40
        );

        UPDATE public.branch_feedback
        SET is_complaint = true,
            complaint_status = v_fb_complaint_status,
            aggregate_sequence = v_aggregate_sequence
        WHERE branch_id = v_branch_id
          AND (idempotency_key = v_fb_target_id OR id = v_fb_target_id)
          AND aggregate_sequence <= v_aggregate_sequence;

      -- Universal Feedback v2 Questionnaire projection (H-6: safe casts + subtransaction isolation)
      ELSIF v_aggregate_type = 'feedback_questionnaire' AND v_event_type = 'feedback.questionnaire_published' THEN
        BEGIN
          v_q_obj := CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'questionnaire') = 'object' THEN v_payload -> 'questionnaire' ELSE '{}'::jsonb END;
          v_v_obj := CASE WHEN pg_catalog.jsonb_typeof(v_payload -> 'version') = 'object' THEN v_payload -> 'version' ELSE '{}'::jsonb END;

          v_q_questions := CASE
            WHEN pg_catalog.jsonb_typeof(v_payload -> 'questions') = 'array' AND pg_catalog.jsonb_array_length(v_payload -> 'questions') > 0
              THEN v_payload -> 'questions'
            WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'schema_snapshot' -> 'questions') = 'array'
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
            WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'supported_languages') = 'array' AND pg_catalog.jsonb_array_length(v_q_obj -> 'supported_languages') > 0
              THEN ARRAY(SELECT left(trim(x), 16) FROM pg_catalog.jsonb_array_elements_text(v_q_obj -> 'supported_languages') AS x WHERE trim(x) <> '')
            ELSE ARRAY['en', 'ur']::text[]
          END;
          IF array_length(v_q_supported_langs, 1) IS NULL THEN
            v_q_supported_langs := ARRAY['en', 'ur']::text[];
          END IF;

          v_q_channels := CASE
            WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'channels') = 'array' AND pg_catalog.jsonb_array_length(v_q_obj -> 'channels') > 0
              THEN ARRAY(SELECT left(trim(x), 32) FROM pg_catalog.jsonb_array_elements_text(v_q_obj -> 'channels') AS x WHERE trim(x) <> '')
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
              WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'title') = 'object' AND v_v_obj -> 'title' <> '{}'::jsonb THEN v_v_obj -> 'title'
              WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'title') = 'object' THEN v_q_obj -> 'title'
              ELSE '{}'::jsonb
            END,
            CASE WHEN pg_catalog.jsonb_typeof(v_q_obj -> 'description') = 'object' THEN v_q_obj -> 'description' ELSE '{}'::jsonb END,
            CASE WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'welcome_text') = 'object' THEN v_v_obj -> 'welcome_text' ELSE '{}'::jsonb END,
            CASE WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'thank_you_text') = 'object' THEN v_v_obj -> 'thank_you_text' ELSE '{}'::jsonb END,
            CASE WHEN pg_catalog.jsonb_typeof(v_v_obj -> 'submission_rules') = 'object' THEN v_v_obj -> 'submission_rules' ELSE '{}'::jsonb END,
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

  -- Update installation telemetry & advance protocol version ratchet ONLY after
  -- a successful v2 heartbeat or v2 batch with at least one accepted/duplicate event.
  UPDATE public.branch_installations
  SET last_heartbeat_at = now(),
      last_ingested_at = CASE
        WHEN v_accepted_count > 0 OR v_duplicate_count > 0 THEN now()
        ELSE last_ingested_at
      END,
      last_ip_address = coalesce(p_client_ip, last_ip_address),
      sync_protocol_version = CASE
        WHEN v_protocol_version > sync_protocol_version
          AND (v_batch_size = 0 OR v_accepted_count > 0 OR v_duplicate_count > 0)
          THEN v_protocol_version
        ELSE sync_protocol_version
      END,
      sync_protocol_upgraded_at = CASE
        WHEN v_protocol_version > sync_protocol_version
          AND (v_batch_size = 0 OR v_accepted_count > 0 OR v_duplicate_count > 0)
          THEN coalesce(sync_protocol_upgraded_at, now())
        ELSE sync_protocol_upgraded_at
      END,
      updated_at = now()
  WHERE id = p_installation_id
  RETURNING sync_protocol_version INTO v_effective_protocol_version;

  RETURN jsonb_build_object(
    'success', (v_stale_count = 0 OR v_accepted_count > 0 OR v_duplicate_count > 0),
    'installation_id', p_installation_id,
    'branch_id', v_branch_id,
    'protocol_version', v_protocol_version,
    'min_protocol_version', v_effective_protocol_version,
    'accepted_count', v_accepted_count,
    'duplicate_count', v_duplicate_count,
    'stale_count', v_stale_count,
    'accepted_ids', v_accepted_ids,
    'stale_events', v_stale_events,
    'watermarks_refresh_required', (v_stale_count > 0),
    'server_time', now()
  );
END;
$$;

ALTER FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_branch_event_batch(UUID, JSONB, TEXT, INTEGER) TO service_role;

-- Transactional single-overload & ACL verification
DO $$
DECLARE
  v_overload_count INTEGER;
BEGIN
  SELECT count(*)::integer
  INTO v_overload_count
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'ingest_branch_event_batch';

  IF v_overload_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 public.ingest_branch_event_batch overload, found %', v_overload_count;
  END IF;
END;
$$;

COMMIT;
