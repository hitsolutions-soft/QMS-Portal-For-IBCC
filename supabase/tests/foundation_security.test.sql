-- Run with: npx supabase test db
begin;
create extension if not exists pgtap with schema extensions;
select plan(11);

select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.profiles'::regclass),
  'profiles has RLS enabled and forced'
);
select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.branches'::regclass),
  'branches has RLS enabled and forced'
);
select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.global_user_roles'::regclass),
  'global_user_roles has RLS enabled and forced'
);
select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.branch_memberships'::regclass),
  'branch_memberships has RLS enabled and forced'
);
select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class where oid = 'public.audit_logs'::regclass),
  'audit_logs has RLS enabled and forced'
);
select ok(
  exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'branches'
      and policyname = 'branches_require_aal2'
      and permissive = 'RESTRICTIVE'
  ),
  'branches has a restrictive AAL2 policy'
);
select ok(
  not has_table_privilege('anon', 'public.branches', 'SELECT'),
  'anonymous role has no direct branch SELECT privilege'
);
select ok(
  has_table_privilege('authenticated', 'public.branches', 'SELECT')
  and not has_table_privilege('authenticated', 'public.branches', 'INSERT')
  and not has_table_privilege('authenticated', 'public.branches', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.branches', 'DELETE'),
  'authenticated browser role has branch SELECT only'
);
select ok(
  not has_table_privilege('authenticated', 'public.global_user_roles', 'INSERT')
  and not has_table_privilege('authenticated', 'public.global_user_roles', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.global_user_roles', 'DELETE'),
  'authenticated users cannot modify role assignments directly'
);

insert into public.audit_logs (
  actor_type, action, resource_type, outcome, metadata
) values (
  'system', 'test.audit-immutability', 'security_test', 'success', '{"test": true}'::jsonb
);

select throws_ok(
  $$update public.audit_logs set action = 'tampered' where action = 'test.audit-immutability'$$,
  'P0001',
  'audit_logs is append-only',
  'audit rows reject UPDATE'
);
select throws_ok(
  $$delete from public.audit_logs where action = 'test.audit-immutability'$$,
  'P0001',
  'audit_logs is append-only',
  'audit rows reject DELETE'
);

select * from finish();
rollback;
