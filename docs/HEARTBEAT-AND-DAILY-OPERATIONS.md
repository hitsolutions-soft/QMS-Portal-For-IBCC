# Branch Heartbeat & Daily Operational Data

Status: **implemented locally, awaiting review.** Nothing has been applied to production, pushed or deployed.

## 1. What was found

| Area | Before |
| --- | --- |
| Branch heartbeat (Universal `HeadOfficeSyncPublisher`) | Empty-batch `POST branch-sync-ingest` every **10 s** (`DEFAULT_PROBE_INTERVAL_MS`) via `setInterval`; overlapping ticks are coalesced into the in-flight promise, so requests never overlap, but the cadence is 10 s, not 5 s. |
| Portal heartbeat handling | Empty batch ran the full 1,600-line `ingest_branch_event_batch`, which takes `FOR UPDATE` on the installation row, so a heartbeat **queued behind any in-flight ticket/feedback batch**. |
| Online/offline | Hard-coded **5-minute** window in 3 RPCs + client-side 5-minute check against the browser clock. |
| Daily summaries | Incremented **per event**. A second completion event for the same ticket (replay with a new `event_id`, or one already superseded by the sequence guard) and skip → complete both double counted. |
| Department monitoring | `get_department_monitoring` counted **every ticket ever** (lifetime) while the UI said "Completed Today". |
| Branch dashboards | Fixed to "today"; counter output used the 7/14/30-day window; Branch Detail CSAT was lifetime; Live Operations defaulted to the **UTC** date. |
| Realtime | Every heartbeat updates `branch_installation_telemetry`. The dashboard did a **full reload per telemetry event**, which at a 5 s heartbeat would mean N full reloads every 5 s. |

## 2. What changed (Portal only)

### Database — `supabase/migrations/20261216000200_branch_heartbeat_and_daily_operations.sql`
- `private.branch_heartbeat_fresh_interval()` = **45 s** (9 missed 5 s heartbeats; 4 for current 10 s branches). Single source of truth.
- `public.record_branch_heartbeat(uuid, text, integer)` — service_role only, SECURITY DEFINER.
  - Lock-free lifecycle read; same SQLSTATEs as ingest (40100 / 40300 / 40301 / 40303 / 22023), so the edge error mapping is unchanged.
  - `FOR NO KEY UPDATE SKIP LOCKED`: if a sync batch holds the row, the heartbeat returns immediately (`heartbeat_mode = coalesced_with_inflight_sync`). The batch still sets `last_heartbeat_at` when it commits.
  - Updates only `last_heartbeat_at` and `last_ip_address`. It does not touch `updated_at`, events, projections or summaries.
  - A v1 → v2 upgrade heartbeat is delegated to `ingest_branch_event_batch`, so the protocol ratchet logic stays in one place.
- **Duplicate-proof summaries:** a BEFORE INSERT/UPDATE trigger on `branch_daily_summaries` recomputes the day's totals from `branch_current_tickets` (one row per ticket), using Asia/Karachi midnight boundaries:
  - issued, skipped and held are counted by `issued_at`
  - called is counted by `called_at`
  - completed is counted by `completed_at`
  - wait and service times use the same formula as the analytics percentiles.

- **Cross-date refresh:** an AFTER INSERT/UPDATE trigger on `branch_current_tickets` (`private.refresh_ticket_summary_dates()`) refreshes every Karachi day a ticket touched **before and after** each lifecycle change (issued, first-called and completed days).
  - A ticket skipped on day 1 and completed on day 2 immediately drops out of day 1's skipped count and is added to day 2's completed count.
  - This also applies when the change arrives later through offline synchronization or replay.
  - Duplicate `event_id`s and stale lower-sequence replays don't change the projection row, so they refresh nothing. Refreshes recompute from the projection, so repeating one never double counts.

  Existing history is rebuilt once by `private.rebuild_branch_daily_summaries()`, which is idempotent and grants no execute rights.
- `get_executive_metrics`, `get_branch_monitoring_cards`, `get_analytics_sync_health_history` use the 45 s window and the Asia/Karachi day. `get_department_monitoring` is now scoped to the selected day. Signatures, tenant isolation and ACLs are unchanged; `get_executive_metrics` additionally returns `summary_date` and `server_time`.

