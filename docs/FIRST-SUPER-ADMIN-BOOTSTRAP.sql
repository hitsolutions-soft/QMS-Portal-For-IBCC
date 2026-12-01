-- ONE-TIME BOOTSTRAP ONLY — run in the Supabase SQL Editor as a project owner.
-- 1. Invite the first account using Supabase Dashboard > Authentication > Users.
-- 2. Have the invited user sign in and complete mandatory TOTP MFA enrollment.
-- 3. Replace the UUID below with that Auth user's id.
-- 4. Execute once, then retain the approval/change record securely.

insert into public.global_user_roles (user_id, role, granted_by)
values (
  'REPLACE-WITH-AUTH-USER-UUID'::uuid,
  'super_admin'::public.global_role,
  'REPLACE-WITH-AUTH-USER-UUID'::uuid
);

-- This intentionally is not an application RPC and must not be exposed to users.
