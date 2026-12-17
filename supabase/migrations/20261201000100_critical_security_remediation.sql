-- ============================================================================
-- Migration: 20261201000100_critical_security_remediation.sql
-- Description: Stage 1 Critical Production Security Remediation
--   - Scope 1: Revoke PUBLIC/anon EXECUTE and add AAL, RBAC, and tenant guards
--              on all 4 Phase 06 SECURITY DEFINER RPCs.
--   - Scope 2: Enable FORCE ROW LEVEL SECURITY, add RESTRICTIVE AAL policy,
--              and grant explicit service_role privileges on public.branch_feedback.
-- Target: cqihgaxxpyrhuxbdldhw
-- ============================================================================

BEGIN;

-- Pre-flight check: verify branch_feedback owner has BYPASSRLS so SECURITY DEFINER
-- public feedback submission and trusted backend ingestion remain 100% functional.
DO $$
DECLARE
  v_owner text;
  v_bypass boolean;
BEGIN
  SELECT r.rolname, r.rolbypassrls
  INTO v_owner, v_bypass
  FROM pg_class c
  JOIN pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.branch_feedback'::regclass;

  IF NOT coalesce(v_bypass, false) THEN
    RAISE EXCEPTION 'ABORT: branch_feedback owner (%) does not have BYPASSRLS', v_owner;
  END IF;
END $$;

-- ============================================================================
-- SCOPE 1: Harden all 4 Phase 06 SECURITY DEFINER RPCs (AAL + RBAC + ACL)
-- ============================================================================

-- 1A. public.get_analytics_feedback_summary(uuid, date, date)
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
    coalesce(round((count(*) FILTER (WHERE rating >= 4) * 100.0 / NULLIF(count(*), 0))::numeric, 1), 0),
    coalesce(round((
      (count(*) FILTER (WHERE rating IN (4, 5)) - count(*) FILTER (WHERE rating IN (1, 2))) * 100.0 / NULLIF(count(*), 0)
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
      'avg_rating', round(d.day_avg::numeric, 1)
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

-- 1B. public.get_analytics_feedback_list(...)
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

-- 1C. public.admin_revoke_qr_tracking_token(uuid, uuid, text) — Overload 1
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
  v_caller_id UUID;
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
    IF NOT (SELECT private.is_aal_sufficient()) THEN
      RAISE EXCEPTION 'Sufficient MFA / AAL verification is required.';
    END IF;

    IF NOT (
      (SELECT private.has_global_role('super_admin'::public.global_role))
      OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
      OR (SELECT private.has_branch_role(p_branch_id, 'branch_manager'::public.branch_role))
    ) THEN
      RAISE EXCEPTION 'Permission denied: Super Admin, Head Office Admin, or assigned Branch Manager role required.';
    END IF;
  END IF;

  v_caller_id := (SELECT auth.uid());

  UPDATE public.branch_current_tickets
  SET qr_token_revoked_at = now(),
      qr_token_revoked_reason = coalesce(nullif(trim(p_reason), ''), 'Revoked by administrator'),
      updated_at = now()
  WHERE branch_id = p_branch_id AND ticket_id = p_ticket_id
  RETURNING true INTO v_updated;

  IF v_updated IS TRUE THEN
    INSERT INTO public.audit_logs (
      branch_id, actor_user_id, actor_type, action, resource_type, resource_id, outcome, metadata
    ) VALUES (
      p_branch_id,
      v_caller_id,
      CASE WHEN v_caller_id IS NOT NULL THEN 'user'::public.audit_actor_type ELSE 'system'::public.audit_actor_type END,
      'ticket.revoke_qr_token',
      'branch_current_tickets',
      p_ticket_id::text,
      'success'::public.audit_outcome,
      jsonb_build_object(
        'ticket_id', p_ticket_id,
        'reason', coalesce(nullif(trim(p_reason), ''), 'Revoked by administrator'),
        'revoked_at', now()
      )
    );

    RETURN jsonb_build_object('success', true, 'ticket_id', p_ticket_id, 'message', 'QR tracking token revoked successfully.');
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Ticket not found.');
  END IF;
END;
$$;

-- 1D. public.admin_revoke_qr_tracking_token(text, text) — Overload 2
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
  v_is_ho_admin BOOLEAN := false;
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
    IF NOT (SELECT private.is_aal_sufficient()) THEN
      RAISE EXCEPTION 'Sufficient MFA / AAL verification is required.';
    END IF;

    v_is_ho_admin := (
      (SELECT private.has_global_role('super_admin'::public.global_role))
      OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
    );

    IF NOT v_is_ho_admin AND NOT EXISTS (
      SELECT 1 FROM public.branch_memberships bm
      WHERE bm.user_id = (SELECT auth.uid())
        AND bm.role = 'branch_manager'::public.branch_role
        AND bm.is_active = true
    ) THEN
      RAISE EXCEPTION 'Permission denied: Super Admin, Head Office Admin, or Branch Manager role required.';
    END IF;
  END IF;

  IF p_token_hash IS NULL OR length(trim(p_token_hash)) <> 64 OR lower(trim(p_token_hash)) !~ '^[0-9a-f]{64}$' THEN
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

  -- Enforce branch isolation for non-HO callers before delegating (prevents cross-branch token oracle)
  IF NOT v_is_privileged_db_role AND NOT v_is_ho_admin THEN
    IF NOT (SELECT private.has_branch_role(v_ticket.branch_id, 'branch_manager'::public.branch_role)) THEN
      RETURN jsonb_build_object('success', false, 'error', 'No ticket found matching token hash.');
    END IF;
  END IF;

  RETURN public.admin_revoke_qr_tracking_token(v_ticket.branch_id, v_ticket.ticket_id, p_reason);
END;
$$;

-- 1E. Explicit REVOKE from PUBLIC & anon; minimum GRANT to authenticated & service_role
REVOKE ALL ON FUNCTION public.get_analytics_feedback_summary(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_analytics_feedback_summary(uuid, date, date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_analytics_feedback_list(uuid, uuid, integer, text, date, date, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_analytics_feedback_list(uuid, uuid, integer, text, date, date, text, integer, integer) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_revoke_qr_tracking_token(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_revoke_qr_tracking_token(uuid, uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_revoke_qr_tracking_token(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_revoke_qr_tracking_token(text, text) TO authenticated, service_role;

-- ============================================================================
-- SCOPE 2: Harden public.branch_feedback RLS, FORCE RLS, AAL & service_role
-- ============================================================================

ALTER TABLE public.branch_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_feedback FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS branch_feedback_require_aal ON public.branch_feedback;
CREATE POLICY branch_feedback_require_aal
  ON public.branch_feedback
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT private.is_aal_sufficient()));

DROP POLICY IF EXISTS "Authenticated users view branch feedback" ON public.branch_feedback;
DROP POLICY IF EXISTS branch_feedback_read_authorized_scope ON public.branch_feedback;
CREATE POLICY branch_feedback_read_authorized_scope
  ON public.branch_feedback
  FOR SELECT
  TO authenticated
  USING (
    (SELECT private.has_global_role('super_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_admin'::public.global_role))
    OR (SELECT private.has_global_role('head_office_auditor'::public.global_role))
    OR (SELECT private.is_active_branch_member(branch_id))
  );

REVOKE ALL ON public.branch_feedback FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.branch_feedback TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.branch_feedback TO service_role;

COMMIT;
