# Security Architecture — QMS Head Office Portal

## Trust boundaries

1. **Browser:** untrusted. It receives only the Supabase publishable key and the signed-in user's short-lived session. It is never trusted to decide branch scope or role permissions.
2. **Supabase Auth:** verifies identity. The portal requires TOTP MFA and checks the resulting AAL2 session.
3. **PostgreSQL:** authoritative authorization point. RLS policies combine identity, global role, branch membership and AAL2.
4. **Edge Functions:** only location for privileged administration and data-ingestion operations. They validate the bearer token, AAL2, and the caller's database-backed role before using server credentials.
5. **Branch QMS installation:** separate trust boundary. Each branch must authenticate as its own device identity; a branch ID supplied in a request is never proof of branch identity.

## Non-negotiable controls

- Public Auth signups disabled in the hosted project.
- Mandatory TOTP MFA for every human portal account; database read policies require `aal2`.
- No service-role key in frontend or Electron renderer bundles.
- No browser-side inserts, updates or deletes on foundation control tables.
- Branch scope resolved from server-side memberships, not trusted from client parameters.
- RLS enabled and forced for all portal foundation tables.
- `private` helper functions use `SECURITY DEFINER`, a fixed empty `search_path`, no dynamic SQL, and return booleans only.
- Audit data is write-only to trusted server-side services and is append-only for application operations.
- Security-sensitive events must be audited; failures to write mandatory audit records must fail closed for the corresponding administrative action.
- Keep browser storage tab-scoped; it remains JavaScript-readable, so CSP, output encoding and XSS prevention are still mandatory.

## Branch isolation model

Global roles (`super_admin`, `head_office_admin`, `head_office_auditor`) can read the organization-wide branch registry and audit scope. Branch roles are represented by `(user_id, branch_id, role, is_active)` memberships. A branch user sees a branch only when an active membership exists. Branch manager audit access is limited to the exact branch id.

Do not create a policy that trusts `branch_id` from a URL, form, browser claim, Electron request body or query string without verifying the authenticated device/user membership on the server.

## Human account lifecycle

- First Super Admin is bootstrapped through a controlled project-owner SQL operation.
- Further user invitations go through `admin-invite-user` only.
- The Edge Function requires a valid JWT, current AAL2 and the `super_admin` role read from PostgreSQL.
- New users are assigned a role before access is possible; if assignment or audit recording fails, the invitation is rolled back.
- Super Admin grants are intentionally excluded from the standard invitation endpoint.
- Account suspension/revocation and forced session revocation remain required before production.

## Device identity and branch ingestion (next implementation stage)

A branch sync agent must use a unique per-installation credential, stored with Windows DPAPI on the branch host. The cloud must store only a verifier/hash, support rotation/revocation, map the credential to one branch, reject cross-branch payloads, validate event schemas, enforce idempotency, and record accepted/rejected sync attempts. Device credentials must never be shared between branches or placed in browser code.

A transactional outbox in each branch database is required so each ticket/state transition is delivered at least once and deduplicated centrally. Do not claim end-to-end delivery until outbox persistence, retry, replay, duplicate, out-of-order and network-outage tests pass.

## Production gaps that remain open

- Edge Function/API rate limiting and abuse monitoring.
- CSP report-only rollout, then enforcement verification against actual production domain(s).
- Password reset and recovery workflow review.
- Session idle timeout and administrative revocation UX.
- Audit retention, export, backup immutability and restore drills.
- Security alerting and central log shipping.
- Dependency scanning, SAST, DAST and penetration test.
- Automated RLS negative tests using at least two branches and each role.