### Edge function — `branch-sync-ingest`
- An empty batch (heartbeat) now calls `record_branch_heartbeat` instead of the batch RPC. Auth, payload validation, envelope-spoofing checks and the ratchet pre-check are unchanged.
- The response adds `heartbeat_recorded` and `heartbeat_interval_seconds: 5`. Both are additive, so existing branches are unaffected.

### Frontend
- `src/lib/operationalDate.ts`: Karachi date helpers and a `useKarachiToday()` hook. The hook rolls over at Karachi midnight, re-checks every minute and when the tab becomes visible.
- `OperationalDatePicker`: previous day, a date input (future dates blocked), next day, and Today.
- **Executive Dashboard:**
  - The All Branches view always shows today's data.
  - The individual branch view is date-selectable. It shows that day's KPIs, counters that served tickets that day, and that day's activity; the trend chart ends on the selected day.
  - A historical banner appears for past dates, and live counter status is hidden for them.
- **Branch Detail:** the overview has a date picker. KPIs, departments and CSAT are for the selected day instead of lifetime.
- **Realtime:**
  - Refreshes never overlap, and update bursts are batched (750 ms).
  - Heartbeat telemetry events reload only the connectivity cards, never the whole dashboard.
  - Connectivity is re-polled every 15 s, so a branch that stops sending flips offline even though no realtime event arrives.
  - Online/offline is taken from the server (`is_connected`), so browser clock skew can't affect it.
- Live Operations: the same batching, and its default date is now the Karachi date instead of the UTC date.
- Reports are unchanged and remain the place for multi-day historical analysis.

## 3. Branch side (HITZQMS Universal) — applied locally, not committed

Changes in `backend/services/headOfficeSyncPublisher.js`:

1. `DEFAULT_PROBE_INTERVAL_MS` changed from `10000` to `5000`.
2. The `setInterval` probe is replaced by `_scheduleNextProbe()`, a self-rescheduling `setTimeout`.
   - Each heartbeat waits for `checkConnectivity()` to settle, then arms the next one for `max(250 ms, 5000 - elapsed)`. That gives a fixed 5 s rate with no overlap and no build-up of ticks.
   - `_probeTimer` keeps its handle while a heartbeat is in flight, so `start()` stays idempotent and running-state checks are unchanged.
   - `stop()` and `shutdown()` cancel the loop, and a heartbeat that resolves after a stop never re-arms it.
3. After a heartbeat settles, the loop no longer repeats the synchronous fail-closed `_isExecutionBlocked()` inspection, which measured about 0.7–0.9 s locally.
   - The check still runs before every heartbeat.
   - The outbox drain re-validates it in `_scheduleNextSync()` and `syncOnce()`.
   - Without this change, each 5 s tick blocked the event loop twice and the measured period drifted to about 6 s.
4. The empty-batch heartbeat in `_executeConnectivityCheck()` uses `timeoutMs: 4000` (`HEARTBEAT_TIMEOUT_MS`). Event batches keep their 15 s timeout, and the diagnostic `probeConnection()` keeps 8 s.

Event outbox sync and the feedback sync worker are separate loops and are unchanged. Offline buffering is untouched. When a branch comes back online, the outbox is still drained immediately.

New test: `tests/headOfficeHeartbeatLoop.test.js`, which uses fake timers and makes no network or database calls. It checks:
- a heartbeat fires every 5 s
- 12 s heartbeats never overlap
- `stop()` during a heartbeat in flight halts the loop
- `start()` is idempotent
- each heartbeat is an authenticated empty batch with a 4 s timeout
- routine heartbeats never trigger event sync.

Branches that haven't been updated keep working at 10 s and still show online within the 45 s window.

## 4. Verification (local only)
- `npm run typecheck`, `npm run build`
- New: `npm run test:heartbeat` (17 checks, including cross-date skip→complete, delayed out-of-order offline replay, full replay leaving every historical day unchanged, and per-branch historical isolation. The original 13: ACL, isolation from events/summaries, lifecycle codes, ratchet, SKIP LOCKED non-blocking, 45 s window, duplicate/out-of-order counting, skip→complete, Karachi midnight + late offline sync, per-day metrics, department day scoping, branch isolation, idempotent rebuild).
- Existing local suites: frontend gate, H-4, H-5, security, analytics & SECDEF tenant isolation (C-1), C-2, activation, C-4 sequencing, waves 2.1/2.2/2.3/2.5A, public services, gateway watermarks.
- Suites that target the hosted project (`phase04/05/06`, `cloud-ingestion`, `final-directives`, `preview-deployment`) were **not run** because they need production access.

