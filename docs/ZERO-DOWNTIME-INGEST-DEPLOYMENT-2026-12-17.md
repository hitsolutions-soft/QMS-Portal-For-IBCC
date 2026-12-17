# Zero-Downtime Deployment: Portal migrations and `branch-sync-ingest`

Prepared: 2026-12-17. Companion to `PRODUCTION-MIGRATION-PLAN-2026-12-17.md`. That document covers the backup, the per-file apply procedure and the migration order. This one covers how to sequence the 13 migrations and the Edge Function switch so that branch ingestion never stops.

Status: **plan only.** Nothing has been applied, deployed or written to production. All evidence below comes from a throwaway local PostgreSQL.

## 1. The rule

At every moment until the replacement Edge Function is verified, the deployed `branch-sync-ingest` v6 must keep working. v6 calls:

```
rpc('ingest_branch_event_batch', { p_installation_id, p_events, p_client_ip })
```

This document calls that **the three-argument call contract**. The sequence is **expand → switch → verify → (v2 rollout) → contract**. Nothing that removes the contract happens before verification.

## 2. How migration #5 keeps the contract (and why we keep it this way)

Migration #5 (`20261214000300_gateway_watermarks_and_protocol_ratchet`) does two things in **one** `BEGIN … COMMIT`:

1. It drops `ingest_branch_event_batch(uuid, jsonb, text)`.
2. It creates `ingest_branch_event_batch(uuid, jsonb, text, integer)` with `p_protocol_version DEFAULT 1`.

A three-argument call (positional, or named the way PostgREST issues it) resolves to the new function as protocol v1. No transaction ever sees a moment with no matching function.

**Do not try to keep the old `(uuid, jsonb, text)` overload next to the new one.** With both present, every three-argument call matches two candidates. PostgreSQL then raises `function … is not unique`, and PostgREST returns PGRST203. That would break v6, which is exactly what we are protecting. Migrations #5, #8, #9, #10 and #11 also assert `exactly 1 overload` inside their transactions, so they would abort.

The reviewed migration files therefore need **no edits**. The DEFAULT-based replacement is what preserves the contract.

### Evidence: local rehearsal (2026-12-17)

Setup:
- A throwaway PostgreSQL 15 with Supabase role and auth shims, using the repository's own `scripts/lib/localSupabase.ts`.
- The 20 production-applied migrations replayed in production order. The hosted-only `20261209000100` exception was skipped.
- The 13 pending migrations then applied **one at a time**.

After the baseline and after every step, a v6-shaped `ticket.created` batch went through the **named three-argument call**, followed by a replay of the same event:

| State | `ingest_branch_event_batch` signature | New event | Replay |
|---|---|---|---|
| Production today (baseline) | `(uuid,jsonb,text)` | accepted 1 | duplicate 1 |
| After #1 – #4 | `(uuid,jsonb,text)` | accepted 1 | duplicate 1 |
| After #5 | `(uuid,jsonb,text,integer)` | accepted 1, protocol 1 | duplicate 1 |
| After #6 – #13 (each step checked) | `(uuid,jsonb,text,integer)` | accepted 1, protocol 1 | duplicate 1 |

Protocol ratchet check, on the final schema:
- An installation that makes one **v2** call is then refused on its v1/three-argument calls with `SYNC_PROTOCOL_DOWNGRADE_REJECTED` (SQLSTATE 40303).
- An installation that never used v2 keeps working on v1.

**Consequence: rolling back to v6 is only safe while no installation has `sync_protocol_version > 1`.** The plan is built around this.

## 3. Pre-flight (read-only, same day)

1. Complete §5 of the migration plan: logical backup, verified restore, and a rehearsal on the restored copy.
2. **Capture v6 for rollback.** Run `supabase functions download branch-sync-ingest --project-ref cqihgaxxpyrhuxbdldhw` into a folder outside the repository, and record its SHA-256. The committed `index.ts` is *probably* v6, but only the downloaded copy is authoritative.
3. Record `supabase functions list` (expected: 5 functions, `branch-sync-ingest` v6).
4. Read-only checks:
   - `select count(*) from public.branch_installations where status = 'active';`
   - `select max(last_heartbeat_at) from public.branch_installations;`
   - Confirm **no branch is running Universal 2.0.1.** Only 2.0.1 can send protocol v2. Until 2.0.1 is rolled out, `sync_protocol_version` cannot exceed 1.

## 4. Phase A: Expand (database). v6 keeps serving throughout

Apply migrations #1 → #13 in the migration plan's §3 order. Use one file per transaction, record each row in `supabase_migrations.schema_migrations`, and never use `--include-all` or `migration repair`.

For each file:

1. **Open the session with `SET lock_timeout = '5s';`.** Migrations #5, #7 and #11 `ALTER TABLE` tables that ingestion touches. With the timeout, a busy table makes the migration fail fast and roll back; without it, live ingest calls would queue behind the lock. On a timeout, retry the same file. Branch publishers retry from their outbox, so a few seconds of waiting is harmless.
2. Execute the file, then insert its `schema_migrations` row, in the same transaction.
3. After commit, run `NOTIFY pgrst, 'reload schema';`. Supabase reloads the schema cache on DDL anyway; this makes it deterministic. Even with a stale cache, PostgREST's named-argument call still resolves to the new function.
4. **Contract gate**: a read-only catalog check.
   ```sql
   select p.oid::regprocedure, pg_get_function_arguments(p.oid)
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'ingest_branch_event_batch';
   ```
   - Before #5: exactly one row, `(uuid,jsonb,text)`.
   - From #5 on: exactly one row, with arguments ending `p_protocol_version integer DEFAULT 1`.
   - Any other result: **stop.** Do not continue to the next file.
