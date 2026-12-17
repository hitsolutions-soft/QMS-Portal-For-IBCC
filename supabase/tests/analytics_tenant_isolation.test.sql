-- Run with: npx supabase test db (or against a fresh local PostgreSQL DB with TAP helpers)
-- Regression tests for Finding C-1: tenant isolation in
-- public.get_analytics_executive_summary() and
-- public.get_analytics_department_workload().
begin;
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pgtap') then
    create extension if not exists pgtap with schema extensions;
  end if;
end $$;
select plan(26);

-- Fixture IDs (isolated inside rolled-back transaction)
insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
  ('aaaaaaaa-0000-4000-8000-000000000101', 'c1.super@qms.local', now(), '{"display_name":"C1 Super"}'),
  ('aaaaaaaa-0000-4000-8000-000000000102', 'c1.mgr@qms.local', now(), '{"display_name":"C1 Mgr A"}'),
  ('aaaaaaaa-0000-4000-8000-000000000103', 'c1.op@qms.local', now(), '{"display_name":"C1 Op A"}'),
  ('aaaaaaaa-0000-4000-8000-000000000104', 'c1.none@qms.local', now(), '{"display_name":"C1 Unassigned"}');

insert into public.branches (id, code, name, status, timezone) values
  ('11111111-1111-4111-8111-111111111201', 'C1_BRA', 'C1 Branch Alpha', 'active', 'Asia/Karachi'),
  ('22222222-2222-4222-8222-222222222202', 'C1_BRB', 'C1 Branch Beta', 'active', 'Asia/Karachi'),
  ('33333333-3333-4333-8333-333333333203', 'C1_BRC', 'C1 Branch Gamma', 'inactive', 'Asia/Karachi');

insert into public.global_user_roles (user_id, role) values
  ('aaaaaaaa-0000-4000-8000-000000000101', 'super_admin');

insert into public.branch_memberships (user_id, branch_id, role, is_active) values
  ('aaaaaaaa-0000-4000-8000-000000000102', '11111111-1111-4111-8111-111111111201', 'branch_manager', true),
  ('aaaaaaaa-0000-4000-8000-000000000102', '22222222-2222-4222-8222-222222222202', 'branch_manager', false),
  ('aaaaaaaa-0000-4000-8000-000000000102', '33333333-3333-4333-8333-333333333203', 'branch_manager', true),
  ('aaaaaaaa-0000-4000-8000-000000000103', '11111111-1111-4111-8111-111111111201', 'branch_operator', true);

insert into public.branch_departments (branch_id, department_id, name, code, prefix, active) values
  ('11111111-1111-4111-8111-111111111201', 'aaaa1111-1111-4111-8111-111111111201', 'C1 Dept A', 'C1A', 'A', true),
  ('22222222-2222-4222-8222-222222222202', 'bbbb2222-2222-4222-8222-222222222202', 'C1 Dept B', 'C1B', 'B', true),
  ('33333333-3333-4333-8333-333333333203', 'cccc3333-3333-4333-8333-333333333203', 'C1 Dept C', 'C1C', 'C', true);

insert into public.branch_daily_summaries (
  branch_id, summary_date,
  total_tickets_issued, total_tickets_called, total_tickets_served,
  total_tickets_completed, total_tickets_skipped, total_tickets_held,
  total_wait_duration_seconds, total_service_duration_seconds, last_event_at
) values
  ('11111111-1111-4111-8111-111111111201', '2026-12-10', 10, 10, 8, 8, 1, 0, 800, 1600, '2026-12-10T10:00:00Z'),
  ('22222222-2222-4222-8222-222222222202', '2026-12-14', 50, 40, 30, 30, 5, 2, 12000, 6000, '2026-12-14T08:00:00Z'),
  ('33333333-3333-4333-8333-333333333203', '2026-12-14', 100, 80, 60, 60, 10, 5, 24000, 12000, '2026-12-14T12:00:00Z');

insert into public.branch_department_daily_summaries (
  branch_id, department_id, summary_date,
  total_tickets_issued, total_tickets_completed, total_tickets_skipped,
  total_tickets_held, total_tickets_transferred,
  total_wait_duration_seconds, total_service_duration_seconds
) values
  ('11111111-1111-4111-8111-111111111201', 'aaaa1111-1111-4111-8111-111111111201', '2026-12-10', 2, 1, 0, 0, 1, 120, 300),
  ('22222222-2222-4222-8222-222222222202', 'bbbb2222-2222-4222-8222-222222222202', '2026-12-14', 8, 5, 0, 0, 5, 4800, 1500),
  ('33333333-3333-4333-8333-333333333203', 'cccc3333-3333-4333-8333-333333333203', '2026-12-14', 10, 5, 0, 0, 7, 6000, 1800);

