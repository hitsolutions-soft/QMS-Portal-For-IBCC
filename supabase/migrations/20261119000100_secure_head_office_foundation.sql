-- QMS Head Office Portal: secure foundation
-- No ticket/queue payload schema is introduced here. That must be mapped to the
-- deployed branch QMS schema before synchronization is enabled.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated;

create type public.global_role as enum (
  'super_admin',
  'head_office_admin',
  'head_office_auditor'
);

create type public.branch_role as enum (
  'branch_manager',
  'branch_operator'
);

create type public.branch_status as enum (
  'active',
  'inactive',
  'maintenance'
);

create type public.audit_actor_type as enum (
  'user',
  'branch_device',
  'system'
);

create type public.audit_outcome as enum (
  'success',
  'denied',
  'failure'
);

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 100),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.branches (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code = upper(code) and code ~ '^[A-Z0-9_-]{2,24}$'),
  name text not null check (char_length(name) between 2 and 120),
  status public.branch_status not null default 'active',
  timezone text not null default 'Asia/Karachi' check (char_length(timezone) <= 64),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.global_user_roles (
  user_id uuid not null references auth.users(id) on delete cascade,
  role public.global_role not null,
  granted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (user_id, role)
);

create table public.branch_memberships (
  user_id uuid not null references auth.users(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete restrict,
  role public.branch_role not null,
  is_active boolean not null default true,
  granted_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, branch_id)
);

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid references public.branches(id) on delete set null,
  -- Keep the actor UUID even if the Auth account is later removed.
  actor_user_id uuid,
  actor_type public.audit_actor_type not null,
  action text not null check (char_length(action) between 2 and 120),
  resource_type text not null check (char_length(resource_type) between 2 and 80),
  resource_id text check (resource_id is null or char_length(resource_id) <= 160),
  outcome public.audit_outcome not null,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);

create index branches_status_idx on public.branches(status);
create index branch_memberships_branch_active_idx on public.branch_memberships(branch_id, is_active);
create index audit_logs_created_at_idx on public.audit_logs(created_at desc);
create index audit_logs_branch_created_at_idx on public.audit_logs(branch_id, created_at desc);
create index audit_logs_actor_created_at_idx on public.audit_logs(actor_user_id, created_at desc);

-- Small, fixed-purpose SECURITY DEFINER helpers avoid recursive RLS policies.
-- They contain no dynamic SQL, use a fixed empty search_path and return booleans only.
create or replace function private.has_global_role(_role public.global_role)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.global_user_roles gur
    where gur.user_id = (select auth.uid())
      and gur.role = _role
  );
$$;

create or replace function private.is_active_branch_member(_branch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.branch_memberships bm
    where bm.user_id = (select auth.uid())
      and bm.branch_id = _branch_id
      and bm.is_active = true
  );
$$;

create or replace function private.has_branch_role(_branch_id uuid, _role public.branch_role)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.branch_memberships bm
    where bm.user_id = (select auth.uid())
      and bm.branch_id = _branch_id
      and bm.role = _role
      and bm.is_active = true
  );
$$;

revoke all on function private.has_global_role(public.global_role) from public, anon;
revoke all on function private.is_active_branch_member(uuid) from public, anon;
revoke all on function private.has_branch_role(uuid, public.branch_role) from public, anon;
grant execute on function private.has_global_role(public.global_role) to authenticated;
grant execute on function private.is_active_branch_member(uuid) to authenticated;
grant execute on function private.has_branch_role(uuid, public.branch_role) to authenticated;

-- Provision a profile automatically when an invited Auth user is created.
create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    left(coalesce(new.raw_user_meta_data ->> 'display_name', ''), 100)
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke all on function public.handle_new_auth_user() from public, anon, authenticated;
create trigger on_auth_user_created_qms_profile
after insert on auth.users
for each row execute function public.handle_new_auth_user();

-- Audit rows cannot be altered or deleted by any application operation.
create or replace function private.reject_audit_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_logs is append-only';
end;
$$;
revoke all on function private.reject_audit_mutation() from public, anon, authenticated;
create trigger audit_logs_no_update
before update or delete on public.audit_logs
for each row execute function private.reject_audit_mutation();

-- RLS is enabled and forced on every portal table in the public/API schema.
alter table public.profiles enable row level security;
alter table public.profiles force row level security;
alter table public.branches enable row level security;
alter table public.branches force row level security;
alter table public.global_user_roles enable row level security;
alter table public.global_user_roles force row level security;
alter table public.branch_memberships enable row level security;
alter table public.branch_memberships force row level security;
alter table public.audit_logs enable row level security;
alter table public.audit_logs force row level security;

-- MFA is restrictive: it applies in addition to every table-specific allow policy.
create policy profiles_require_aal2
on public.profiles as restrictive for select to authenticated
using ((select auth.jwt() ->> 'aal') = 'aal2');
create policy branches_require_aal2
on public.branches as restrictive for select to authenticated
using ((select auth.jwt() ->> 'aal') = 'aal2');
create policy global_roles_require_aal2
on public.global_user_roles as restrictive for select to authenticated
using ((select auth.jwt() ->> 'aal') = 'aal2');
create policy branch_memberships_require_aal2
on public.branch_memberships as restrictive for select to authenticated
using ((select auth.jwt() ->> 'aal') = 'aal2');
create policy audit_logs_require_aal2
on public.audit_logs as restrictive for select to authenticated
using ((select auth.jwt() ->> 'aal') = 'aal2');

-- Profiles: users may read only their own profile; HO roles may read all profiles.
create policy profiles_read_self_or_head_office
on public.profiles for select to authenticated
using (
  id = (select auth.uid())
  or (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
);

-- Branch list: HO roles see all branches; branch roles see only assigned branches.
create policy branches_read_authorized_scope
on public.branches for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.is_active_branch_member(id))
);

-- Global roles are readable by their owner and by HO administrators/auditors.
create policy global_roles_read_self_or_head_office
on public.global_user_roles for select to authenticated
using (
  user_id = (select auth.uid())
  or (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
);

-- Memberships: users see their own; HO can see all; branch managers see their branch.
create policy branch_memberships_read_authorized_scope
on public.branch_memberships for select to authenticated
using (
  user_id = (select auth.uid())
  or (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (select private.has_branch_role(branch_id, 'branch_manager'::public.branch_role))
);

-- Only HO roles and the manager of that exact branch can read its audit records.
create policy audit_logs_read_authorized_scope
on public.audit_logs for select to authenticated
using (
  (select private.has_global_role('super_admin'::public.global_role))
  or (select private.has_global_role('head_office_admin'::public.global_role))
  or (select private.has_global_role('head_office_auditor'::public.global_role))
  or (
    branch_id is not null
    and (select private.has_branch_role(branch_id, 'branch_manager'::public.branch_role))
  )
);

-- Explicit grants: authenticated clients receive SELECT only. All writes are server-side.
revoke all on public.profiles, public.branches, public.global_user_roles,
  public.branch_memberships, public.audit_logs from anon, authenticated;
grant select on public.profiles, public.branches, public.global_user_roles,
  public.branch_memberships, public.audit_logs to authenticated;

-- Future public tables do not silently acquire browser privileges.
alter default privileges in schema public revoke all on tables from anon, authenticated;

commit;