5. Optional rolled-back smoke test. This writes nothing:
   ```sql
   begin;
   set local role service_role;
   select public.ingest_branch_event_batch(
     p_installation_id => '<active installation id>',
     p_events => '[<synthetic v6-shaped event>]',
     p_client_ip => null);
   rollback;
   ```
   It must return `success: true` with `accepted_count: 1`. It takes a brief row lock on that installation.
6. Run `supabase migration list` and the drift fingerprint (migration plan §3).

**If a step fails:** that file's transaction has rolled back, and earlier files stay applied. v6 still works at every intermediate state (table above). Pause, investigate and resume. No function rollback is needed.

## 5. Phase B: Switch (Edge Functions). Only after #13 is committed

The repository's functions need RPCs that do not exist until Phase A finishes (`get_branch_sync_watermarks` from #5, `record_branch_heartbeat` from #13, and the public RPCs from #1/#2). So functions always deploy **after** the migrations.

Deploy one at a time. `verify_jwt` comes from `supabase/config.toml`. Confirm each with `supabase functions list`.

1. **New, with no current traffic:** `branch-sync-watermarks`, `branch-feedback-sync`, `branch-revoke`, `branch-rotate-key`, `public-feedback-config`.
2. **Replacements, not on the ingest path:** `public-queue-track`, `public-feedback-submit`, `branch-activate`, `admin-invite-user`.
3. **`branch-sync-ingest` last.** Supabase switches new requests to the new version atomically. Requests already in flight on v6 complete against the same database, and the contract is still in place.

## 6. Phase C: Verify the replacement. Contract kept, v6 rollback available

Universal 2.0.0 branches send no `x-sync-protocol-version` header. The new function treats that as v1 and calls the four-argument RPC with `p_protocol_version = 1`. Nothing ratchets.

Exit criteria (all required):

- [ ] Negative probes, which write nothing:
  - no key → 401
  - malformed key → 401
  - wrong method → 405
  - oversized body → 413
- [ ] The first real branch batches return 200. Function logs show no 5xx. New `ingested_events` rows have the expected `branch_id`.
- [ ] A replayed batch is reported as duplicates. Nothing is double-projected.
- [ ] Heartbeat calls update `last_heartbeat_at` through `record_branch_heartbeat`.
- [ ] `select count(*) from public.branch_installations where sync_protocol_version > 1;` returns **0**.
- [ ] One full business day, or an agreed soak window, with no ingestion errors.

The only active installation (BWL) has not sent a heartbeat since 2026-12-03, so real traffic may arrive late. Do not shorten verification by creating a production test installation unless that write is approved separately.

**Rollback during Phase C:**
1. Re-check that `sync_protocol_version > 1` returns 0.
2. Redeploy the captured v6 source as `branch-sync-ingest`.

This works because the database still honours the three-argument contract. Database objects stay as they are: the migrations are forward-only and v6 runs against them (rehearsal). Restoring the verified backup is the last resort, for data damage only.

## 7. Phase D: Protocol v2 rollout (Universal 2.0.1). Only after Phase C passes

Universal 2.0.1 (the merged `review/merge-origin-main-20261217` work) sends v2 after durable watermark reconciliation (branch migration 055). Each installation's first v2 batch ratchets it permanently: `sync_protocol_version = 2`.

- **From then on, rolling back to v6 is unsafe for that installation.** Its v1 calls get 40303. Reverting would need `sync_protocol_version` reset, which is a production write that needs its own approval.
- Roll out branch by branch. Watch `sync_protocol_version` and function logs per installation.

## 8. Phase E: Contract (future, separately reviewed)

The three-argument contract stays in place after this deployment. Remove it only when:
- every installation runs a v2-capable client, and
- v1 is no longer needed for rollback.

Do it in a **new, separately reviewed migration**, not in any of the 13. Two options:
- Drop the DEFAULT on `p_protocol_version`. That needs `DROP` + `CREATE`, because `CREATE OR REPLACE` cannot remove a default.
- Make the Edge Function reject v1 with a clear upgrade code.

The second avoids catalog churn and is preferred.

## 9. What serves branch traffic at each point

| Window | Edge Function | DB signature | Three-argument contract | Safe rollback |
|---|---|---|---|---|
| Today | v6 | `(uuid,jsonb,text)` | native | n/a |
| Phase A, #1 – #4 | v6 | `(uuid,jsonb,text)` | native | not needed |
| Phase A, #5 – #13 | v6 | `(uuid,jsonb,text,int=1)` | via DEFAULT | not needed |
| Phase B / C | new | `(uuid,jsonb,text,int=1)` | via DEFAULT (v6 rollback) | redeploy v6 |
| Phase D | new | same | kept for un-upgraded branches | v6 only for branches still on v1 |
| Phase E | new | contract removed | no | n/a |
