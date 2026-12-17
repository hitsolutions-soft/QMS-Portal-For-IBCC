# Production Migration Plan — Head Office Portal

Prepared: 2026-12-17, against project `cqihgaxxpyrhuxbdldhw`, the linked production project.
Status: **plan only. Nothing was applied or deployed.** Every production query behind this plan ran read-only (`supabase db query --remote --read-only`, `migration list`, `backups list`, `functions list`).

## 1. Current production state (verified 2026-12-17)

| Item | Finding |
|---|---|
| Migration history | 21 of 34 local migrations are applied. **13 are pending**, listed in §3. |
| Out-of-order pending | `20261202000500` and `20261203000100` are pending, but three later migrations (`20261208000100`, `20261209000100`, `20261213000100`) are already applied. |
| Schema drift | None. The live catalog (273 functions, policies, columns and RLS flags) matches a local replay of the 21 applied migrations exactly. The one extra object is Supabase's dashboard `rls_auto_enable()` event trigger (`ensure_rls`). |
| Data size | Database is 15 MB: 3 branches, 4 installations (1 active, 3 revoked), 20 current tickets, 179 ingested events, 0 feedback rows. |
| Connected branches | One active installation (BWL, app 2.0.0). Its last heartbeat was **2026-12-03**, so no branch is live right now. |
| Platform backups | **None.** `backups list` returns `backups: []` and `pitr_enabled: false`. |
| Edge Functions deployed | 5: `branch-sync-ingest` v6, `public-queue-track` v3, `public-feedback-submit` v3, `branch-activate` v1, `admin-invite-user` v1. The repository defines 11. |

## 2. Dependency verification

- **Out-of-order safety.** I replayed the full chain on two throwaway local databases: once in file order, and once in production's actual order (applied set first, then `1202 → 1203 → 1214…1216`). `pg_dump --schema-only` output is **byte-identical**. Neither `1202` nor `1203` touches an object changed by `1208`, `1209` or `1213`.
- **New constraints against live data** (read-only counts, all 0 violations):
  - `branch_feedback_channel_check`: 0 feedback rows.
  - `ingested_events_aggregate_type_check`: existing types are ticket, counter and sequence_reset, all allowed.
  - `branch_installations_revocation_state_check`: 0 non-revoked rows with revocation fields.
  - `branch_installations_suspension_state_check`: the new columns start NULL.
- **The `ensure_rls` event trigger** auto-enables RLS on new `public` tables. All three new public tables already enable RLS explicitly (`branch_feedback_questionnaires`, `global_feedback_templates`, `global_feedback_template_versions`), so the trigger has no effect.
- **Every migration is wrapped in `BEGIN … COMMIT`.** A failure rolls that migration back entirely.

## 3. Sequence (one migration at a time, in this order)

| # | Migration | Runtime data changes | Notes |
|---|---|---|---|
| 1 | `20261202000500_public_services_tracking_and_feedback` | Seeds the default questionnaire; `branch_feedback.rating` becomes nullable; new CHECK constraints | Out of order. Proven safe in §2. |
| 2 | `20261203000100_public_manual_queue_lookup` | New index on `branch_current_tickets` | Out of order. |
| 3 | `20261214000100_fix_analytics_rpc_tenant_isolation` | Functions only | |
| 4 | `20261214000200_fix_ticket_event_sequencing_and_projections` | Functions only | |
| 5 | `20261214000300_gateway_watermarks_and_protocol_ratchet` | Adds NOT NULL DEFAULT columns; backfills `aggregate_sequence`; **replaces `ingest_branch_event_batch(uuid,jsonb,text)` with `(uuid,jsonb,text,integer DEFAULT 1)` in the same transaction** | v6's three-argument call keeps resolving, as protocol v1. This was rehearsed locally after every step. See §4. |
| 6 | `20261215000100_fix_remaining_secdef_rpc_tenant_isolation` | Functions only | |
| 7 | `20261215000200_harden_branch_installation_lifecycle` | Backfills `revoked_at`; inserts the 3 already-revoked keys into `private.revoked_branch_api_keys`, permanently | Those keys are already revoked, so nothing a branch can still use is affected. |
| 8 | `20261215000300_harden_branch_ingestion_security` | Trigger replacement | |
| 9 | `20261215000400_align_pii_validation_and_redact_feedback_ingestion` | Trigger replacement | |
| 10 | `20261215000500_normalize_counter_status_and_preserve_dept_assign_state` | Functions only | |
| 11 | `20261215000600_feedback_submission_identity_and_complaint_lifecycle` | New `branch_feedback` columns and indexes | |
| 12 | `20261216000100_wave25a_branch_integration_endpoints` | Backfills `branch_feedback.origin_source` (0 rows today) | |
| 13 | `20261216000200_branch_heartbeat_and_daily_operations` | Heartbeat RPC, summary triggers | |