- **Universal heartbeat end-to-end:** `npm run test:heartbeat:e2e`, 7/7. It runs the real Universal `HeadOfficeSyncPublisher` against the real `branch-sync-ingest` handler over loopback HTTP, backed by an ephemeral PostgreSQL. Results:
  - measured period 4.84 / 5.01 / 4.92 / 5.14 / 5.12 s, an average of 5.005 s
  - never more than one heartbeat in flight
  - a 3 s slow response completes, and a 6 s stalled one is abandoned at 4 s and recovers on the next tick
  - every request is an authenticated empty batch
  - events, summaries and `last_ingested_at` are untouched
  - the Portal reports the branch connected
  - revocation is detected on the next heartbeat.
- **Universal regression baseline:** the existing Universal suites `m24aSyncDecoupling`, `m24aIndependentAudit`, `m24dStageA2Reliability`, `qmsUniversalSyncReliability` and `m24dStageA1Security` were also run against the pre-change publisher. They show **identical failures with and without this change**, so those failures already existed. `c4WatermarkBootstrapAndRecovery` and `phase1aCloudSyncPersistence` pass.
- **Browser verification:** `npm run dev:local-dashboard` starts Vite against a local Supabase-compatible shim (`scripts/dev/local-dashboard-stack.ts`).
  - The shim provides REST and RPC executed as the signed-in user under RLS, local HS256 auth, a realtime `postgres_changes` signal, and the real ingest handler. Branch heartbeats come from the real Universal publisher.
  - It uses only test accounts, which are defined in that file. No hosted request was made.

  Verified in the browser:
  - **Today's dashboard:** today's totals only (8 tickets, 4 served, 1 skipped). Lahore is ONLINE and Karachi OFFLINE; the indicator shows LIVE.
  - **Real-time connectivity:** after starting Karachi's Universal heartbeat, it showed ONLINE within one poll. After stopping Lahore's heartbeat, it showed OFFLINE 43 s later. A ticket completed at a branch appeared on the dashboard in 3.0 s through realtime.
  - **Branch date selection:** the Executive Dashboard branch view and the Branch Detail page step back day by day with the HISTORICAL indicator. Historical KPIs match the database: Dec 15 4/4/0; Dec 14 0 printed / 1 served; Dec 13 2 printed / 1 served / **0 skipped**, which is the cross-date ticket.
  - **Karachi midnight rollover:** with the page clock at 23:59:50 PKT, the dashboard's own midnight timer moved it from Dec 16 (10 tickets) to Dec 17 (0) with no reload. Restoring the clock returned it to Dec 16.
  - **Branch isolation:** a Karachi-only user sees one branch, and a deep link to Lahore is rejected. Direct REST/RPC calls for Lahore return empty or zero values, and anonymous calls are denied.

## 5. Review points
- **45 s offline window.** Raise it if some deployed branches heartbeat slower than every 10 s.
- **Wait and service averages** are now derived from ticket timestamps, the same way as the percentile reports, instead of from the per-event `wait_duration_seconds` payload.
- **Cross-date wait time.** A ticket skipped one day and recalled the next has a true wait of many hours (16 h 25 m in the seed). It is counted in the completion day's average and shown as `985m 0s`. Decide whether overnight recalls should be excluded or capped in averages; it is currently clamped at 24 h. The minutes-only formatter could also show hours.
- **Heartbeat CPU on the branch.** The Universal fail-closed security inspection (`branchVault.inspectSecurityStateForWorkers`, about 0.8 s synchronous) still runs once per heartbeat. That is the same share of time as before, twice per 10 s. Caching it briefly would reduce branch event-loop blocking, but it is a security-sensitive change and was not made.
- **Dev-only artefacts.** `.claude/launch.json`, `scripts/dev/local-dashboard-stack.ts` and `scripts/lib/localIngestGateway.ts` are local tooling. Their test credentials are valid only against the local shim.
