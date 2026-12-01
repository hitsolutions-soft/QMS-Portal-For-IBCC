# QMS Head Office Portal — Foundation 0.1.0

A separate React + TypeScript web portal for centralized QMS administration. This initial codebase establishes the authentication, authorization, branch registry, audit access, and UI foundation. It deliberately does **not** pretend to display live tickets/counters before the actual branch database and synchronization contract have been inspected.

## Implemented in this foundation

- React 19 + TypeScript 7 + Vite 8 application shell.
- Supabase Auth password sign-in; no public registration UI.
- Mandatory TOTP authenticator enrollment/challenge before portal access.
- Browser session scoped to `sessionStorage` (not persistent local storage).
- Supabase PostgreSQL foundation: profiles, branches, global roles, branch memberships, audit log.
- Row Level Security and restrictive AAL2 policies on all foundation tables.
- Browser clients have `SELECT` grants only; privileged writes are server-side.
- Audit records are append-only to application operations.
- Super Admin-only `admin-invite-user` Edge Function, with AAL2 verification and server-side role assignment.
- Security headers and a restrictive Content Security Policy for Vercel deployment.
- Dashboard, branch directory, audit-trail views and responsive layout.

## Not implemented yet

- Branch QMS device registration and credential rotation.
- Branch-to-cloud transactional outbox / retry / idempotency integration.
- Ticket, department, counter, queue event, feedback and QR tracking data models.
- Live ticket / counter metrics and historical report generation.
- Branch creation/deactivation administration UI.
- Production monitoring, rate limiting/WAF policy, backup policy and external penetration test.

These are intentionally separate milestones. The branch sync contract must be mapped to the real local QMS schema before any cloud ingestion schema is finalized.

## Requirements

- Node.js 20.19+ or 22.12+ (required by the current Vite 8 toolchain).
- npm.
- Supabase project with PostgreSQL and Auth enabled.
- Supabase CLI for local database testing/migrations.

## Run locally

1. Copy `.env.example` to `.env.local`.
2. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` using the project URL and publishable key from Supabase Project Settings → API.
3. Install packages and start the development server:

   ```powershell
   npm install
   npm run dev
   ```

4. Apply the migration to a **new development Supabase project first**:

   ```powershell
   npx supabase link --project-ref YOUR_PROJECT_REF
   npx supabase db push
   ```

5. Turn off public signups in the production Supabase Auth settings. The local `supabase/config.toml` also sets `enable_signup = false`; verify the setting separately in the hosted project.
6. Invite the first administrator from Supabase Dashboard → Authentication → Users. Have that user sign in and enroll TOTP MFA.
7. Assign the first Super Admin role using the one-time SQL in `docs/FIRST-SUPER-ADMIN-BOOTSTRAP.sql`.
8. Set the function secret and deploy `admin-invite-user`:

   ```powershell
   npx supabase secrets set PORTAL_ORIGIN=https://YOUR_PORTAL_DOMAIN
   npx supabase functions deploy admin-invite-user
   ```

> Do not apply this migration blindly to an existing QMS Supabase project. It creates new portal tables and role types. Review project state and take a backup first.

## Edge Function configuration

Deploy `admin-invite-user` after linking the intended Supabase project. Configure:

- `PORTAL_ORIGIN`: exact production portal origin, e.g. `https://qms-ho.example.com` (no trailing slash).
- Supabase-provided `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` secrets.

The service-role key is used only inside the Edge Function. **Never** add it to `.env.local`, any `VITE_` variable, the browser bundle, Electron renderer, or source control.

The invitation function permits a Super Admin with an AAL2 session to invite Head Office Admins, Head Office Auditors, Branch Managers, and Branch Operators. It does not permit assigning another Super Admin through this endpoint; bootstrap or elevated Super Admin changes must use a controlled server-side procedure and an audit record.

## Database security model

| Role | Scope |
|---|---|
| `super_admin` | All branches and portal administration |
| `head_office_admin` | All branch records and operational reporting |
| `head_office_auditor` | Read-only organization-wide audit/report scope |
| `branch_manager` | Assigned branch, memberships and branch audit history |
| `branch_operator` | Assigned branch's permitted operational scope (operational write APIs are not yet implemented) |

All data tables exposed through the public Data API must have RLS enabled. The foundation migration applies an additional restrictive `aal2` policy to reads. Application users receive no direct write grants to the foundation tables.

## Current data semantics

The Overview cards show a real branch count only after the Supabase connection and RLS-protected branch query succeed. Live tickets, active counters and synchronization health remain labelled as not connected/pending until the branch sync service is implemented. Empty audit lists are genuine empty results, not fabricated demo entries.

## Commands

```powershell
npm run typecheck
npm run build
```

Use `npx supabase test db` once database policy tests are added and run them against a disposable test project before each release.
