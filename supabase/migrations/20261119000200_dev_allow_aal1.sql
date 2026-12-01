-- QMS Head Office Portal: Development AAL1 allowance
-- Allows AAL1 email/password sessions strictly for the dedicated development Supabase project.
-- Mandatory AAL2 MFA remains required in production.

begin;

-- Create private system configuration table if not exists
create table if not exists private.system_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

revoke all on table private.system_settings from public, anon, authenticated;

-- Explicitly enable dev AAL1 mode in this development project database
insert into private.system_settings (key, value, updated_at)
values ('allow_dev_aal1', 'true', now())
on conflict (key) do update set value = 'true', updated_at = now();

-- Helper function to verify whether a session's Authenticator Assurance Level (AAL)
-- meets the security requirement for the current environment.
create or replace function private.is_aal_sufficient()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (
    -- AAL2 is always sufficient across all environments
    (select auth.jwt() ->> 'aal') = 'aal2'
    or (
      -- AAL1 is strictly permitted ONLY if all conditions hold:
      -- 1. Session is authenticated at AAL1
      (select auth.jwt() ->> 'aal') = 'aal1'
      -- 2. Token was issued by the dedicated development Supabase project or local development stack
      and (select auth.jwt() ->> 'iss') in (
        'https://cqihgaxxpyrhuxbdldhw.supabase.co/auth/v1',
        'http://127.0.0.1:54321/auth/v1',
        'http://localhost:54321/auth/v1'
      )
      -- 3. The development flag in private.system_settings is explicitly enabled
      and exists (
        select 1
        from private.system_settings ss
        where ss.key = 'allow_dev_aal1'
          and ss.value = 'true'
      )
    )
  );
$$;

revoke all on function private.is_aal_sufficient() from public, anon;
grant execute on function private.is_aal_sufficient() to authenticated;

-- Update the restrictive policies on all five foundation tables
alter policy profiles_require_aal2
on public.profiles
using ((select private.is_aal_sufficient()));

alter policy branches_require_aal2
on public.branches
using ((select private.is_aal_sufficient()));

alter policy global_roles_require_aal2
on public.global_user_roles
using ((select private.is_aal_sufficient()));

alter policy branch_memberships_require_aal2
on public.branch_memberships
using ((select private.is_aal_sufficient()));

alter policy audit_logs_require_aal2
on public.audit_logs
using ((select private.is_aal_sufficient()));

commit;