insert into public.branch_current_tickets (
  branch_id, ticket_id, ticket_number, department_id, status, issued_at, called_at, completed_at
) values
  ('11111111-1111-4111-8111-111111111201', gen_random_uuid(), 'A-1', 'aaaa1111-1111-4111-8111-111111111201', 'completed', '2026-12-10T05:00:00Z', '2026-12-10T05:02:00Z', '2026-12-10T05:07:00Z'),
  ('11111111-1111-4111-8111-111111111201', gen_random_uuid(), 'A-2', 'aaaa1111-1111-4111-8111-111111111201', 'cancelled', '2026-12-10T06:00:00Z', null, null),
  ('22222222-2222-4222-8222-222222222202', gen_random_uuid(), 'B-1', 'bbbb2222-2222-4222-8222-222222222202', 'completed', '2026-12-14T05:00:00Z', '2026-12-14T05:25:00Z', '2026-12-14T05:30:00Z'),
  ('22222222-2222-4222-8222-222222222202', gen_random_uuid(), 'B-2', 'bbbb2222-2222-4222-8222-222222222202', 'cancelled', '2026-12-14T05:10:00Z', null, null),
  ('33333333-3333-4333-8333-333333333203', gen_random_uuid(), 'C-1', 'cccc3333-3333-4333-8333-333333333203', 'completed', '2026-12-14T04:00:00Z', '2026-12-14T04:30:00Z', '2026-12-14T04:35:00Z'),
  ('33333333-3333-4333-8333-333333333203', gen_random_uuid(), 'C-2', 'cccc3333-3333-4333-8333-333333333203', 'cancelled', '2026-12-14T04:10:00Z', null, null);

-- 1. Branch Manager with p_branch_id = NULL & unauthorized Branch B
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-0000-4000-8000-000000000102","role":"authenticated","aal":"aal1"}', true);

select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'total_issued')::int,
  10,
  'branch_manager(NULL) only counts Branch A issued tickets'
);
select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'total_cancelled')::int,
  1,
  'branch_manager(NULL) only counts Branch A cancelled tickets'
);
select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'sla_breach_count')::int,
  0,
  'branch_manager(NULL) does not leak Branch B or inactive Branch C SLA breaches'
);
select is(
  (public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') ->> 'data_freshness_time')::timestamptz,
  '2026-12-10T10:00:00Z'::timestamptz,
  'branch_manager(NULL) does not leak newer freshness from Branch B or inactive Branch C'
);
select is(
  (select count(*)::int from public.get_analytics_department_workload(null, '2026-12-01', '2026-12-14')),
  1,
  'branch_manager(NULL) only sees Branch A department workload'
);
select is(
  (select workload_percentage from public.get_analytics_department_workload(null, '2026-12-01', '2026-12-14') limit 1),
  100.0::numeric,
  'branch_manager(NULL) workload_percentage denominator excludes other branches'
);
select is(
  (select count(*)::int from public.get_analytics_department_workload('22222222-2222-4222-8222-222222222202', '2026-12-01', '2026-12-14')),
  0,
  'branch_manager targeting unauthorized Branch B receives 0 department rows'
);
select is(
  ((public.get_analytics_executive_summary('22222222-2222-4222-8222-222222222202', '2026-12-01', '2026-12-14') -> 'summary') ->> 'total_issued')::int,
  0,
  'branch_manager targeting unauthorized Branch B receives 0 issued tickets'
);

-- 2. Branch Operator with p_branch_id = NULL, assigned Branch A, & unauthorized Branch B
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-0000-4000-8000-000000000103","role":"authenticated","aal":"aal1"}', true);

select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'total_cancelled')::int,
  1,
  'branch_operator(NULL) only counts Branch A cancelled tickets'
);
select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'sla_breach_count')::int,
  0,
  'branch_operator(NULL) does not leak other branch SLA breaches'
);
select is(
  (select workload_percentage from public.get_analytics_department_workload('11111111-1111-4111-8111-111111111201', '2026-12-01', '2026-12-14') limit 1),
  100.0::numeric,
  'branch_operator assigned-branch explicit query succeeds with 100.0% workload'
);
select is(
  (select count(*)::int from public.get_analytics_department_workload('22222222-2222-4222-8222-222222222202', '2026-12-01', '2026-12-14')),
  0,
  'branch_operator targeting unauthorized Branch B receives 0 rows'
);

