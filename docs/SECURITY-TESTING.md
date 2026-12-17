# Security Testing — Local Isolation & Read-Only Production Verification

_Last updated: 2026-12-16_

Portal security verification is split into two independent tools:

| Command | Target | Writes? | Runs in `npm test`? |
|---|---|---|---|
| `npm run test:security` | Ephemeral local PostgreSQL + real migration chain + real branch Edge Function handlers | Local throwaway DB only | Yes |
| `QMS_VERIFY_PROD_READONLY=1 npm run verify:prod:security` | Linked hosted project | **Never** | No (opt-in) |

## 1. `test:security` — isolated local suite

`scripts/test-security.ts` (harness: `scripts/lib/localSupabase.ts`):

- Starts a throwaway PostgreSQL 15+ cluster in the OS temp dir on a random
  `127.0.0.1` port (binaries from `PG_BIN_DIR`, a standard PostgreSQL install,
  or the bundled Universal installer). The data directory is deleted afterwards.
- Installs Supabase shims (`anon`, `authenticated`, `service_role`,
  `supabase_read_only_user`, `auth.users`, `auth.jwt()/uid()/role()`), then
  replays **every** migration in `supabase/migrations` in order (except the
  hosted-only `20261209000100_temp_super_admin_72h_mfa_exception.sql`).
- Seeds its own fixtures (Alice/Bob/Eve/Charlie/David plus inactive,
  unconfirmed, banned and deleted admins). **No production users or data are needed.**
- Runs the real `branch-revoke`, `branch-rotate-key`, `branch-feedback-sync`,
  `branch-sync-ingest` and `branch-sync-watermarks` handlers in-process against
  the local database (no Docker / `supabase start` required).

Coverage (69 checks): AAL fail-closed and active-account enforcement; table
privileges; RLS enabled **and** forced on every public table; SECURITY DEFINER
ownership / `search_path` pinning; service-role-only RPC ACLs; audit-log
append-only behaviour; RBAC and cross-branch isolation; x-branch-key-only
authentication, Mode C retirement, cross-branch spoof rejection, suspended /
revoked lifecycle enforcement, key-rotation retirement and secret-free errors.

## 2. `verify:prod:security` — strictly read-only production check

`scripts/verify-production-security-readonly.ts`:

- Refuses to run unless `QMS_VERIFY_PROD_READONLY=1` is set.
- Sends only single `SELECT` statements over catalog metadata, via
  `supabase db query --remote --read-only`. The CLI rejects anything other than
  `SELECT/WITH/VALUES/TABLE/SHOW/EXPLAIN` before sending, and executes inside a
  read-only transaction. `--yes` is never passed. The script additionally
  refuses any statement containing a write/DDL/transaction keyword.
- Reads no row data and needs no fixtures. It runs as `supabase_read_only_user`,
  which cannot `EXECUTE private.is_aal_sufficient()`; that function's behaviour is
  therefore proven by the local suite, and production verifies its deployed
  definition still contains every fail-closed predicate.
- Reports migration drift between `supabase/migrations` and
  `supabase_migrations.schema_migrations`.

### Result on 2026-12-16 (read-only run)

10 passed, 3 failed — all three failures are caused by unapplied migrations:

- **Drift:** 12 repository migrations are not applied in production:
  `20261202000500`, `20261203000100`, `20261214000100`–`20261214000300`,
  `20261215000100`–`20261215000600`, `20261216000100`.
- **anon can EXECUTE** `public.public_submit_ticket_feedback` and
  `public.public_track_ticket_by_token` (callable directly through the REST
  RPC endpoint with the public anon key, bypassing the Edge Function rate
  limits). Both grants are revoked by the pending
  `20261202000500_public_services_tracking_and_feedback.sql`.
- `service_role` holds `TRUNCATE` on `audit_logs` (informational): the
  append-only guard is a row-level trigger, which does not fire on `TRUNCATE`.
  No client role (`anon`, `authenticated`) holds it.

`public.rls_auto_enable` is the Supabase platform event-trigger function behind
the `ensure_rls` event trigger (pinned to `search_path=pg_catalog`, not directly
callable); the checker treats it accordingly.

## 3. Earlier transport failure (2026-12-16)

The previous `test:security` ran every check against the linked production
project with `supabase db query --remote --yes`. During one run it failed with:

```
DbQueryExecError: failed to execute query: HttpClientError: Transport error
(POST https://api.supabase.com/v1/projects/<ref>/database/query)
```

Findings:

- The error is raised by the Supabase CLI's HTTP client while calling the
  **Management API** `database/query` endpoint — the request/response did not
  complete at the transport layer. It is not a SQL error and not a database
  permission error.
- The two preceding read-only queries in the same run succeeded, and repeated
  read-only probes afterwards (`select 1`, plus the full read-only checker)
  succeeded, so it was transient (network or API-side), not systematic.
- The failing call was the third query: the audit-immutability block
  (`begin; insert into audit_logs …; rollback;`). Because it is wrapped in a
  transaction that ends in `rollback`, it cannot have persisted anything,
  whether or not the server received it.
- It cannot be reproduced in read-only mode: `--read-only` rejects `DO`
  blocks (`DbQueryReadOnlyStatementError`), which is one reason this check now
  runs only locally.

## 4. Other scripts that still contact production

These are **unchanged** and still call `supabase db query --remote --yes`
(some write data and are part of the default `npm test` chain):
`test-cloud-ingestion.ts`, `test-phase04-monitoring.ts`,
`test-phase05-analytics.ts`, `test-phase06-qr-and-feedback.ts`
(all in `npm test`), plus `test-phase06-cloud-qr-and-feedback.ts`,
`test-final-directives.ts`, `verify-e2e-deployment.ts` and
`seed-preview-ticket.ts`. `audit-secdef-functions.ts` was switched to
`--read-only`.
