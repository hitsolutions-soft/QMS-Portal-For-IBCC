-- QMS Head Office Portal: Administrative management functions
-- Server-side SECURITY DEFINER routines with strict AAL and RBAC validation.
-- Authenticated clients maintain SELECT-only table privileges while performing
-- verified, audited management operations.

begin;

-- 1. Register a new branch
create or replace function public.admin_create_branch(
  p_code text,
  p_name text,
  p_status public.branch_status default 'active',
  p_timezone text default 'Asia/Karachi'
)
returns public.branches
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_branch public.branches;
  v_normalized_code text;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
  ) then
    raise exception 'Permission denied: Super Admin or Head Office Admin role required.';
  end if;

  v_caller_id := (select auth.uid());
  v_normalized_code := upper(trim(p_code));

  if v_normalized_code !~ '^[A-Z0-9_-]{2,24}$' then
    raise exception 'Branch code must be 2-24 alphanumeric characters, underscores or hyphens.';
  end if;

  if char_length(trim(p_name)) < 2 or char_length(trim(p_name)) > 120 then
    raise exception 'Branch name must be between 2 and 120 characters.';
  end if;

  insert into public.branches (code, name, status, timezone, created_by)
  values (
    v_normalized_code,
    trim(p_name),
    coalesce(p_status, 'active'::public.branch_status),
    coalesce(trim(p_timezone), 'Asia/Karachi'),
    v_caller_id
  )
  returning * into v_branch;

  insert into public.audit_logs (
    branch_id,
    actor_user_id,
    actor_type,
    action,
    resource_type,
    resource_id,
    outcome,
    metadata
  ) values (
    v_branch.id,
    v_caller_id,
    'user',
    'branch.created',
    'branch',
    v_branch.id::text,
    'success',
    jsonb_build_object('code', v_branch.code, 'name', v_branch.name, 'timezone', v_branch.timezone, 'status', v_branch.status)
  );

  return v_branch;
end;
$$;

-- 2. Update an existing branch
create or replace function public.admin_update_branch(
  p_branch_id uuid,
  p_name text,
  p_status public.branch_status,
  p_timezone text
)
returns public.branches
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_branch public.branches;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
  ) then
    raise exception 'Permission denied: Super Admin or Head Office Admin role required.';
  end if;

  v_caller_id := (select auth.uid());

  if char_length(trim(p_name)) < 2 or char_length(trim(p_name)) > 120 then
    raise exception 'Branch name must be between 2 and 120 characters.';
  end if;

  update public.branches
  set name = trim(p_name),
      status = coalesce(p_status, status),
      timezone = coalesce(trim(p_timezone), timezone),
      updated_at = now()
  where id = p_branch_id
  returning * into v_branch;

  if not found then
    raise exception 'Branch not found.';
  end if;

  insert into public.audit_logs (
    branch_id,
    actor_user_id,
    actor_type,
    action,
    resource_type,
    resource_id,
    outcome,
    metadata
  ) values (
    v_branch.id,
    v_caller_id,
    'user',
    'branch.updated',
    'branch',
    v_branch.id::text,
    'success',
    jsonb_build_object('code', v_branch.code, 'name', v_branch.name, 'timezone', v_branch.timezone, 'status', v_branch.status)
  );

  return v_branch;
end;
$$;

-- 3. Toggle user active status
create or replace function public.admin_toggle_user_active(
  p_user_id uuid,
  p_is_active boolean
)
returns public.profiles
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_profile public.profiles;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (select private.has_global_role('super_admin'::public.global_role)) then
    raise exception 'Permission denied: Super Admin role required to change account status.';
  end if;

  v_caller_id := (select auth.uid());

  if v_caller_id = p_user_id and not p_is_active then
    raise exception 'Cannot deactivate your own administrator account.';
  end if;

  update public.profiles
  set is_active = p_is_active,
      updated_at = now()
  where id = p_user_id
  returning * into v_profile;

  if not found then
    raise exception 'User profile not found.';
  end if;

  insert into public.audit_logs (
    branch_id,
    actor_user_id,
    actor_type,
    action,
    resource_type,
    resource_id,
    outcome,
    metadata
  ) values (
    null,
    v_caller_id,
    'user',
    'user.status_updated',
    'user',
    p_user_id::text,
    'success',
    jsonb_build_object('is_active', p_is_active)
  );

  return v_profile;
end;
$$;

-- 4. Assign or revoke branch memberships
create or replace function public.admin_manage_branch_membership(
  p_user_id uuid,
  p_branch_id uuid,
  p_role public.branch_role,
  p_action text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
  ) then
    raise exception 'Permission denied: Super Admin or Head Office Admin role required.';
  end if;

  v_caller_id := (select auth.uid());

  if p_action = 'assign' then
    insert into public.branch_memberships (user_id, branch_id, role, is_active, granted_by, updated_at)
    values (p_user_id, p_branch_id, p_role, true, v_caller_id, now())
    on conflict (user_id, branch_id)
    do update set role = excluded.role, is_active = true, updated_at = now(), granted_by = v_caller_id;

    insert into public.audit_logs (
      branch_id,
      actor_user_id,
      actor_type,
      action,
      resource_type,
      resource_id,
      outcome,
      metadata
    ) values (
      p_branch_id,
      v_caller_id,
      'user',
      'membership.assigned',
      'user',
      p_user_id::text,
      'success',
      jsonb_build_object('branch_id', p_branch_id, 'role', p_role)
    );
  elsif p_action = 'revoke' then
    delete from public.branch_memberships
    where user_id = p_user_id and branch_id = p_branch_id;

    insert into public.audit_logs (
      branch_id,
      actor_user_id,
      actor_type,
      action,
      resource_type,
      resource_id,
      outcome,
      metadata
    ) values (
      p_branch_id,
      v_caller_id,
      'user',
      'membership.revoked',
      'user',
      p_user_id::text,
      'success',
      jsonb_build_object('branch_id', p_branch_id, 'revoked_role', p_role)
    );
  else
    raise exception 'Invalid action: specify assign or revoke.';
  end if;

  return true;