-- 3. Unassigned Authenticated User with p_branch_id = NULL
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-0000-4000-8000-000000000104","role":"authenticated","aal":"aal1"}', true);

select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'total_issued')::int,
  0,
  'unassigned user(NULL) receives 0 issued tickets'
);
select ok(
  (
    select (r ->> 'data_freshness_time') = (r ->> 'generation_time')
    from (select public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') as r) q
  ),
  'unassigned user(NULL) receives generation_time without cross-branch freshness leak'
);
select is(
  (select count(*)::int from public.get_analytics_department_workload(null, '2026-12-01', '2026-12-14')),
  0,
  'unassigned user(NULL) receives 0 department workload rows'
);

-- 4. Super Admin with p_branch_id = NULL (active branches only)
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-0000-4000-8000-000000000101","role":"authenticated","aal":"aal1"}', true);

select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'total_issued')::int,
  60,
  'super_admin(NULL) aggregates active Branch A + Branch B while excluding inactive Branch C'
);
select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'sla_breach_count')::int,
  1,
  'super_admin(NULL) counts active-branch SLA breaches while excluding inactive Branch C'
);
select is(
  (select count(*)::int from public.get_analytics_department_workload(null, '2026-12-01', '2026-12-14')),
  2,
  'super_admin(NULL) sees all active branch departments while excluding inactive Branch C'
);

-- 5. Authenticated role attempting to spoof service_role JWT claim must fail closed
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select throws_ok(
  $$select public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14')$$,
  'P0001',
  'Authenticated active session is required.',
  'authenticated caller spoofing service_role claim is rejected on get_analytics_executive_summary'
);
select throws_ok(
  $$select * from public.get_analytics_department_workload(null, '2026-12-01', '2026-12-14')$$,
  'P0001',
  'Authenticated active session is required.',
  'authenticated caller spoofing service_role claim is rejected on get_analytics_department_workload'
);

-- 6. Legitimate service_role caller succeeds over active branches (excluding inactive C)
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select is(
  ((public.get_analytics_executive_summary(null, '2026-12-01', '2026-12-14') -> 'summary') ->> 'total_issued')::int,
  60,
  'legitimate service_role caller succeeds on get_analytics_executive_summary over active branches'
);
select is(
  (select count(*)::int from public.get_analytics_department_workload(null, '2026-12-01', '2026-12-14')),
  2,
  'legitimate service_role caller succeeds on get_analytics_department_workload over active branches'
);

-- 7. SECURITY DEFINER, postgres ownership, exact search_path="", and no current_user/session_user
reset role;

select ok(
  (
    select prosecdef
      and pg_get_userbyid(proowner) = 'postgres'
      and 'search_path=""' = any(proconfig)
      and not (prosrc ~* '\m(current_user|session_user)\M')
    from pg_proc
    where oid = 'public.get_analytics_executive_summary(uuid, date, date)'::regprocedure
  ),
  'get_analytics_executive_summary has SECURITY DEFINER, postgres owner, exact search_path="", no current_user/session_user'
);
select ok(
  (
    select prosecdef
      and pg_get_userbyid(proowner) = 'postgres'
      and 'search_path=""' = any(proconfig)
      and not (prosrc ~* '\m(current_user|session_user)\M')
    from pg_proc
    where oid = 'public.get_analytics_department_workload(uuid, date, date)'::regprocedure
  ),
  'get_analytics_department_workload has SECURITY DEFINER, postgres owner, exact search_path="", no current_user/session_user'
);
select ok(
  not has_function_privilege('anon', 'public.get_analytics_executive_summary(uuid, date, date)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.get_analytics_department_workload(uuid, date, date)', 'EXECUTE'),
  'anonymous role has no EXECUTE privilege on either analytics RPC'
);
select ok(
  has_function_privilege('authenticated', 'public.get_analytics_executive_summary(uuid, date, date)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.get_analytics_department_workload(uuid, date, date)', 'EXECUTE'),
  'authenticated role retains EXECUTE privilege on both analytics RPCs'
);

select * from finish();
rollback;