**How to apply individually without `--include-all`:** `supabase db push` refuses out-of-order files unless `--include-all` is passed, which is not allowed here. For each file, in a single transaction:
1. Execute the migration's SQL.
2. Insert its row into `supabase_migrations.schema_migrations` with `(version, name, statements)`.

Recording a row *after* the migration has actually executed is not a bypass. Do not use `migration repair` to mark a migration applied without running it. After each step, run `supabase migration list` and the read-only drift fingerprint to confirm.

## 4. Edge Function compatibility window

**Superseded by `ZERO-DOWNTIME-INGEST-DEPLOYMENT-2026-12-17.md`**, which has the full sequence and its evidence.

The correction:
- Migration #5 does **not** break v6. Its four-argument replacement has `p_protocol_version DEFAULT 1`, so v6's named three-argument call still works.
- A local rehearsal applied all 13 migrations one at a time. v6-shaped batches ingested and deduplicated after every step.
- Migrations #1, #2, #5 and #13 add RPCs the repository's functions need. So the functions deploy **after** the migrations, with `branch-sync-ingest` last. Each function's `verify_jwt` comes from `supabase/config.toml`.
- v6 stays a valid rollback until any installation reaches `sync_protocol_version = 2`. Only Universal 2.0.1 can cause that, so roll out 2.0.1 after the new function is verified.
- Re-check `last_heartbeat_at` right before starting.

## 5. Backup requirements (must be met before step #1)

1. **Take a logical backup.** There is no platform backup and PITR is off.
   - `supabase db dump --linked -f schema.sql`
   - `supabase db dump --linked --data-only -f data.sql`
   - `supabase db dump --linked --role-only -f roles.sql`

   Record a SHA-256 for each file and store them outside the repository. They contain PII.
2. **Verify the backup** by restoring it into a throwaway local PostgreSQL and comparing row counts with production. Expect 3 branches, 4 installations, 20 tickets and 179 events as of today; re-read these at backup time.
3. **Rehearse** the 13 migrations in §3 against that restored copy, using the same per-file procedure. Then run `npm test` against it.
4. **Recommended:** enable PITR or upgrade to a plan with daily backups before any future migration.

## 6. Test-safety fix made in this pass

The local release gate had been reaching production:
- `test-cloud-ingestion.ts` ran `supabase db query --remote --yes` against production. Its first statement was rejected by the MFA check, so **nothing was written**: no `test-node-*` installations, and no new audit or installation rows (newest dates are 2026-12-10 and 2026-12-02).
- `test-phase04-monitoring.ts` ran read-only selects.

What changed:
- New `scripts/lib/remoteTestGuard.ts`. Every script that executes remote SQL now exits with code 2 unless `QMS_REMOTE_TEST_TARGET=<linked ref>` is set. Scripts that write also require `QMS_REMOTE_TEST_ALLOW_WRITES=1`. The guard covers 8 scripts:
  - writing: seed-preview-ticket, test-cloud-ingestion, test-final-directives, test-phase05-analytics, test-phase06-qr-and-feedback, test-phase06-cloud-qr-and-feedback
  - read-only: test-phase04-monitoring, verify-e2e-deployment
- The two read-only scripts now also use `--read-only` transactions.
- `npm test` now runs only the 16 local-PostgreSQL suites. The remote suites were removed from it.

## 7. Current local release gates (2026-12-17)

- `npm test`: **16/16 suites pass.**
- `test:heartbeat:e2e` (real Universal publisher against the real ingest handler): 7/7.
- `npm run build` and `npm run build:public`: pass.
