# Security Verification Plan

Target: OWASP ASVS 5.0.0, using Level 2 as the baseline verification target. This document is an implementation checklist, not a claim of ASVS certification.

## Authentication and MFA

- [ ] Public sign-up is disabled in the hosted Supabase project.
- [ ] Password-only session cannot read any protected portal table.
- [ ] AAL1 session cannot invoke privileged Edge Functions.
- [ ] Valid TOTP upgrades the session to AAL2.
- [ ] Invalid, expired and replayed TOTP codes are rejected.
- [ ] Unverified/pending factors do not grant access.
- [ ] Suspended users and revoked sessions lose access.
- [ ] Password recovery and email-change flows preserve MFA requirements.

## Authorization and branch isolation

Create at least two branches (A and B), plus one user for each role. Verify both allowed and denied cases.

- [ ] Branch A manager can read A but cannot read B.
- [ ] Branch A operator can read only the operational records explicitly granted to operators.
- [ ] Branch A manager cannot write global roles or other branch memberships.
- [ ] Branch B user cannot retrieve Branch A data by changing IDs or filters.
- [ ] Head Office Auditor can read approved organization-wide audit/report views but cannot mutate records.
- [ ] Head Office Admin cannot grant Super Admin privileges.
- [ ] A user cannot self-assign a global role or alter their membership.
- [ ] Disabled membership removes access without relying on frontend logout.

## Database and API

- [ ] RLS enabled and forced on every exposed table.
- [ ] Anonymous role has no access to protected tables.
- [ ] Authenticated role has SELECT only on foundation tables.
- [ ] No service-role/secret key occurs in source, build output, source maps or browser network requests.
- [ ] Security-definer functions have fixed `search_path`, no dynamic SQL and minimal privileges.
- [ ] Audit rows reject UPDATE and DELETE for application roles.
- [ ] Malformed and oversized inputs are rejected by Edge Functions.
- [ ] Edge Function verifies JWT, AAL2 and database-backed Super Admin role.
- [ ] Edge Function CORS uses the exact production portal origin (CORS is not treated as authorization).
- [ ] Rate limiting is enforced at the edge/API layer before public production exposure.

## Web application

- [ ] CSP is verified against actual hosted build and Supabase project domain.
- [ ] XSS, clickjacking, CSRF/session handling and open-redirect tests pass.
- [ ] Dependency audit has no unaccepted critical/high vulnerabilities.
- [ ] Error messages do not reveal secrets, SQL, stack traces or internal credentials.
- [ ] Shared workstation sign-out clears the tab-scoped session.

## Audit, resilience and operations

- [ ] Login, invitation, role change, branch change, sync failure and report export events are logged.
- [ ] Audit records include actor, action, resource, branch, result and timestamp without unnecessary applicant PII.
- [ ] Audit events cannot be edited by application accounts.
- [ ] Backup restore is exercised on an isolated project.
- [ ] Branch outage/retry/replay/duplicate/out-of-order sync tests pass before live metrics are enabled.
- [ ] Incident response, key rotation and account revocation runbooks are approved.
