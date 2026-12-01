# Security & PostgreSQL Row Level Security (RLS) Design Specification

**Project:** QMS Head Office Portal  
**Security Standard:** Zero-Trust Enterprise Multi-Tenancy  
**Document Version:** 1.0.0 (Production Blueprint)

---

## 1. Threat Model & Security Posture

The QMS Head Office Portal operates under an adversarial threat model with zero implicit trust:
1. **Adversarial Browser Input:** Client-side JavaScript bundles and browser network requests are completely untrusted. User input, requested branch IDs, and payload parameters must be validated server-side by PostgreSQL RLS and Edge Function policies.
2. **Cross-Tenant Breach Attempt:** Branch Managers and local operators from Branch A must never be able to read, mutate, or deduce information regarding Branch B.
3. **Public Enumeration & Tampering:** The public QR queue tracking endpoint must withstand automated brute-force scraping, ticket harvesting, and citizen data extraction.
4. **Credential Exfiltration:** Cloud service-role keys and database connection strings must never be accessible to client browsers or distributed to branch installations.

---

## 2. The 10 Strict Branch Security Requirements

| # | Requirement | Implementation & Enforcement Mechanism |
| :- | :--- | :--- |
| **1** | **Branch A cannot read Branch B** | PostgreSQL RLS filters all `SELECT` queries through `private.is_active_branch_member(branch_id)` or verified organizational administrative roles. |
| **2** | **Branch B cannot modify Branch A** | PostgreSQL RLS explicitly forbids client `UPDATE`, `INSERT`, `DELETE` operations across tenants; all mutations route through Security Definer functions with caller verification. |
| **3** | **Browser Branch IDs are untrusted** | In all RPCs, caller branch identity is derived strictly from `auth.uid()` mapped against `public.branch_memberships` or `private.has_global_role(...)`. |
| **4** | **Installation identity validated server-side** | Branch sync requests present an `x-branch-key`. Edge Functions hash it via SHA-256 and look up `public.branch_installations`. Ingested events with mismatched branch IDs are immediately rejected with HTTP 403. |
| **5** | **Super Admin Organization Access** | Users with `super_admin` role have cross-branch visibility for monitoring and governance, enforced via `private.has_global_role('super_admin')`. |
| **6** | **Head Office Admin Permissions** | Users with `head_office_admin` can manage branches, activation codes, and review operations without full super-admin destructive privileges. |
| **7** | **Branch Manager Branch Scoping** | Users with `branch_manager` role are strictly locked to their assigned `branch_id` in `public.branch_memberships`. |
| **8** | **Auditor Read-Only Access** | Users with `head_office_auditor` have read-only `SELECT` permissions across operational tables and audit trails; mutation RPCs deny them automatically. |
| **9** | **Anonymous Access Denial** | Anonymous users (`anon`) have `REVOKE ALL` on all operational and control-plane tables. The only accessible RPC is `public_track_ticket_by_token`, which accepts an opaque hash and outputs a sanitized view. |
| **10**| **Edge Function & View Security** | All Edge Functions authenticate incoming requests (`x-branch-key` for branches, Supabase Auth JWT for portal users, or rate-limited public calls). Database views preserve caller RLS context (`security_invoker = true`). |

---

## 3. PostgreSQL RLS Policies Architecture

Every private table in the database has RLS explicitly enabled and forced:
```sql
alter table public.TABLE_NAME enable row level security;
alter table public.TABLE_NAME force row level security;
```

### 3.1 Two-Tier Restrictive and Permissive Policy Pattern
Our database employs a two-tier policy pattern:
1. **Restrictive Barrier Policy (`AS RESTRICTIVE`):**
   Requires that the caller's session has achieved the required Authenticator Assurance Level (AAL2 MFA):
   ```sql
   create policy TABLE_NAME_require_aal
   on public.TABLE_NAME as restrictive for all to authenticated
   using ((select private.is_aal_sufficient()));
   ```
2. **Permissive Scope Policy (`FOR SELECT`):**
   Evaluates role-based and branch-scoped authorization:
   ```sql
   create policy TABLE_NAME_select
   on public.TABLE_NAME for select to authenticated
   using (
     (select private.has_global_role('super_admin'::public.global_role))
     or (select private.has_global_role('head_office_admin'::public.global_role))
     or (select private.has_global_role('head_office_auditor'::public.global_role))
     or (select private.is_active_branch_member(branch_id))
   );
   ```

### 3.2 Security Definer Hardening Standards
All administrative and operational RPC functions adhere strictly to PostgreSQL security hardening standards:
- **`SECURITY DEFINER`**: Runs with creator privileges to maintain controlled data access.
- **`SET search_path = ''`**: Prevents search-path injection and Trojan schema attacks.
- **Schema Qualification**: All referenced tables, functions, and extensions are explicitly schema-qualified (e.g., `public.branches`, `private.is_aal_sufficient()`, `extensions.digest()`, `auth.uid()`).
- **Granular Execution Grants**: Direct execution is revoked from `public` and `anon`, and granted selectively to `authenticated` or `service_role`.

---

## 4. Multi-Factor Authentication (MFA) & Session Lifecycle

### Production Requirement: Mandatory MFA (AAL2)
- In production, all administrative users (Super Admin, Head Office Admin, Branch Manager) must enroll in TOTP-based Multi-Factor Authentication.
- Any request with `aal1` (single-factor password only) is automatically denied access to sensitive operational records by `private.is_aal_sufficient()`.
- The development-only AAL1 bypass exists solely in controlled test environments and is strictly prohibited in production.

### Account Activation & Session Revocation
- **Invitation-Only Governance:** Public user registration is disabled in Supabase Auth. Only Super Admins can invite new users via the Admin API.
- **Instant Session Revocation:** When an administrator deactivates a user account or revokes a session in User Management, the user's refresh tokens are invalidated via `supabase.auth.admin.signOut(userId, 'global')`, immediately cutting off all active sessions.

---

## 5. Defense-in-Depth PII & Secret Quarantine

The central database and cloud Edge Functions enforce **STRICT ZERO CITIZEN PII**:
- Prohibited fields include: `applicant_name`, `patient_name`, `cnic`, `phone`, `email`, `national_id`, `password`, `secret`.
- If a branch accidentally submits an event containing any prohibited key in its payload or metadata:
  1. The Cloud Gateway Edge Function (`/branch-sync-ingest`) intercepts and rejects the batch with HTTP 422 Unprocessable Entity.
  2. The event is quarantined without entering `public.ingested_events`.
  3. A security incident is logged in `public.audit_logs`.
