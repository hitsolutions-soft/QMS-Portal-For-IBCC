-- QMS Head Office Portal: Production Hardening
-- Procedure to Restore Mandatory AAL2 / TOTP MFA Enforcement Before Production Deployment
--
-- This script must be executed in the production Supabase database before deploying to production.
-- It eliminates the development AAL1 allowance and enforces strict AAL2 MFA across all portal tables.

begin;

-- 1. Disable the development configuration setting in the private schema
update private.system_settings
set value = 'false', updated_at = now()
where key = 'allow_dev_aal1';

-- 2. Restore strict AAL2 enforcement in private.is_aal_sufficient()
create or replace function private.is_aal_sufficient()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.jwt() ->> 'aal') = 'aal2';
$$;

revoke all on function private.is_aal_sufficient() from public, anon;
grant execute on function private.is_aal_sufficient() to authenticated;

-- 3. Re-enforce restrictive policies on all five foundation tables
alter policy profiles_require_aal2
on public.profiles
using ((select auth.jwt() ->> 'aal') = 'aal2');

alter policy branches_require_aal2
on public.branches
using ((select auth.jwt() ->> 'aal') = 'aal2');

alter policy global_roles_require_aal2
on public.global_user_roles
using ((select auth.jwt() ->> 'aal') = 'aal2');

alter policy branch_memberships_require_aal2
on public.branch_memberships
using ((select auth.jwt() ->> 'aal') = 'aal2');

alter policy audit_logs_require_aal2
on public.audit_logs
using ((select auth.jwt() ->> 'aal') = 'aal2');

-- 4. Verification assertions:
-- Verify that an AAL1 session is strictly rejected
do $$
begin
  -- Set simulated AAL1 session
  perform set_config('request.jwt.claims', '{"sub": "00000000-0000-0000-0000-000000000000", "role": "authenticated", "aal": "aal1"}', true);
  if (select private.is_aal_sufficient()) then
    raise exception 'Security violation: AAL1 session was accepted after MFA restoration!';
  end if;

  -- Set simulated AAL2 session
  perform set_config('request.jwt.claims', '{"sub": "00000000-0000-0000-0000-000000000000", "role": "authenticated", "aal": "aal2"}', true);
  if not (select private.is_aal_sufficient()) then
    raise exception 'Configuration error: AAL2 session was rejected!';
  end if;
end;
$$;

commit;
