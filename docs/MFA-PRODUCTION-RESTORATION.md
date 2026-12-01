# Mandatory MFA Restoration Procedure (Production Deployment)

This document specifies the exact, safe procedure to restore mandatory Multi-Factor Authentication (AAL2 / TOTP) before deploying the QMS Head Office Portal to production.

---

## 1. Context & Security Guarantee

During development, email/password login is permitted without mandatory TOTP MFA by:
1. React authentication conditionally allowing AAL1 in development mode (`import.meta.env.DEV`).
2. PostgreSQL restrictive Row Level Security (RLS) policies routing through `private.is_aal_sufficient()`, which strictly verifies:
   - The token issuer (`iss`) matches the dedicated development project (`cqihgaxxpyrhuxbdldhw`) or local stack (`127.0.0.1`).
   - The private configuration entry `allow_dev_aal1 = 'true'` exists in `private.system_settings`.
3. Edge Functions checking the dedicated development project ref before permitting AAL1 for privileged operations.

In production, AAL2 is mandatory. No browser client, environment variable, or client parameter can bypass database RLS.

---

## 2. Pre-Deployment Restoration Steps

Before promoting any build or database to production, perform the following steps:

### Step 1: Execute `docs/RESTORE-MFA-PRODUCTION.sql`
Run the script in the production Supabase SQL Editor (or using `supabase db execute` / migration):

```sql
-- File: docs/RESTORE-MFA-PRODUCTION.sql
-- 1. Disables the development setting in private schema
update private.system_settings
set value = 'false', updated_at = now()
where key = 'allow_dev_aal1';

-- 2. Restores strict AAL2 enforcement in private.is_aal_sufficient()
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

-- 3. Re-enforces restrictive AAL2 policies on all five foundation tables
alter policy profiles_require_aal2 on public.profiles using ((select auth.jwt() ->> 'aal') = 'aal2');
alter policy branches_require_aal2 on public.branches using ((select auth.jwt() ->> 'aal') = 'aal2');
alter policy global_roles_require_aal2 on public.global_user_roles using ((select auth.jwt() ->> 'aal') = 'aal2');
alter policy branch_memberships_require_aal2 on public.branch_memberships using ((select auth.jwt() ->> 'aal') = 'aal2');
alter policy audit_logs_require_aal2 on public.audit_logs using ((select auth.jwt() ->> 'aal') = 'aal2');
```

The script includes built-in verification assertions that will abort with an exception if an AAL1 session is accepted.

### Step 2: Supabase Project Configuration
In the Production Supabase Dashboard:
1. Navigate to **Authentication** > **Multi-Factor**.
2. Verify that **TOTP (Time-based One-time Password)** is **Enabled**.
3. Verify that **Max enrolled factors per user** is at least 1.

### Step 3: Edge Function Secrets
Ensure the following secrets are configured on the production Edge Function:
- `SUPABASE_URL`: Production Supabase URL
- `SUPABASE_ANON_KEY`: Production Anon key
- `SUPABASE_SERVICE_ROLE_KEY`: Production Service Role key
- `PORTAL_ORIGIN`: Exact production domain (e.g., `https://qms-portal.organization.org`)
- `ENVIRONMENT`: Set to `production`

### Step 4: Frontend Production Build
Build the frontend with production configuration:
```bash
npm run build
```
Vite automatically sets `import.meta.env.DEV = false` and `import.meta.env.MODE = 'production'`, which:
- Enforces mandatory TOTP enrollment on first login.
- Enforces mandatory TOTP verification challenge for existing factors.
- Displays strict AAL2 indicators on all portal screens.

---

## 3. Post-Deployment Verification Checklist

Verify the following directly in the production environment:

- [ ] **AAL1 RLS Block:** Log in with email and password without completing TOTP. Attempting to query `public.branches`, `public.profiles`, `public.audit_logs`, `public.global_user_roles`, or `public.branch_memberships` returns 0 rows.
- [ ] **Edge Function Block:** Invoking `admin-invite-user` with an AAL1 token receives `HTTP 403 Forbidden: "A verified MFA session is required."`.
- [ ] **TOTP Enrollment:** A new user is directed to the MFA enrollment screen with a setup secret and must enter a valid 6-digit code.
- [ ] **AAL2 Access:** After completing TOTP verification, session assurance upgrades to AAL2 and protected data renders properly.