end;
$$;

-- 5. Manage global roles
create or replace function public.admin_manage_global_role(
  p_user_id uuid,
  p_role public.global_role,
  p_action text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_super_admin_count int;
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (select private.has_global_role('super_admin'::public.global_role)) then
    raise exception 'Permission denied: Only Super Admins can manage global roles.';
  end if;

  v_caller_id := (select auth.uid());

  if p_action = 'grant' then
    insert into public.global_user_roles (user_id, role, granted_by)
    values (p_user_id, p_role, v_caller_id)
    on conflict (user_id, role) do nothing;

    insert into public.audit_logs (
      branch_id,
      actor_user_id,
      actor_type,
      action,
      resource_type,
      resource_id,
      outcome,
      metadata
    ) values (
      null,
      v_caller_id,
      'user',
      'role.granted',
      'user',
      p_user_id::text,
      'success',
      jsonb_build_object('granted_role', p_role)
    );
  elsif p_action = 'revoke' then
    if p_role = 'super_admin'::public.global_role then
      select count(*) into v_super_admin_count
      from public.global_user_roles
      where role = 'super_admin'::public.global_role;

      if v_super_admin_count <= 1 and exists (
        select 1 from public.global_user_roles where user_id = p_user_id and role = 'super_admin'::public.global_role
      ) then
        raise exception 'Cannot revoke the last remaining Super Admin.';
      end if;
    end if;

    delete from public.global_user_roles
    where user_id = p_user_id and role = p_role;

    insert into public.audit_logs (
      branch_id,
      actor_user_id,
      actor_type,
      action,
      resource_type,
      resource_id,
      outcome,
      metadata
    ) values (
      null,
      v_caller_id,
      'user',
      'role.revoked',
      'user',
      p_user_id::text,
      'success',
      jsonb_build_object('revoked_role', p_role)
    );
  else
    raise exception 'Invalid action: specify grant or revoke.';
  end if;

  return true;
end;
$$;

-- 6. Read portal users directory for Head Office roles
create or replace function public.admin_get_portal_users()
returns table (
  id uuid,
  email text,
  display_name text,
  is_active boolean,
  created_at timestamptz,
  updated_at timestamptz,
  global_roles text[],
  branch_memberships jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if not (
    (select private.has_global_role('super_admin'::public.global_role))
    or (select private.has_global_role('head_office_admin'::public.global_role))
    or (select private.has_global_role('head_office_auditor'::public.global_role))
  ) then
    raise exception 'Permission denied: Head Office role required.';
  end if;

  return query
  select
    p.id,
    coalesce(u.email::text, '')::text as email,
    p.display_name,
    p.is_active,
    p.created_at,
    p.updated_at,
    coalesce(
      (
        select array_agg(gur.role::text order by gur.role)
        from public.global_user_roles gur
        where gur.user_id = p.id
      ),
      array[]::text[]
    ) as global_roles,
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'branch_id', bm.branch_id,
            'branch_name', b.name,
            'branch_code', b.code,
            'role', bm.role,
            'is_active', bm.is_active
          ) order by b.name
        )
        from public.branch_memberships bm
        join public.branches b on b.id = bm.branch_id
        where bm.user_id = p.id
      ),
      '[]'::jsonb
    ) as branch_memberships
  from public.profiles p
  left join auth.users u on u.id = p.id
  order by p.created_at desc;
end;
$$;

-- Explicit privilege grants
revoke all on function public.admin_create_branch(text, text, public.branch_status, text) from public, anon;
grant execute on function public.admin_create_branch(text, text, public.branch_status, text) to authenticated;

revoke all on function public.admin_update_branch(uuid, text, public.branch_status, text) from public, anon;
grant execute on function public.admin_update_branch(uuid, text, public.branch_status, text) to authenticated;

revoke all on function public.admin_toggle_user_active(uuid, boolean) from public, anon;
grant execute on function public.admin_toggle_user_active(uuid, boolean) to authenticated;

revoke all on function public.admin_manage_branch_membership(uuid, uuid, public.branch_role, text) from public, anon;
grant execute on function public.admin_manage_branch_membership(uuid, uuid, public.branch_role, text) to authenticated;

revoke all on function public.admin_manage_global_role(uuid, public.global_role, text) from public, anon;
grant execute on function public.admin_manage_global_role(uuid, public.global_role, text) to authenticated;

revoke all on function public.admin_get_portal_users() from public, anon;
grant execute on function public.admin_get_portal_users() to authenticated;

commit;
