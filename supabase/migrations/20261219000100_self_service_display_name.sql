-- Self-service display name
--
-- Lets any signed-in, active portal user set the name shown in the portal, in
-- System Logs and on printed reports. A user can change only their own profile:
-- the row is chosen by auth.uid(), never by a parameter. Profiles keep their
-- read-only RLS (no UPDATE policy); this SECURITY DEFINER function is the only
-- write path for a user's own name, and every change is written to audit_logs.

create or replace function public.update_my_display_name(p_display_name text)
returns public.profiles
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_name text := btrim(regexp_replace(coalesce(p_display_name, ''), '\s+', ' ', 'g'));
  v_old_name text;
  v_profile public.profiles;
begin
  if v_caller_id is null then
    raise exception 'Sign in to change your name.';
  end if;

  if not (select private.is_aal_sufficient()) then
    raise exception 'Sufficient MFA / AAL verification is required.';
  end if;

  if char_length(v_name) < 2 or char_length(v_name) > 100 then
    raise exception 'Name must be between 2 and 100 characters.';
  end if;

  if v_name ~ '[[:cntrl:]<>]' then
    raise exception 'Name contains characters that are not allowed.';
  end if;

  select display_name into v_old_name
  from public.profiles
  where id = v_caller_id and is_active = true
  for update;

  if not found then
    raise exception 'Your account is not active.';
  end if;

  update public.profiles
  set display_name = v_name,
      updated_at = now()
  where id = v_caller_id
  returning * into v_profile;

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
    'user.profile_updated',
    'user',
    v_caller_id::text,
    'success',
    jsonb_build_object('field', 'display_name', 'previous', v_old_name, 'current', v_name)
  );

  return v_profile;
end;
$$;

alter function public.update_my_display_name(text) owner to postgres;
revoke all on function public.update_my_display_name(text) from public, anon;
grant execute on function public.update_my_display_name(text) to authenticated;
