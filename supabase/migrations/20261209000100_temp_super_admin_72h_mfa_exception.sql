-- ============================================================================
-- Temporary 72-Hour Super Admin MFA (AAL1) Exception
-- ============================================================================
-- Reconciled verbatim from remote production schema_migrations (version 20261209000100).
-- Scope:
--   - ONLY Super Admin UUID 0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01
--     (ibcc.qmsportal@gmail.com)
--   - Automatically expires exactly 72 hours after migration activation
--   - Enforced inside private.is_aal_sufficient() (cannot be bypassed in UI)
--   - Replaces previous non-expiring allow_temp_admin_aal1_email setting
--   - Preserves allow_dev_aal1 = 'false', all RLS policies, and mandatory MFA
--     for every other administrator and user
-- ============================================================================

do $$
declare
  v_expires_at text := to_char(
    (now() + interval '72 hours') at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS"Z"'
  );
  v_valid_target boolean;
  v_dev_aal1 text;
begin
  -- Verify exact target Super Admin account and active role
  select exists (
    select 1
    from auth.users u
    join public.profiles p on p.id = u.id
    join public.global_user_roles gur on gur.user_id = u.id
    where u.id = '0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01'::uuid
      and lower(u.email) = 'ibcc.qmsportal@gmail.com'
      and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and p.is_active = true
      and gur.role = 'super_admin'::public.global_role
  ) into v_valid_target;

  if not v_valid_target then
    raise exception 'Target super_admin account 0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01 (ibcc.qmsportal@gmail.com) failed verification.';
  end if;

  -- Confirm global allow_dev_aal1 is not enabled
  select value into v_dev_aal1
  from private.system_settings
  where key = 'allow_dev_aal1';

  if coalesce(v_dev_aal1, 'false') <> 'false' then
    raise exception 'Refusing to apply temporary MFA exception while allow_dev_aal1 is enabled.';
  end if;

  -- Remove legacy non-expiring email exception key
  delete from private.system_settings
  where key = 'allow_temp_admin_aal1_email';

  -- Store UUID-bound, 72-hour expiring exception state
  insert into private.system_settings (key, value, updated_at)
  values
    ('temp_super_admin_aal1_user_id', '0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01', now()),
    ('temp_super_admin_aal1_expires_at', v_expires_at, now())
  on conflict (key) do update
    set value = excluded.value,
        updated_at = excluded.updated_at;
end;
$$;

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
      -- Local development stack only when allow_dev_aal1 = 'true'
      (select auth.jwt() ->> 'aal') = 'aal1'
      and (select auth.jwt() ->> 'iss') in (
        'http://127.0.0.1:54321/auth/v1',
        'http://localhost:54321/auth/v1'
      )
      and exists (
        select 1
        from private.system_settings ss
        where ss.key = 'allow_dev_aal1'
          and ss.value = 'true'
      )
    )
    or (
      -- Time-limited (72h) AAL1 exception strictly for the single verified super_admin UUID.
      -- Automatically expires once now() >= temp_super_admin_aal1_expires_at.
      (select auth.jwt() ->> 'role') = 'authenticated'
      and (select auth.jwt() ->> 'aal') = 'aal1'
      and (select auth.jwt() ->> 'iss') in (
        'https://cqihgaxxpyrhuxbdldhw.supabase.co/auth/v1',
        'http://127.0.0.1:54321/auth/v1',
        'http://localhost:54321/auth/v1'
      )
      and (select auth.uid()) = '0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01'::uuid
      and exists (
        select 1
        from private.system_settings ss_uid
        join private.system_settings ss_exp
          on ss_exp.key = 'temp_super_admin_aal1_expires_at'
        where ss_uid.key = 'temp_super_admin_aal1_user_id'
          and ss_uid.value = (select auth.uid())::text
          and ss_exp.value ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
          and now() < ss_exp.value::timestamptz
      )
      and exists (
        select 1
        from auth.users u
        join public.profiles p on p.id = u.id
        join public.global_user_roles gur on gur.user_id = u.id
        where u.id = (select auth.uid())
          and lower(u.email) = 'ibcc.qmsportal@gmail.com'
          and u.deleted_at is null
          and (u.banned_until is null or u.banned_until <= now())
          and p.is_active = true
          and gur.role = 'super_admin'::public.global_role
      )
    )
  );
$$;

revoke all on function private.is_aal_sufficient() from public, anon;
grant execute on function private.is_aal_sufficient() to postgres, authenticated;

-- Narrowly scoped caller-only MFA status RPC so the frontend recognizes an
-- active, non-expired database exception without hardcoding credentials or
-- leaking exception metadata to any other account.
create or replace function public.get_my_session_mfa_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_aal_sufficient boolean := coalesce((select private.is_aal_sufficient()), false);
  v_expires_at text := null;
  v_exception_active boolean := false;
begin
  if v_uid is not null
     and (select auth.jwt() ->> 'role') = 'authenticated'
     and (select auth.jwt() ->> 'aal') = 'aal1'
     and (select auth.jwt() ->> 'iss') in (
       'https://cqihgaxxpyrhuxbdldhw.supabase.co/auth/v1',
       'http://127.0.0.1:54321/auth/v1',
       'http://localhost:54321/auth/v1'
     )
     and v_uid = '0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01'::uuid
     and v_aal_sufficient
  then
    select ss_exp.value
    into v_expires_at
    from private.system_settings ss_uid
    join private.system_settings ss_exp
      on ss_exp.key = 'temp_super_admin_aal1_expires_at'
    where ss_uid.key = 'temp_super_admin_aal1_user_id'
      and ss_uid.value = v_uid::text
      and ss_exp.value ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
      and now() < ss_exp.value::timestamptz;

    if v_expires_at is not null then
      v_exception_active := true;
    end if;
  end if;

  return jsonb_build_object(
    'aal_sufficient', v_aal_sufficient,
    'temporary_mfa_exception_active', v_exception_active,
    'temporary_mfa_exception_expires_at', case when v_exception_active then v_expires_at else null end
  );
end;
$$;

revoke all on function public.get_my_session_mfa_status() from public, anon;
grant execute on function public.get_my_session_mfa_status() to postgres, service_role, authenticated;
