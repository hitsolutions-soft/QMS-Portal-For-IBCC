# QMS Universal & Head Office Portal — Cross-Repository Contract and Remediation Baseline

**Document Status:** Authoritative Pre-Implementation Baseline (Phase 0B Consolidated)  
**Target Repositories:**
1. **QMS Head Office Portal** (`<QMS_HEAD_OFFICE_PORTAL_REPO>`) — **Remediated & Verified First**
2. **QMS Universal (Branch Software)** — **Remediated Second (Only After Portal Gate Passes)**

**Connected Cloud Environment:** Supabase Project `cqihgaxxpyrhuxbdldhw` (`https://cqihgaxxpyrhuxbdldhw.supabase.co`) + Vercel SPA Frontend  
**Governance Mode:** Read-Only Baseline Specification (No code, SQL, Edge Function, credential, or environment mutations authorized by this document alone.)

---

## 1. Executive Mandate & Preserved Architectural Invariants

This document consolidates the **Final Amended Integration Remediation Plan**, the **Phase 0B Head Office Portal Cross-Repository Integration Contract Verification**, and all **previously approved QMS Universal and Head Office Portal architecture requirements** into a single binding specification. No previously approved security, privacy, autonomy, or reliability requirement may be silently removed or weakened during implementation.

### 1.1 Non-Negotiable Architectural Constraints
1. **Zero VPS / Zero Custom Docker Backend:** The central Head Office backend runs exclusively on managed Supabase (PostgreSQL 15+, Auth, RLS, Realtime, Deno Edge Functions) and Vercel static SPA hosting.
2. **Single Logical Multi-Tenant Central Database:** Exactly one central Supabase PostgreSQL database (`cqihgaxxpyrhuxbdldhw`) serves all branches with strict logical tenant isolation (`branch_id` scoping + forced Row Level Security).
3. **100% Autonomous Branch Operations:** Every QMS Universal branch installation operates authoritatively on its local PostgreSQL database. Ticket issuance, calling, serving, transfers, resets, feedback collection, and thermal printing MUST function offline with zero cloud dependency.
4. **Optional Decoupled Cloud Sync:** Cloud synchronization is strictly an optional, asynchronous, outbox-driven push from the branch Node.js backend to the Portal Edge Function gateway.
5. **Windows DPAPI Credential Isolation:** Branch installation API keys (`x-branch-key`) are encrypted at rest exclusively via Windows DPAPI (`CryptProtectData`) inside the branch Node.js backend service. The Electron renderer, browser storage, and logs MUST NEVER access or persist plaintext branch keys or activation codes.
6. **Strict Zero Citizen PII & Zero Branch Secrets in Cloud:** Direct citizen identifiers (`patient_name`, `patient_phone`, `cnic`, `national_id`, `email`, etc.) and local branch credentials (`password`, `encrypted_password`, `device_token`, `view_token`, `session_token`, etc.) MUST NEVER leave the branch perimeter and MUST be rejected at both the Edge Function and SQL ingestion layers.
7. **Opaque Public QR Tracking:** Citizens scan a 144-bit CSPRNG `base64url` token; the cloud stores only its 64-char lowercase hex SHA-256 hash (`qr_token_hash`). Public endpoints return zero PII and zero internal database UUIDs, enforce per-branch `qr_tracking_enabled` kill-switches, and display honest offline/stale banners when a branch heartbeat is older than 5 minutes.
8. **Strict Execution Order:**
   - **Stage A:** Portal remediation (`cqihgaxxpyrhuxbdldhw` schema, RPCs, Edge Functions, Portal frontend).
   - **Stage B:** Mandatory Portal Verification Gate (must pass 100% before modifying QMS Universal).
   - **Stage C:** QMS Universal branch remediation.
   - **Stage D:** Two-branch independent end-to-end acceptance testing against `cqihgaxxpyrhuxbdldhw`.

---

## 2. Phase 0B Confirmed Discrepancy & Defect Register

All discrepancies below were directly verified in Phase 0B from local Portal source files and live `--read-only` PostgreSQL catalog queries on `cqihgaxxpyrhuxbdldhw`.

| ID | Component | Confirmed Defect / Incompatibility | Evidence / Location | Impact |
|---|---|---|---|---|
| **D-01** | `branch-sync-ingest` | `'name'` is listed in `PROHIBITED_PII_KEYS` and scanned recursively across `payload` and `metadata`. | `supabase/functions/branch-sync-ingest/index.ts#L13,L58,L211` | **Blocks** `department.created`, `department.updated` (`payload.name`), and any Feedback v2 questionnaire/answer object containing `name` with **HTTP 422**. |
| **D-02** | `branch_current_tickets` / `ingest_branch_event_batch` | `ticket.cancelled` executes `SET status = 'cancelled'`, but live `branch_current_tickets_status_check` omits `'cancelled'`. | `20261120000100#L96` vs `20261121000800#L373-L381` | **Crashes** with PostgreSQL `23514` CHECK violation -> rolls back entire batch -> **HTTP 500**. |
| **D-03** | `branch-sync-ingest` (HTTP 422) | Pre-scan short-circuits on the **first** offending event and **first** offending key; returns only `{ "error": "..." }` with **no** `accepted_ids: []` and **no** `rejected_ids`. | `supabase/functions/branch-sync-ingest/index.ts#L60,L210-L215` | Violates approved HTTP 422 contract; branch cannot selectively quarantine offending events without risking whole-batch quarantine or infinite retry loops. |
| **D-04** | `branch-sync-ingest` (Body Validation) | Non-array and non-`{events:[]}` JSON bodies (`{}`, `null`, `123`) coerce to `events = []` and succeed as HTTP 200 heartbeat. No UUID/ISO-8601/type validation; `installation_id` ignored. | `supabase/functions/branch-sync-ingest/index.ts#L143-L200` | Malformed payloads either silently succeed (200) or bubble raw PostgreSQL cast errors as HTTP 500. |
| **D-05** | `ingest_branch_event_batch` (SQL PII Defense) | Defense-in-depth SQL PII check present in Phase 02 (`20261120000100#L700-L708`) was **dropped** in Phase 04/06 (`20261121000800`). | Live `pg_get_functiondef('public.ingest_branch_event_batch(uuid,jsonb,text)')` | Zero SQL-layer PII protection if RPC is called directly by any `service_role` path. |
| **D-06** | `ingest_branch_event_batch` (Counter Clobbering & Status Check) | No `event_type` branching for `counter.*`. Partial payloads (`counter.department_assigned`, `counter.heartbeat`) overwrite `counter_number -> 0`, `counter_name -> 'Counter 0'`, `status -> 'online'`, `current_ticket_id -> NULL`, `current_ticket_number -> NULL`. Branch statuses (`active`, `busy`, `disabled`) violate live `branch_current_counters_status_check` (`online\|serving\|paused\|offline\|closed`). | `20261120000100#L80`; `20261121000800#L150-L195` | Silent live-dashboard state corruption on every partial counter event and HTTP 500 on unmapped branch counter statuses. |
| **D-07** | `ingest_branch_event_batch` (Department Events) | `branch_departments` has no `aggregate_sequence` column or guard. `department.deleted` runs an UPSERT defaulting `active = true` and `name = 'Department <id>'`. | `20261121000100#L30-L39`; `20261121000800#L124-L147` | Out-of-order department updates overwrite newer metadata; `department.deleted` reactivates/corrupts the department. |
| **D-08** | `ingest_branch_event_batch` (Ticket Regressions & Gaps) | (a) `ticket.updated` has no projection handler.<br>(b) `ticket.serving` and `ticket.held` lost `branch_daily_summaries` increments in Phase 06.<br>(c) `ticket.transferred` dropped `payload.department_id` fallback.<br>(d) `ticket.completed` casts durations with `::int` (floats -> 500).<br>(e) All non-`created` ticket events use `UPDATE`-only (dropped if arriving before `ticket.created`).<br>(f) `branch_department_daily_summaries` is never updated.<br>(g) Non-empty batches fail to update `branch_installations.last_heartbeat_at`. | `20261121000800#L198-L392,L439-L443` | Lost transitions on out-of-order delivery, stale online status during active ingestion, zero `total_tickets_served`/`total_tickets_held`/department daily metrics. |
| **D-09** | Sequencing Guards | Projection guards use `<=` (not strict `<`), allowing equal sequences to overwrite newer state; `branch_daily_summaries` increments even on stale sequences; `sequence.reset` / `sequence.global_reset` reject `aggregate_type = 'sequence'` (require `'sequence_reset'` + UUID `aggregate_id`). | `20261121000800#L195,L238,L261,...`; live `ingested_events_aggregate_type_check` | Equal-sequence collisions (e.g., branch epoch-second counter sequences) or out-of-order arrivals corrupt projections and inflate daily counters. |
| **D-10** | Activation & Rate Limiting | `branch-activate` Edge Function, atomic activation-code redemption RPC, server-side API-key generation with collision retry, and durable DB-backed rate limiting (10/300s/900s) **do not exist**. | `supabase/functions/`, remote `supabase functions list`, live `pg_class`/`pg_proc` | Self-service branch activation cannot function at all. |
| **D-11** | Revocation & Installation Lifecycle | (a) `branch-revoke` Edge Function and key-hash self-revocation RPC **do not exist**.<br>(b) `admin_suspend_branch_installation` **does not exist**.<br>(c) `admin_activate_branch_installation` clears `revoked_at` and **reactivates `revoked` installations**.<br>(d) Portal UI calls non-existent `admin_reactivate_branch_installation`. | `20261120000100#L500-L560`; `src/lib/data.ts#L1009`; `src/pages/BranchDetailPage.tsx#L1239` | Branch disconnect leaves live active keys orphaned in cloud; revoked keys can be reactivated via RPC; UI Reactivate button fails with function-not-found. |
| **D-12** | Feedback v2 & Feedback/QR Security | (a) Zero Feedback v2 schema/projections (`feedback.submission_created`, `feedback.questionnaire_published`, `feedback.complaint_status_updated` are journal-only).<br>(b) `branch_feedback` has `relforcerowsecurity = false` and no RESTRICTIVE AAL policy.<br>(c) Live `get_analytics_feedback_summary`, `get_analytics_feedback_list`, and both `admin_revoke_qr_tracking_token` overloads have **`PUBLIC` (`=X/postgres`) EXECUTE ACL** and **zero AAL/RBAC/branch checks**.<br>(d) `public_submit_ticket_feedback` unlinked fallback writes to oldest branch.<br>(e) `FeedbackManagement.tsx` checks `client_platform === 'mobile_web'` instead of `'mobile_qr'`. | Live `pg_proc.proacl`, `pg_class`, `pg_policies`; `20261121000300`; `FeedbackManagement.tsx#L410` | **Critical privilege escalation** on live DB (anon/cross-tenant access to feedback analytics and QR revocation); Feedback v2 completely unsupported. |
| **D-13** | AAL2 & Gateway Allowlisting | (a) Live `private.system_settings.allow_dev_aal1 = 'true'` permits AAL1 on `cqihgaxxpyrhuxbdldhw`.<br>(b) `vercel.json` CSP uses wildcard `https://*.supabase.co wss://*.supabase.co`. | Live `private.system_settings`; `vercel.json#L14` | Violates production AAL2 mandate and exact-host allowlisting posture. |
| **D-14** | Migration History Drift | `20261121000800` and `20261122000100` are live on remote DB but missing from `supabase_migrations.schema_migrations` (`remote: ""`). | `npx supabase migration list --remote` | Naive `supabase db push` would attempt to re-execute already-applied migrations. |

---

## 3. Authoritative Cross-Repository Contracts

### 3.1 Trusted Gateway & Project-Reference Allowlisting Contract
- **Approved Supabase Project Reference (Current Environment):** `cqihgaxxpyrhuxbdldhw`
- **Approved Exact Gateway Hostname:** `cqihgaxxpyrhuxbdldhw.supabase.co`
- **Authorized Branch Endpoints:**
  - `POST https://<approved-host>/functions/v1/branch-activate`
  - `POST https://<approved-host>/functions/v1/branch-sync-ingest`
  - `POST https://<approved-host>/functions/v1/branch-revoke`
- **Branch-Side Mandatory Validation (Pre-Transmission):**
  1. Parse configured gateway URL strictly as `https:` (HTTPS only; no plaintext HTTP, no credentials in URL, no IP literals unless explicitly approved custom host).
  2. Enforce **exact project-reference allowlisting**: host MUST exactly equal `<approved-project-ref>.supabase.co` OR match an explicitly configured custom gateway hostname in the branch allowlist.
  3. **NEVER** accept wildcard `*.supabase.co` matching.
  4. Execute host validation **before** transmitting any activation code or `x-branch-key` header. Abort immediately on mismatch with a non-retryable configuration error.
- **Portal-Side Alignment:**
  - Tighten `vercel.json` `Content-Security-Policy` `connect-src` from `https://*.supabase.co wss://*.supabase.co` to the exact approved project host (`https://cqihgaxxpyrhuxbdldhw.supabase.co wss://cqihgaxxpyrhuxbdldhw.supabase.co`).
  - `branch-activate` response MUST return canonical `project_ref` and gateway base URL for branch verification.

---

### 3.2 Branch-to-Portal Authentication & Identity Contract
- **Transport Auth Header (Ingestion & Revocation):** `x-branch-key: <raw 256-bit installation API key>` (minimum length 32 characters; issued as `qms_inst_<64-hex>` or equivalent >=256 bits entropy).
- **Gateway JWT Verification:** `verify_jwt = false` on `branch-activate`, `branch-sync-ingest`, and `branch-revoke` (machine-to-machine endpoints do not use user Supabase JWTs).
- **Header Isolation Rules:**
  - `branch-sync-ingest` and `branch-revoke` MUST authenticate **exclusively** via `SHA-256(x-branch-key)` matched against `public.branch_installations.api_key_hash`.
  - **Deprecate `Authorization: Bearer` fallback** on `branch-sync-ingest` (or strictly reject if `x-branch-key` is missing) so a Supabase anon JWT sent in `Authorization` can never be confused with a branch key.
  - `X-Installation-Id` is **NOT** required and MUST NEVER be trusted for authentication or installation selection.
  - HMAC signatures are **NOT** required.
- **Tenant & Installation Isolation:**
  - Authoritative `branch_id` and `installation_id` are resolved strictly from `public.branch_installations` by `api_key_hash`.
  - On `branch-sync-ingest`: every event's `branch_id` MUST equal the authenticated `installation.branch_id` (mismatch -> HTTP 403, entire batch rejected). If an event includes a non-null `installation_id`, it MUST equal the authenticated `installation.id` (mismatch -> HTTP 403, entire batch rejected); if omitted or `null`, the Portal stamps the authenticated `installation.id`.
  - On `branch-revoke`: any caller-supplied `branch_id` or `installation_id` in headers or body MUST be completely ignored for authorization and lookup.

---

### 3.3 Canonical Event Envelope Contract (`POST /functions/v1/branch-sync-ingest`)

- **Request Body:** A **bare JSON array** of 0..100 domain event objects (`[...]`). For backward compatibility with existing Portal tests/tooling, `{ "events": [...] }` MAY continue to be accepted, **provided** any other JSON value (e.g., `{}`, `null`, primitives, `{ "events": "not-array" }`) is strictly rejected with **HTTP 400** (never silently treated as a 200 heartbeat).
- **Size Limits:** Max **100 events** per batch; max **2 MB** (`2,097,152` bytes) enforced on actual request body bytes (not solely `Content-Length`).
- **Heartbeat:** Empty array `[]` (or `{ "events": [] }`) updates `branch_installations.last_heartbeat_at` and `last_ip_address` and returns HTTP 200. Non-empty batches MUST update **both** `last_heartbeat_at` and `last_ingested_at` (fixing D-08g).

#### Canonical Event Fields (All 12 Properties)

| Field | Type | Required / Optional | Null / Omission Rule | Validation Rule |
|---|---|---|---|---|
| `event_id` | UUID string | **Required** | Cannot be omitted or `null` | Valid RFC 4122 UUID; deduplication primary key |
| `branch_id` | UUID string | **Required** | Cannot be omitted or `null` | Valid UUID; MUST equal authenticated `installation.branch_id` |
| `installation_id` | UUID string | Optional | May be omitted or `null` | If non-null, MUST be valid UUID matching authenticated `installation.id` |
| `aggregate_type` | string | **Required** | Cannot be omitted or `null` | Exact allowlist (lowercased/trimmed): `'ticket'`, `'counter'`, `'department'`, `'dispenser'`, `'sequence_reset'`, `'branch_sync'`, `'feedback'` |
| `aggregate_id` | UUID string | **Required** | Cannot be omitted or `null` | Valid UUID identifying the entity instance |
| `aggregate_sequence` | integer (`int64`) | **Required** (post-remediation) | Cannot be `null` or negative | Strictly positive integer (`>= 1`) from concurrency-safe per-aggregate sequencer (Section 4); legacy `0` permitted only if explicitly documented for migration grace |
| `event_type` | string | **Required** | Cannot be omitted or `null` | Must match canonical allowlist in Section 3.4 (lowercased/trimmed, 3..80 chars) |
| `schema_version` | string | Optional | Omit or `null` -> `'1.0.0'` | Non-empty semver string (1..20 chars); Feedback v2 events use `'2.0.0'` |
| `occurred_at` | ISO-8601 `timestamptz` | **Required** | Cannot be omitted or `null` | Valid ISO-8601 timestamp with timezone (`Z` or offset) |
| `actor` | JSON object | Optional | Omit or `null` -> `{}` | Must be JSON object (`jsonb_typeof = 'object'`); arrays/primitives rejected with 400 |
| `payload` | JSON object | Optional | Omit or `null` -> `{}` | Must be JSON object; zero prohibited PII/secrets |
| `metadata` | JSON object | Optional | Omit or `null` -> `{}` | Must be JSON object; zero prohibited PII/secrets |

- **Unknown `aggregate_type`, unknown `event_type`, or malformed envelope fields (bad UUID, bad timestamp, non-object `payload`/`actor`/`metadata`, negative `aggregate_sequence`):** MUST be rejected cleanly by the Edge Function with **HTTP 400** (or **HTTP 422** with structured `rejected_ids` where classified as permanent per-event validation failure), **NEVER** leaking a raw PostgreSQL `500` crash!

---

### 3.4 Canonical 22-Event Domain Catalog & Payload Contract

#### A. Sequence Reset Events (`aggregate_type = 'sequence_reset'`)
> **Rule:** Branch MUST emit `aggregate_type = 'sequence_reset'` (NOT `'sequence'`). `aggregate_id` MUST be a valid UUID (recommended: the `qms_sequence_reset_requests.id` or `branch_id` for global resets paired with a monotonic `aggregate_sequence`).

| `event_type` | Required Payload Fields | Optional Payload Fields | Target Storage |
|---|---|---|---|
| `sequence.reset` | `reset_at` (ISO-8601), `request_id` (UUID/text) | `department_id` (UUID\|null), `departments` (array of `{department_id, previous_sequence, next_number, live_tickets_at_reset}`), `reset_reason` (text), `previous_sequence` (text\|int), `new_sequence` (text\|int) | Append-only `ingested_events` (queried by `get_analytics_sequence_reset_activity`) |
| `sequence.global_reset` | `reset_at` (ISO-8601), `request_id` (UUID/text) | `tickets_cleared` (int), `departments_reset` (int), `counters_reset` (int), `reset_reason` (text), `previous_sequence` (text\|int), `new_sequence` (text\|int) | Append-only `ingested_events` (does NOT hard-delete historical tickets) |

#### B. Ticket Lifecycle Events (`aggregate_type = 'ticket'`, `aggregate_id = ticket_id`)
> **Schema Fix Required:** `branch_current_tickets_status_check` MUST be extended to include `'cancelled'`:  
> `CHECK (status IN ('waiting','called','serving','completed','skipped','held','transferred','pending','cleared','cancelled'))`.  
> **Priority Normalization:** Store `priority` as normalized text (`'normal'`, `'priority'`, `'vip'`, `'urgent'`, etc.; if branch sends boolean, map `true -> 'priority'`, `false -> 'normal'`).  
> **Duration Rounding:** Cast `wait_duration_seconds` / `service_duration_seconds` via `round((...)::numeric)::int` so decimal seconds never throw `22P02`.

| `event_type` | Required Payload Fields | Optional Payload Fields | Projection State (`branch_current_tickets`) | Daily Summary Effect |
|---|---|---|---|---|
| `ticket.created` | `ticket_number` (<=30), `department_id` (UUID) | `priority` (text), `priority_score` (int), `qr_token_hash` (64-hex\|null), `issued_at` (ISO-8601), `dispenser_id` (UUID\|null) | UPSERT -> `status='waiting'`, sets `issued_at`, `qr_token_hash` | `total_tickets_issued += 1` (branch + dept daily summary, guarded against stale/duplicate) |
| `ticket.called` | `counter_id` (UUID\|null) | `ticket_number`, `department_id`, `counter_number` (int), `call_count` (int), `called_at` (ISO-8601) | UPSERT -> `status='called'`, `counter_id`, `call_count`, `called_at` | `total_tickets_called += 1` (branch + dept; only once on first call transition) |
| `ticket.recalled` | `counter_id` (UUID\|null) | `ticket_number`, `department_id`, `counter_number`, `call_count`, `recalled_at` | UPSERT -> `status='called'`, increments/sets `call_count`, updates `called_at` | None |
| `ticket.serving` | `counter_id` (UUID\|null) | `ticket_number`, `department_id`, `served_at` | UPSERT -> `status='serving'`, `served_at` | Restore `total_tickets_served += 1` (branch + dept; once per ticket) |
| `ticket.completed` | None strictly required | `counter_id`, `department_id`, `ticket_number`, `completed_at`, `wait_duration_seconds` (numeric\|int), `service_duration_seconds` (numeric\|int), `is_auto_completed` (bool) | UPSERT -> `status='completed'`, `completed_at` | `total_tickets_completed += 1` + wait/service sums & averages (branch + dept; once per ticket) |
| `ticket.skipped` | None strictly required | `counter_id`, `department_id`, `ticket_number`, `skipped_at` | UPSERT -> `status='skipped'` | `total_tickets_skipped += 1` (branch + dept; once per ticket) |
| `ticket.held` | None strictly required | `counter_id`, `department_id`, `ticket_number`, `hold_at` | UPSERT -> `status='held'`, `counter_id = NULL` | Restore `total_tickets_held += 1` (branch + dept) |
| `ticket.resumed` | None strictly required | `department_id`, `ticket_number`, `resumed_at` | UPSERT -> `status='waiting'` | None |
| `ticket.transferred` | `to_department_id` (UUID) (fallback `department_id` restored) | `from_department_id`, `from_counter_id`, `ticket_number`, `transferred_at` | UPSERT -> `status='waiting'`, `department_id = to_department_id`, `counter_id = NULL` | `total_tickets_transferred += 1` (`branch_department_daily_summaries`) |
| `ticket.cancelled` | None strictly required | `counter_id`, `department_id`, `ticket_number`, `cancelled_at`, `reason` | UPSERT -> `status='cancelled'`, `counter_id = NULL` | Tracked via `branch_current_tickets` (and optional daily column) |
| `ticket.cleared_pending` | None strictly required | `department_id`, `ticket_number`, `cleared_at`, `queue_close_reason` | UPSERT -> `status='cleared'`, `counter_id = NULL` | None |
| `ticket.updated` | None strictly required | `ticket_number`, `department_id`, `priority`, `status` (if mapped), `qr_token_hash` | Conditional metadata/field UPSERT guarded by `< aggregate_sequence` (never clobbers omitted fields) | None |

#### C. Counter Events (`aggregate_type = 'counter'`, `aggregate_id = counter_id`)
> **Status Normalization Rule (Branch -> Portal):** Branch statuses MUST be normalized (at branch mapper AND defensively in Portal SQL) onto `('online', 'serving', 'paused', 'offline', 'closed')`:
> - `'active'` / `'idle'` / `'available'` / `'online'` -> `'online'`
> - `'busy'` / `'serving'` -> `'serving'`
> - `'paused'` / `'break'` / `'away'` -> `'paused'`
> - `'offline'` / `'disconnected'` -> `'offline'`
> - `'disabled'` / `'closed'` -> `'closed'`
>
> **No-Clobber Partial Update Rule:** Each counter event type updates ONLY the fields explicitly present in `payload` (using `CASE WHEN v_payload ? 'key' ...`).

| `event_type` | Required Payload Fields | Optional Payload Fields | Projection Rule (`branch_current_counters`) |
|---|---|---|---|
| `counter.department_assigned` | `department_id` or `new_department_id` (UUID\|null) | `previous_department_id`, `counter_number`, `counter_name`, `assigned_at` | Updates `department_id` (and `counter_number`/`counter_name` only if present). **Preserves** `status`, `operator_username`, `current_ticket_id`, `current_ticket_number`. |
| `counter.heartbeat` | None strictly required | `status` (normalized), `counter_number`, `counter_name`, `department_id`, `operator_username`, `current_ticket_id`, `current_ticket_number` | Updates `last_seen_at = occurred_at` and only explicitly supplied fields; preserves omitted fields. |
| `counter.status_changed` | `status` or `new_status` (normalized) | `previous_status`, `counter_number`, `counter_name`, `department_id`, `operator_username`, `current_ticket_id`, `current_ticket_number`, `reason` | Updates `status`, `last_seen_at`, and explicitly supplied fields; clears `current_ticket_*` only if key is explicitly present as `null` or when transitioning to `offline`/`closed`. |

#### D. Department Events (`aggregate_type = 'department'`, `aggregate_id = department_id`)
> **Schema & PII Fixes Required:**
> 1. Add `aggregate_sequence BIGINT NOT NULL DEFAULT 0` to `public.branch_departments` and guard updates with strict `<`.
> 2. Remove false-positive `'name'` blocking on structural entity fields (or standardize on `department_name` with backward-compatible acceptance of `name` for `aggregate_type = 'department'`; see Section 7.4).

| `event_type` | Required Payload Fields | Optional Payload Fields | Projection Rule (`branch_departments`) |
|---|---|---|---|
| `department.created` | `department_name` (or `name`, <=120), `code` (<=30), `prefix` (<=20) | `active` (bool, default `true`) | UPSERT with strict `< aggregate_sequence` guard. |
| `department.updated` | At least one mutable field | `department_name` (or `name`), `code`, `prefix`, `active` | Partial UPSERT preserving omitted fields; strict `< aggregate_sequence` guard. |
| `department.deleted` | None (branch mapper MUST be updated in Phase 4 to emit this on department soft-delete/removal) | `deleted_at` (ISO-8601), `reason` | Soft-deactivate (`SET active = false, aggregate_sequence = incoming, updated_at = now()`) guarded by `< aggregate_sequence`; preserves existing `name`/`code`/`prefix` for historical reporting joins (never hard-deletes). |

#### E. Feedback Events (`aggregate_type = 'feedback'`)
Detailed fully in **Section 6 (Feedback v2 Integration Requirements)**. Covers:
- `feedback.submission_created` (`schema_version = '2.0.0'`)
- `feedback.questionnaire_published` (`schema_version = '2.0.0'`)
- `feedback.complaint_status_updated` (`schema_version = '2.0.0'`)
- `feedback.submitted` (legacy v1, `schema_version = '1.0.0'`, retained for backward compatibility)

---

### 3.5 HTTP Error, Partial-Acknowledgment, Retry & Offline Recovery Contract

#### A. Exact HTTP Response Matrix (`branch-sync-ingest`)

| HTTP Status | Meaning | Response Body Schema | Branch Action |
|---|---|---|---|
| **200 OK** | Batch ingested (all events new or duplicate) or heartbeat accepted | `{ "success": true, "installation_id": "uuid", "branch_id": "uuid", "accepted_count": int, "duplicate_count": int, "accepted_ids": ["uuid", ...], "rejected_ids": [], "server_time": "ISO-8601" }` | Mark all `accepted_ids` as `synced` in local outbox. |
| **400 Bad Request** | Malformed JSON, non-array/non-`{events:[]}` body, >100 events, or structural envelope error | `{ "error": "<message>", "accepted_ids": [], "rejected_ids": [ { "event_id": "uuid\|null", "reason": "<string>", "code": "MALFORMED_ENVELOPE\|UNKNOWN_AGGREGATE_TYPE\|UNKNOWN_EVENT_TYPE", "permanent": true, "retryable": false } ] }` | Quarantine specifically identified permanent `rejected_ids`; if batch-level malformed JSON, log bug & alert (do not infinite-loop). |
| **401 Unauthorized** | Missing/short/unrecognized `x-branch-key` | `{ "error": "Invalid branch installation credentials." }` | Pause sync; mark connection `auth_failed`; alert branch admin. Do not wipe local operational data. |
| **403 Forbidden** | Installation `suspended`/`revoked`, or cross-branch / cross-installation spoofing | `{ "error": "<message>", "code": "INSTALLATION_SUSPENDED\|INSTALLATION_REVOKED\|TENANT_MISMATCH" }` | If `revoked`/`suspended`: halt sync immediately and surface status in branch UI. If `TENANT_MISMATCH`: quarantine offending event(s) and alert. |
| **405 / 413** | Wrong HTTP verb / payload > 2 MB | `{ "error": "<message>" }` | For 413: split batch size in half (e.g., 100 -> 50 -> 25 -> 1) and retry. |
| **422 Unprocessable Entity** | **Mandatory PII/Secret Full-Batch Pre-Scan Rejection** | See exact mandatory schema below | Quarantine **only** the returned `rejected_ids`; keep valid events `pending` and re-dispatch on next cycle. |
| **429 Too Many Requests** | Rate-limited (gateway or future ingestion throttle) | `{ "error": "<message>", "retry_after_seconds": int }` | Honor `Retry-After` header / `retry_after_seconds` with jittered exponential backoff; keep events `pending`. |
| **5xx Server Error** | Transient DB/runtime failure | `{ "error": "<sanitized message>" }` | Keep entire batch `pending`; increment `retry_count`; apply jittered exponential backoff (base 2s, cap 300s). |

#### B. Mandatory HTTP 422 Full-Batch Pre-Scan Contract
When **any** event in a batch contains a prohibited PII or secret field (in `payload`, `metadata`, or `actor`):
1. The Edge Function MUST scan **every event in the entire batch** (no short-circuiting on the first bad event).
2. The Edge Function MUST **NOT invoke** `ingest_branch_event_batch` (zero events from that batch are committed or partially ingested).
3. The Edge Function MUST return **HTTP 422** with the exact body shape:
   ```json
   {
     "error": "Batch rejected during PII/secret pre-scan. Offending events must be quarantined.",
     "accepted_ids": [],
     "rejected_ids": [
       {
         "event_id": "b3e944b0-394f-4d92-bb82-6f91f7c35520",
         "reason": "Prohibited PII or secret field detected: 'patient_phone'",
         "code": "PROHIBITED_PII_OR_SECRET",
         "permanent": true,
         "retryable": false
       }
     ],
     "server_time": "2026-11-30T17:00:00.000Z"
   }
   ```
4. **Branch-Side HTTP 422 Handling:**
   - Parse `rejected_ids` (supporting objects `{ event_id, reason, permanent, retryable }`).
   - Mark ONLY events in `rejected_ids` with `permanent === true` as `status = 'quarantined'` with `last_error = reason`.
   - Leave all other events in that batch as `status = 'pending'` so the next polling cycle cleanly dispatches them without data loss.
   - If a 422 ever returns an empty/unparseable `rejected_ids` (defensive fallback), halve batch size down to single-event isolation (`batch_size = 1`) before quarantining the single failing event so valid events are never dropped.

#### C. Transactional Mixed-Batch Guarantee
- `ingest_branch_event_batch` executes atomically in a single PostgreSQL transaction: either all validated events in the batch commit to `ingested_events` + projections and return HTTP 200, or the entire batch rolls back cleanly with zero partial commits.
- Because the Edge Function pre-validates envelope schemas, allowlists, tenant match, and PII across the **entire** batch before calling the RPC, valid batches should not fail mid-RPC.

---

## 4. Concurrency-Safe Per-Aggregate Sequencing Specification

### 4.1 Why `BIGSERIAL` / Wall-Clock Epoch Seconds Are Rejected
1. **`BIGSERIAL` / `nextval()` Allocation Order != Commit Order:** In PostgreSQL, sequence values are allocated outside MVCC transaction isolation. Transaction T1 can allocate `id = 100` while Transaction T2 allocates `id = 101` and commits first. Any polling cursor using `id > last_id` risks permanently skipping T1, and concurrent writers without row-level serialization can produce inverted commit-to-sequence order.
2. **Epoch-Second Timestamps Collide & Regress:** Two counter events within the same second (e.g., `counter.department_assigned` + `counter.status_changed`, or rapid `call`/`serve`) produce identical epoch-second sequences, causing either state corruption (under `<=`) or silent drops (under `<`). Backward Windows NTP clock adjustments cause epoch-second sequences to move backward, stalling projections until wall-clock catches up.
3. **Hardcoded Sequence `1` on Resets:** Fails if per-aggregate uniqueness is ever enforced on repeated resets targeting the same `aggregate_id`.

### 4.2 Authoritative Concurrency-Safe Per-Aggregate Sequencer (Branch Side)
Inside the branch's local PostgreSQL database, every domain event written to `sync_outbox` MUST obtain its `aggregate_sequence` **inside the same database transaction as the domain mutation** via a row-locked per-aggregate counter table:

```sql
CREATE TABLE IF NOT EXISTS public.sync_aggregate_sequences (
  aggregate_type TEXT NOT NULL,
  aggregate_id UUID NOT NULL,
  last_sequence BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (aggregate_type, aggregate_id)
);
```

Atomic allocation helper invoked inside the domain mutation transaction / outbox trigger:
```sql
INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
VALUES (p_aggregate_type, p_aggregate_id, 1, NOW())
ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
  SET last_sequence = public.sync_aggregate_sequences.last_sequence + 1,
      updated_at = NOW()
RETURNING last_sequence;
```

**Why This Guarantees Concurrency Safety:**
1. PostgreSQL acquires a **row-level `FOR NO KEY UPDATE` / exclusive row lock** on `(aggregate_type, aggregate_id)` for the duration of the mutating transaction.
2. A second concurrent transaction touching the **same** `(aggregate_type, aggregate_id)` blocks on that row lock until the first transaction **commits or rolls back** — guaranteeing **allocation order === commit order** per aggregate with zero inversions.
3. Different aggregates (e.g., Ticket A and Ticket B, or Counter 1 and Counter 2) lock completely different rows — **zero global lock contention**.
4. **Tickets across department transfers:** Keyed by `('ticket', ticket_id)` regardless of department, so transfers (`seq N`) followed by calls in the target department (`seq N+1`) are strictly monotonic.
5. **Counters within the same millisecond / across NTP jumps:** Keyed by `('counter', counter_id)` — strictly `1, 2, 3, ...` with zero same-second collisions and zero clock dependency.
6. **Repeated sequence resets:** Keyed by `('sequence_reset', branch_id)` (or `('sequence_reset', department_id)`), producing strictly monotonic `1, 2, 3, ...`, OR each reset uses its unique `request_id` UUID with sequence `1`.
7. **Outbox Polling Safety (MVCC-Safe):** The branch outbox worker MUST NEVER use a `WHERE id > last_synced_id` watermark. It MUST select strictly by **`WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= NOW())`** ordered by `aggregate_sequence ASC, id ASC` using `FOR UPDATE SKIP LOCKED` (with per-aggregate ordering preserved in each batch).

---

## 5. Safe Projection Behavior (Duplicate, Stale, Out-of-Order & Missing-Parent)

1. **Duplicate Events (`event_id` already exists in `ingested_events`):**
   - `INSERT INTO public.ingested_events ... ON CONFLICT (event_id) DO NOTHING RETURNING true INTO v_inserted`.
   - When `v_inserted` is not true: increment `duplicate_count`, append `event_id` to `accepted_ids`, and **skip ALL projection and daily-summary writes**.
2. **Stale Events (`incoming.aggregate_sequence <= current.aggregate_sequence`):**
   - Event IS persisted to immutable `ingested_events` (preserving complete forensic history) and included in `accepted_ids`.
   - Projection tables (`branch_current_tickets`, `branch_current_counters`, `branch_departments`, Feedback v2 mutable projections) MUST enforce **strict `<`** (`existing.aggregate_sequence < incoming.aggregate_sequence`) on state transitions so stale or equal sequences NEVER overwrite newer state.
   - **Daily Summaries Protection:** `branch_daily_summaries` and `branch_department_daily_summaries` MUST NOT double-count stale/replayed transitions. Gate milestone increments using persisted milestone timestamps on `branch_current_tickets` (e.g., increment `total_tickets_called` only if `called_at IS NULL` prior to this event; `total_tickets_served` only if `served_at IS NULL`; `total_tickets_completed` only if `completed_at IS NULL`) and update `last_event_at = GREATEST(existing.last_event_at, excluded.last_event_at)`.
3. **Out-of-Order Ticket Lifecycle (Non-`created` arrives before `ticket.created`):**
   - All ticket transition handlers (`called`, `recalled`, `serving`, `completed`, `skipped`, `held`, `resumed`, `transferred`, `cancelled`, `cleared_pending`, `updated`) MUST use **`INSERT ... ON CONFLICT (branch_id, ticket_id) DO UPDATE`** rather than `UPDATE`-only.
   - If the row does not exist yet, insert a placeholder row populated with the event's `status`, `aggregate_sequence`, available payload fields (`ticket_number`, `department_id`, `counter_id`, timestamps), and `issued_at = COALESCE((payload->>'issued_at')::timestamptz, occurred_at)`.
   - When the delayed `ticket.created` (with lower `aggregate_sequence`) arrives later:
     - It MUST NOT overwrite `status` or `aggregate_sequence`.
     - It MUST execute a safe **metadata-backfill UPDATE** filling only missing immutable creation fields (`ticket_number` if `'UNKNOWN'`, `department_id` if zero-UUID, `issued_at`, `priority` if `'normal'`, `qr_token_hash` if `NULL`, `qr_token_created_at` if `NULL`).
4. **Missing-Parent Entities (Department / Counter arrives after Ticket or Feedback):**
   - Operational projection tables retain `branch_id` FK to `public.branches(id)`, while `department_id`, `counter_id`, and `ticket_id` remain soft UUID references (no hard FK constraints that would fail out-of-order ingestion).
   - All monitoring, analytics, and public tracking RPCs use `LEFT JOIN` with safe display fallbacks (`'General Service'`, `'Unassigned'`, `'—'`) and automatically resolve names/codes as soon as the parent event arrives.

---

## 6. Feedback v2 Integration Requirements

Feedback v2 MUST coexist cleanly with legacy v1 (`feedback.submitted` and `public-feedback-submit`), while preserving 100% fidelity of branch questionnaire and complaint data **without fabricating or distorting ratings**.

### 6.1 Core Data-Fidelity Mandates
1. **No Invented Ratings:** `overall_rating` / `rating` MUST be **nullable** in Feedback v2 storage. If a questionnaire contains categorical, binary, NPS, or complaint-only questions without a 1–5 star score, store `NULL` (NEVER default to `5` or invent a synthetic score).
2. **Preserve Original Questionnaire Structure & Answers:** Store:
   - Published questionnaire definitions (`questionnaire_id`, `version`, `title`, `language` / localized labels, `questions` JSONB, `categories`, `is_active`, `published_at`, `aggregate_sequence`).
   - Full submission payload (`submission_id`, `branch_id`, `installation_id`, `questionnaire_id`, `questionnaire_version`, `ticket_id` nullable, `department_id` nullable, `counter_id` nullable, `qr_token_hash` nullable, `ticket_number_snapshot` nullable, `answers` JSONB preserving exact question IDs/types/values/scores, `categories` `text[]`, `scores` JSONB / `overall_score` numeric nullable, `overall_rating` integer nullable `CHECK (1..5)`, `language` text, `channel` text, `comments` text nullable <=2000, `is_complaint` boolean, `complaint_status` text nullable, `complaint_reference` text nullable, `complaint_category` text nullable, `resolution_notes` text nullable, `resolved_at` timestamptz nullable, `submitted_at` timestamptz, `aggregate_sequence` bigint, `idempotency_key` UUID).
3. **Expanded Channel Allowlist:** Support all legitimate branch & cloud feedback channels (e.g., `dispenser_kiosk`, `tablet_kiosk`, `counter_tablet`, `mobile_qr`, `web_portal`, `branch_desk`) consistently across DB constraints, ingestion, and Portal UI (fixing D-12e where UI checked `mobile_web`).
4. **Complaint Lifecycle Tracking:**
   - `feedback.complaint_status_updated` MUST update the corresponding Feedback v2 submission/complaint projection guarded by strict `< aggregate_sequence`, preserving full status history in `ingested_events` (and optional complaint status audit table).
   - Supported complaint statuses must align with branch enum (e.g., `open`, `in_review`, `in_progress`, `escalated`, `resolved`, `closed`, `dismissed` — exact enum confirmed against branch payloads prior to Phase 1 migration).
5. **Backward Compatibility with Legacy v1 (`feedback.submitted`):**
   - Continue projecting `feedback.submitted` into `public.branch_feedback` (adding server-side phone/email redaction on `comments` to match `public_submit_ticket_feedback`).
   - Remove the dangerous "oldest branch" fallback in `public_submit_ticket_feedback` (D-12d): require either a valid `qr_token_hash` or an explicit validated `branch_code` / `branch_id`, rejecting unresolvable requests cleanly.
   - Update `get_analytics_feedback_summary` to include `overall_experience` and support Feedback v2 metrics (questionnaire completion counts, score distributions, complaint open/resolved counts, language/channel breakdowns) without fabricating ratings for unrated submissions.
6. **Zero PII Guarantee in Feedback v2:**
   - Respondent/complainant names, phone numbers, emails, and CNICs MUST NEVER be synced to the Portal.
   - Free-text `comments` / `resolution_notes` MUST undergo PII redaction/validation; questionnaire schema keys MUST NOT trigger false-positive 422 rejections (Section 7.4).

---

## 7. Security, Activation, Rate Limiting & Lifecycle Requirements

### 7.1 Atomic Activation & Server-Side Key Generation (`POST /functions/v1/branch-activate`)
1. **Endpoint:** `POST /functions/v1/branch-activate` (`verify_jwt = false`).
2. **Request Schema:** `{ "activation_code": "ACT-XXXXXXXX-XXXXXXXX", "installation_code": "optional_or_machine_slug", "display_name": "Branch Main Server", "metadata": { ... } }` (validated strictly; zero PII/secrets).
3. **Rate-Limit Gate (Mandatory First Step):** Check durable DB-backed rate limiter (Section 7.2) **before** validating the activation code. If locked out, return **HTTP 429** with `Retry-After` and `{ "error": "Too many activation attempts. Try again later.", "retry_after_seconds": <int> }`.
4. **Atomic Single-Use Consumption & Collision-Safe Key Provisioning (Single PostgreSQL Transaction):**
   - Hash `activation_code` via SHA-256 (`code_hash`).
   - Atomically lock and validate row: `SELECT * FROM public.branch_activation_codes WHERE code_hash = p_code_hash AND status = 'pending' AND expires_at > now() FOR UPDATE`.
   - If not found (invalid, expired, used, or revoked): record failed attempt in rate limiter and return generic **HTTP 401** `{ "error": "Invalid or expired activation code." }` (zero code-state or branch-UUID enumeration).
   - Generate a 256-bit cryptographically random raw API key (`'qms_inst_' || encode(extensions.gen_random_bytes(32), 'hex')`) and compute `api_key_hash = encode(extensions.digest(..., 'sha256'), 'hex')` and `api_key_prefix = left(raw_key, 16)`.
   - Insert into `public.branch_installations` inside a bounded retry loop (e.g., max 5 attempts) using `BEGIN ... EXCEPTION WHEN unique_violation THEN ... END` to handle any `api_key_hash` or generated `installation_code` unique collision.
   - **Collision Atomicity Guarantee:** Transition `branch_activation_codes` to `status = 'used', used_at = now(), used_by_installation_id = v_installation.id` **ONLY AFTER** the `branch_installations` insert succeeds within the same transaction. If retries exhaust, the entire transaction rolls back — an API-key collision can **NEVER** consume an activation code!
   - Write an immutable `audit_logs` record (`action = 'branch_installation.activated_by_code'`, `actor_type = 'branch_device'`, `resource_type = 'branch_installation'`, `resource_id = v_installation.id::text`).
   - Return **HTTP 201** containing `{ "success": true, "installation_id": "...", "branch_id": "...", "branch_code": "...", "branch_name": "...", "installation_code": "...", "api_key": "<plaintext shown once>", "api_key_prefix": "...", "project_ref": "cqihgaxxpyrhuxbdldhw", "server_time": "..." }`.

### 7.2 Durable Database-Backed Activation Rate Limiting
- **Approved Policy:** **10 attempts within 300 seconds (5 minutes), followed by a 900-second (15-minute) lockout.**
- **Storage:** Dedicated table `private.activation_rate_limits` (`rate_key TEXT PRIMARY KEY`, `attempt_count INTEGER NOT NULL`, `window_started_at TIMESTAMPTZ NOT NULL`, `locked_until TIMESTAMPTZ`, `updated_at TIMESTAMPTZ NOT NULL`).
- **Atomic Upsert Algorithm (Zero Read-Then-Write Race):**
  - Single atomic `INSERT INTO private.activation_rate_limits ... ON CONFLICT (rate_key) DO UPDATE SET ... RETURNING ...` evaluating against `v_now := now()`:
    1. **Active Lockout Persists Past Attempt Window:** If existing `locked_until IS NOT NULL AND locked_until > v_now`, keep `locked_until` intact (do NOT clear lockout even if `window_started_at + interval '300 seconds' <= v_now`), do not allow attempt, return `allowed = false`, `retry_after_seconds = ceil(extract(epoch from (locked_until - v_now)))`.
    2. **Expired Lockout or Expired Window Reset:** If `(locked_until IS NOT NULL AND locked_until <= v_now)` OR `(window_started_at + make_interval(secs => p_window_seconds) <= v_now)`, reset `attempt_count = 1`, `window_started_at = v_now`, `locked_until = NULL`, return `allowed = true`.
    3. **Within Active Window:** Increment `attempt_count = existing.attempt_count + 1`; if new count `>= p_max_attempts` (10), set `locked_until = v_now + make_interval(secs => p_lockout_seconds)` (900s) and block subsequent (or threshold-crossing) attempts cleanly per exact boundary test.
- **Bounded, Concurrency-Safe Cleanup:**
  - Dedicated helper `private.cleanup_activation_rate_limits(p_limit integer default 100)` deletes only expired, unlocked rows (`(locked_until IS NULL OR locked_until <= now()) AND window_started_at < now() - interval '1 hour'`) using `ctid IN (SELECT ctid FROM private.activation_rate_limits WHERE ... LIMIT p_limit FOR UPDATE SKIP LOCKED)` so cleanup is strictly bounded and never blocks concurrent activations.
- **Access Control & Wrapper:**
  - `private.activation_rate_limits` and all `private.*` rate-limit functions: `REVOKE ALL FROM PUBLIC, anon, authenticated`.
  - Server-side public wrapper (e.g., `public.check_activation_rate_limit(p_rate_key text, p_max_attempts int, p_window_seconds int, p_lockout_seconds int)`): `SECURITY DEFINER SET search_path = ''`, **`REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role;`**, and strictly validates input bounds (e.g., `p_rate_key` 1..128 chars, `p_max_attempts` 1..100, `p_window_seconds` 10..3600, `p_lockout_seconds` 60..86400).

### 7.3 Branch Self-Revocation (`POST /functions/v1/branch-revoke`) & Installation Lifecycle
1. **Branch-Initiated Revocation (`POST /functions/v1/branch-revoke`):**
   - Authenticated **solely** via `SHA-256(x-branch-key)` -> `public.branch_installations.api_key_hash`.
   - Caller-supplied `branch_id`, `installation_id`, or `installation_code` in headers or body are **strictly ignored** for authorization and identity lookup.
   - Unknown/invalid key -> generic **HTTP 401** `{ "error": "Invalid branch installation credentials." }` (zero UUID-based enumeration).
   - Valid key with `status IN ('active', 'suspended')` -> atomically sets `status = 'revoked'`, `revoked_at = now()`, `revocation_reason = coalesce(sanitized_reason, 'Self-revoked by branch disconnect')`, writes immutable `audit_logs` (`action = 'branch_installation.self_revoked'`, `actor_type = 'branch_device'`), returns **HTTP 200** `{ "success": true, "revoked": true, "already_revoked": false, "server_time": "..." }`.
   - Repeated call with an already-`revoked` key -> **idempotent HTTP 200** `{ "success": true, "revoked": true, "already_revoked": true, "server_time": "..." }` without overwriting the original `revoked_at`/`revocation_reason` or spamming duplicate audit rows.
2. **Safe Branch Offline Disconnect Recovery Contract:**
   - **Never silently wipe DPAPI credentials on unconfirmed remote failure.**
   - **Standard Disconnect:** Call `POST /functions/v1/branch-revoke` with `x-branch-key` first. Wipe the local Windows DPAPI vault **only** after receiving HTTP `200` (revoked / already revoked) or HTTP `401` (key unrecognized on cloud).
   - **Transient Network / 5xx Failure:** Immediately stop outbound event sync (`sync_paused = true`), enter durable local state `pending_remote_revocation` (retaining the DPAPI-sealed key solely to retry `branch-revoke` when connectivity returns), and wipe the DPAPI vault automatically upon confirmation.
   - **Explicit Break-Glass ("Force Local Disconnect Offline"):** Requires explicit branch administrator confirmation; wipes local DPAPI vault, records a local security audit warning, and prominently displays the `installation_code` / `api_key_prefix` with an explicit operator instruction that a Head Office Admin MUST immediately revoke the installation in the Portal before re-activating.
3. **Admin Lifecycle RPCs (Global Admin + AAL2 + Audited):**
   - `public.admin_suspend_branch_installation(p_installation_id uuid, p_reason text)`: transitions `active -> suspended` only; writes `audit_logs` (`branch_installation.suspended`).
   - `public.admin_reactivate_branch_installation(p_installation_id uuid)` (and align `admin_activate_branch_installation` as a strictly guarded alias or retire duplicate): transitions **`suspended -> active` ONLY** (`WHERE id = p_installation_id AND status = 'suspended'`). **Explicitly raises an exception if `status = 'revoked'`** — revoked installations can **NEVER** be reactivated!
   - `public.admin_revoke_branch_installation(p_installation_id uuid, p_reason text)`: idempotent when already `revoked` (preserves original `revoked_at`/`revoked_by`/`revocation_reason`), transitions `active|suspended -> revoked`, writes `audit_logs`.
   - Fix Portal UI (`src/lib/data.ts#L1009`, `src/pages/BranchDetailPage.tsx`) to expose **Suspend**, **Reactivate** (only when `suspended`), and **Revoke** (irreversible confirmation dialog) bound to the exact RPC names.

### 7.4 AAL2, RBAC, RPC ACLs, Forced RLS & Scoped PII Validation
1. **AAL2 Enforcement:**
   - All admin RPCs and authenticated RLS policies enforce `private.is_aal_sufficient()`.
   - Production target: `private.system_settings.allow_dev_aal1` MUST be set to `'false'` (or removed) so **strict AAL2 MFA is mandatory** across all admin operations (`admin_suspend_*`, `admin_reactivate_*`, `admin_revoke_*`, `admin_generate_branch_activation_code`, `admin_register_branch_installation`, `admin_rotate_installation_key`, user/role management). *(See Section 12 for the operational sequencing decision on enrolling MFA for existing `cqihgaxxpyrhuxbdldhw` admin accounts before flipping the flag.)*
2. **Immediate Remediation of Phase 06 Live ACL/RLS Vulnerabilities (D-12b, D-12c):**
   - `ALTER TABLE public.branch_feedback FORCE ROW LEVEL SECURITY;` + add `RESTRICTIVE` SELECT policy `branch_feedback_require_aal` using `(select private.is_aal_sufficient())`.
   - `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon;` on:
     - `public.get_analytics_feedback_summary(uuid, date, date)`
     - `public.get_analytics_feedback_list(uuid, uuid, integer, text, date, date, text, integer, integer)`
     - `public.admin_revoke_qr_tracking_token(uuid, uuid, text)`
     - `public.admin_revoke_qr_tracking_token(text, text)`
   - Add mandatory `private.is_aal_sufficient()` + RBAC/branch-membership guards inside all four functions (`super_admin`/`head_office_admin`/`head_office_auditor`/active branch member for feedback reads; `super_admin`/`head_office_admin`/branch manager of target branch for QR revocation).
   - Restrict `public.sync_branch_installation_telemetry()` trigger function execute grant (`REVOKE ALL FROM PUBLIC, anon, authenticated`).
3. **Dual-Layer Scoped PII & Secret Validation (Fixing D-01 & D-05):**
   - Enforce PII/secret key checks at **both** `branch-sync-ingest` (full-batch HTTP 422 pre-scan) AND `ingest_branch_event_batch` (defense-in-depth SQL check).
   - **Prohibited Keys (Always Blocked Anywhere in `payload`, `metadata`, `actor`):**
     `patient_name`, `applicant_name`, `customer_name`, `citizen_name`, `respondent_name`, `complainant_name`, `full_name`, `first_name`, `last_name`, `father_name`, `patient_phone`, `phone`, `phone_number`, `mobile`, `contact_number`, `cnic`, `national_id`, `email`, `email_address`, `password`, `encrypted_password`, `password_hash`, `device_token`, `device_login_token`, `operator_login_token`, `view_token`, `session_token`, `refresh_token`, `api_key`, `secret`, `private_key`.
   - **Resolving the `'name'` Collision (D-01):** Replace blanket `'name'` rejection with context-aware validation:
     - Allow structural non-person `name` ONLY for `department.*` top-level `payload.name` (while recommending canonical `department_name`) and Feedback v2 questionnaire metadata if explicitly whitelisted by schema path, **OR** prohibit bare `name` everywhere and migrate branch `department.*` / Feedback v2 payloads to `department_name` / `title` / `label`. *(See Section 12 — Unresolved Decision U-02.)*

---

## 8. Migration-History Discrepancy & Safe Reconciliation Procedure

### 8.1 Verified Remote State (`cqihgaxxpyrhuxbdldhw`)
`npx supabase migration list --remote` confirmed:
- `20261119000100` through `20261121000700`: **Synced** (present locally and in remote `supabase_migrations.schema_migrations`).
- `20261121000800_phase06_fix_daily_summary_column_names.sql`: **`remote: ""`** (DDL is **live** on remote, but history row missing).
- `20261122000100_final_architecture_directives.sql`: **`remote: ""`** (DDL is **live** on remote, but history row missing).

### 8.2 Mandatory Safe Reconciliation Procedure (Phase 1 Pre-Step)
- **STRICTLY PROHIBITED:** NEVER run `supabase db reset`, NEVER drop/recreate schemas, and NEVER blindly push/replay `20261121000800` or `20261122000100` against `cqihgaxxpyrhuxbdldhw`.
- **Approved 4-Step Procedure (when implementation is authorized):**
  1. **Pre-Flight Check:** Run read-only verification (`supabase migration list --remote` and catalog checks confirming `branch_activation_codes`, `branches.qr_tracking_enabled`, and `ingest_branch_event_batch` match `20261121000800` & `20261122000100`).
  2. **Metadata-Only Repair:** Execute:
     - `npx supabase migration repair --status applied 20261121000800 --remote`
     - `npx supabase migration repair --status applied 20261122000100 --remote`
  3. **Parity Confirmation:** Re-run `npx supabase migration list --remote` and verify **every** local migration `20261119000100`..`20261122000100` shows matching `remote` timestamps.
  4. **Forward-Only New Migrations:** Author all Phase 1 remediation changes strictly as new idempotent, forward-only timestamped migrations (e.g., `20261201000100_*`, `20261201000200_*`), applied via `supabase db push` only after dry-run review.

---

## 9. Deployment & Local-Source Verification Limitations

The following verified inspection boundaries apply to this baseline and MUST be closed as part of Phase 1/2 pre-flight checks:
1. **Remote Edge Function Bundle Contents Unverified:** `supabase functions list` verified that `branch-sync-ingest` (v4), `public-queue-track` (v1), and `public-feedback-submit` (v1) are `ACTIVE` with `verify_jwt: false`, and that `branch-activate`, `branch-revoke`, and `admin-invite-user` are **not deployed**. Byte-for-byte comparison between deployed eszip bundles (`ezbr_sha256`) and local `supabase/functions/*/index.ts` was not performed because downloading bundles writes files to disk (prohibited in read-only mode). Redeploying audited local source in Phase 2 establishes deterministic source-to-deployed parity.
2. **No Git Repository in Portal Workspace:** The local Portal workspace did not initially contain a `.git` directory (`fatal: not a git repository`), so commit history and diff provenance were unavailable locally. Initialize version control or archive a full pre-change snapshot before Phase 1 begins.
3. **Branch Repository Direct Inspection Scope:** Phase 0B strictly inspected the Head Office Portal repository and `cqihgaxxpyrhuxbdldhw`. Branch-side findings (event catalog, epoch-second counter sequences, DPAPI disconnect wipe, and Feedback v2 event names) are incorporated from prior branch audit findings; exact Feedback v2 JSON payloads from QMS Universal were truncated in the Phase 0B prompt and MUST be confirmed before writing Phase 1 Feedback v2 SQL migrations (see Section 12, U-01).

---

## 10. Controlled Testing & Data Protection Policy on `cqihgaxxpyrhuxbdldhw`

All verification and acceptance testing will execute directly against the existing connected Supabase project **`cqihgaxxpyrhuxbdldhw`**. **No separate staging Supabase project will be introduced.**

### 10.1 Zero-Touch Protection of Existing Live/Pilot Data
Existing records in `cqihgaxxpyrhuxbdldhw` MUST NEVER be modified, truncated, or deleted during testing:
- Existing branches (e.g., Lahore Regional Office `4a917d54-a1f8-49b9-b770-afc0bf8736b0` and any other real/pilot branches), their installations, activation codes, departments, counters, tickets, daily summaries, and feedback.
- Existing Portal users, profiles, global roles, branch memberships, MFA enrollments, event journals, and audit logs.
- **Immutability Triggers MUST NEVER be disabled or bypassed** (`ingested_events_no_mutation` and `audit_logs_no_update` remain active at all times).

### 10.2 Reversible Synthetic Projections vs. Immutable Append-Only Records

| Category | Tables | Cleanup / Post-Test Handling |
|---|---|---|
| **Immutable Append-Only (CANNOT Be Deleted)** | `public.ingested_events` (trigger-protected + `ON DELETE RESTRICT` FKs to `branches` and `branch_installations`), `public.audit_logs` (trigger-protected) | **Permanent by design.** Tag every synthetic test event with `metadata: { "test_suite": "phase5_acceptance", "test_run_id": "<uuid>" }`. Never disable triggers to delete rows. |
| **Persistent Test Anchors (Deactivate / Revoke Only)** | Dedicated acceptance test rows in `public.branches` (`ACC_TEST_01`, `ACC_TEST_02`) and `public.branch_installations` (`acc_test_node_01`, `acc_test_node_02`) | Because `ingested_events` holds `ON DELETE RESTRICT` FKs to `branches(id)` and `branch_installations(id)`, test branches/installations that ingest events **cannot be hard-deleted**. Transition test branches to `status = 'inactive'` and `qr_tracking_enabled = false`, and leave test installations `status = 'revoked'` after acceptance sign-off. Reuse the same two designated test branches across test runs to avoid table clutter. |
| **Reversible Synthetic Projections** | `branch_current_tickets`, `branch_current_counters`, `branch_departments`, `branch_daily_summaries`, `branch_department_daily_summaries`, `branch_feedback`, Feedback v2 projection tables, `branch_installation_telemetry`, `private.activation_rate_limits` | Scoped strictly to `ACC_TEST_01` / `ACC_TEST_02` branch IDs (or dedicated synthetic rate-limit keys `test:acc:*`). Safe to delete/clean up scoped exclusively `WHERE branch_id IN (<ACC_TEST_01_ID>, <ACC_TEST_02_ID>)` (and `WHERE rate_key LIKE 'test:acc:%'`) without touching any existing branch data. |

---

## 11. Phased Implementation Plan, Dependencies, Acceptance Criteria & Recovery

### Phase Dependency Graph
```
Phase 1: Portal DB Reconciliation, Schema & RPC Hardening
   │
   ▼
Phase 2: Portal Edge Functions (branch-activate, branch-sync-ingest, branch-revoke) & UI Fixes
   │
   ▼
Phase 3: MANDATORY PORTAL VERIFICATION GATE (Stop Gate — 100% Pass Required)
   │
   ▼
Phase 4: QMS Universal Branch Remediation (Sequencer, Allowlist, Event Mapper, 422, Activate, Safe Revoke)
   │
   ▼
Phase 5: Two-Branch End-to-End Acceptance Testing (ACC_TEST_01 & ACC_TEST_02 on cqihgaxxpyrhuxbdldhw)
```

---

### Phase 1 — Portal Database Reconciliation, Schema & Security Hardening
**Prerequisites:** Close Unresolved Decisions U-01, U-02, U-03 (Section 12); archive local Portal snapshot.
**Deliverables (Portal Repo + `cqihgaxxpyrhuxbdldhw`):**
1. Reconcile migration history (`supabase migration repair --status applied` for `20261121000800` & `20261122000100`).
2. Security hardening migration:
   - `FORCE ROW LEVEL SECURITY` + restrictive AAL policy on `public.branch_feedback`.
   - `REVOKE ALL FROM PUBLIC, anon` + internal AAL & RBAC/branch-scope guards on `get_analytics_feedback_summary`, `get_analytics_feedback_list`, both `admin_revoke_qr_tracking_token` overloads, and `sync_branch_installation_telemetry`.
   - Remove oldest-branch fallback in `public_submit_ticket_feedback`.
3. Activation, Rate-Limiting & Lifecycle migration:
   - `private.activation_rate_limits` table + atomic upsert check RPC + bounded `FOR UPDATE SKIP LOCKED` cleanup + `service_role`-only validated wrapper (10 / 300s / 900s).
   - Atomic `branch_activate_installation` (`service_role`-only) RPC with `FOR UPDATE` single-use code consumption, 256-bit CSPRNG key generation, collision retry inside single transaction, and `audit_logs` entry.
   - `branch_revoke_installation_by_key_hash` (`service_role`-only) idempotent RPC with `audit_logs` entry.
   - `admin_suspend_branch_installation`, hardened `admin_reactivate_branch_installation` (strictly `suspended -> active`; rejects `revoked`), hardened `admin_revoke_branch_installation` (idempotent).
4. Ingestion & Projection migration:
   - Add `'cancelled'` to `branch_current_tickets_status_check`.
   - Add `aggregate_sequence BIGINT NOT NULL DEFAULT 0` to `branch_departments`.
   - Create Feedback v2 tables (questionnaires, submissions/answers, complaint lifecycle) with forced RLS + restrictive AAL + scoped SELECT policies.
   - Replace `ingest_branch_event_batch` with: strict `<` sequence guards, UPSERT + metadata backfill for out-of-order tickets, no-clobber counter updates + status normalization, `department.deleted` soft-deactivation, `ticket.updated`, restored `total_tickets_served`/`total_tickets_held`/`branch_department_daily_summaries` with milestone deduplication, `last_heartbeat_at` update on non-empty batches, SQL-layer PII validation, and Feedback v2 projection handlers.

**Phase 1 Acceptance Criteria:**
- `supabase migration list --remote` shows 100% local/remote parity.
- Read-only `pg_proc` audit confirms zero `PUBLIC`/`anon` execute grants on admin, analytics, ingestion, activation, revocation, or rate-limit RPCs.
- All tables in `public` have `relrowsecurity = true`, `relforcerowsecurity = true`, and restrictive AAL policies.

---

### Phase 2 — Portal Edge Functions & Frontend Alignment
**Dependencies:** Phase 1 complete.
**Deliverables:**
1. Deploy **`branch-activate`** (`verify_jwt: false`): rate-limit check -> atomic redemption RPC -> 201 / 401 / 429 responses.
2. Redeploy **`branch-sync-ingest`** (`verify_jwt: false`): strict bare-array (or `{events:[]}`) validation, `x-branch-key`-only auth, `installation_id` match check, scoped PII rules (no false-positive `'name'` rejection on `department.*`/Feedback v2 schemas), full-batch HTTP 422 pre-scan returning `{ accepted_ids: [], rejected_ids: [...] }`, allowlist validation of `aggregate_type` and `event_type`.
3. Deploy **`branch-revoke`** (`verify_jwt: false`): SHA-256 `x-branch-key`-only auth, ignores caller-supplied UUIDs, idempotent 200 / generic 401.
4. Update Portal UI (`src/lib/data.ts`, `src/pages/BranchDetailPage.tsx`, `src/pages/FeedbackManagement.tsx`): align Suspend / Reactivate / Revoke controls, fix `'mobile_qr'` channel badge, add Feedback v2 display support, tighten `vercel.json` CSP to exact host `cqihgaxxpyrhuxbdldhw.supabase.co`.

**Phase 2 Acceptance Criteria:**
- `supabase functions list` shows `branch-activate`, `branch-sync-ingest`, and `branch-revoke` all `ACTIVE` with `verify_jwt: false`.
- Frontend TypeScript build (`npm run build`) succeeds with zero errors.

---

### Phase 3 — Mandatory Portal Verification Gate (Before Touching QMS Universal)
**Dependencies:** Phases 1 & 2 complete. **HARD STOP GATE:** Zero modifications to QMS Universal until every check below passes against `cqihgaxxpyrhuxbdldhw` using designated test branch `ACC_TEST_01`.
1. **Activation & Concurrency:**
   - Valid one-time code -> HTTP 201 with `api_key`, `installation_id`, `branch_id`, `project_ref`.
   - 5 parallel concurrent activation requests with the same code -> **exactly 1 succeeds (201)**, 4 fail (401).
   - 10 invalid attempts within 300s -> 11th returns **HTTP 429** with `Retry-After`; lockout persists even past 300s until 900s expires; resets cleanly after 900s.
2. **Ingestion & HTTP 422:**
   - Bare JSON array accepted (200); `{}` / `null` / invalid JSON rejected (400).
   - Mixed batch of 3 valid + 2 PII-violating events -> HTTP 422, `accepted_ids: []`, `rejected_ids` contains **both** offending event IDs with `permanent: true, retryable: false`, and **0 of the 3 valid events** inserted into `ingested_events`.
   - Cross-branch spoofing and mismatched `installation_id` -> HTTP 403, entire batch rejected.
3. **All 22 Event Types & Out-of-Order Projections:**
   - `ticket.cancelled` succeeds (200) and projects `status = 'cancelled'`.
   - `ticket.called` (seq 2) arriving before `ticket.created` (seq 1) -> remains `called` at seq 2 with `ticket_number`/`department_id`/`qr_token_hash` backfilled when seq 1 arrives.
   - Equal or lower sequence event -> journaled, projection untouched, daily summary not double-counted.
   - `counter.department_assigned` and `counter.heartbeat` preserve `counter_number`, `counter_name`, `status`, and `current_ticket_*`.
   - `department.created`, `department.updated`, `department.deleted` succeed (no 422 on name; `deleted` sets `active = false`).
   - `sequence.reset` & `sequence.global_reset` accepted under `sequence_reset`.
   - Feedback v1 (`feedback.submitted`) and Feedback v2 (`feedback.submission_created`, `feedback.questionnaire_published`, `feedback.complaint_status_updated`) accepted and projected with nullable ratings preserved.
4. **Revocation, Lifecycle & Security:**
   - `branch-revoke` succeeds (200) using `x-branch-key` only, ignores spoofed body `branch_id`/`installation_id`, is idempotent on repeat, immediately blocks `branch-sync-ingest` (403).
   - `admin_reactivate_branch_installation` **fails** on a `revoked` installation and **succeeds** on a `suspended` installation.
   - Anonymous and cross-branch calls to `get_analytics_feedback_summary`, `get_analytics_feedback_list`, and `admin_revoke_qr_tracking_token` are **denied**.
   - Existing pilot branches (e.g., Lahore) have zero unintended row changes.

---

### Phase 4 — QMS Universal Branch Remediation
**Dependencies:** Phase 3 Portal Gate 100% PASSED.
**Deliverables (QMS Universal Repository):**
1. Implement `sync_aggregate_sequences` row-locked per-aggregate sequencer (Section 4.2) and status-based MVCC-safe outbox polling (`WHERE status = 'pending' ... FOR UPDATE SKIP LOCKED`).
2. Enforce exact trusted project-reference allowlisting (`cqihgaxxpyrhuxbdldhw.supabase.co` + optional explicit custom host; zero `*.supabase.co` wildcard) prior to credential transmission.
3. Update branch event mapper for all 22 events:
   - Emit `aggregate_type = 'sequence_reset'` with UUID `aggregate_id`.
   - Emit `department.deleted` on department removal/deactivation.
   - Normalize counter statuses onto `online|serving|paused|offline|closed`.
   - Emit complete Feedback v2 payloads (`schema_version: '2.0.0'`) with zero citizen PII and nullable ratings.
4. Implement `branch-activate` one-time handshake storing returned `api_key` in Windows DPAPI vault (zero renderer/localStorage exposure).
5. Update outbox worker HTTP 422 handler to parse structured `rejected_ids` and quarantine only permanent offending events while retrying valid events.
6. Implement safe disconnect/revocation workflow calling `POST /functions/v1/branch-revoke` BEFORE wiping DPAPI vault, with `pending_remote_revocation` retry state and explicit break-glass offline force-disconnect confirmation (Section 7.3).

---

### Phase 5 — Final Two-Branch End-to-End Acceptance Testing
**Dependencies:** Phase 4 complete.  
**Setup:** Two independent QMS Universal branch installations provisioned via one-time activation codes against `ACC_TEST_01` and `ACC_TEST_02` on `cqihgaxxpyrhuxbdldhw`.

| Acceptance Scenario | Pass Criterion |
|---|---|
| **1. Independent Activation** | Both branches activate via `branch-activate`, store keys in DPAPI, and show `active` in Portal with distinct `installation_id`s and `branch_id`s. |
| **2. Full 22-Event Parity** | Both branches emit tickets (full lifecycle including transfer, hold/resume, cancel, clear-pending, update), counters (assign, status, heartbeat), departments (create, update, delete), sequence resets, and Feedback v2 (questionnaire publish, submission with & without rating, complaint status updates); Portal projections match local DB 100%. |
| **3. Concurrent Multi-Counter Load** | Concurrent operations on the same ticket/counter produce strictly monotonic `aggregate_sequence` with zero collisions, zero clobbering, and exact KPI parity. |
| **4. Cross-Branch Tenant Isolation** | Branch A key cannot inject for Branch B (HTTP 403); Branch A manager cannot read Branch B tickets, counters, feedback, activation codes, or events via RLS or RPCs. |
| **5. Mixed-Batch HTTP 422 Quarantine** | Injecting a controlled synthetic PII field into one local outbox event causes HTTP 422 -> branch quarantines ONLY that event -> remaining valid events sync cleanly on next cycle with zero data loss. |
| **6. Offline Autonomy & Drain** | Disconnect internet on Branch A -> run full ticket/feedback operations locally without errors -> Portal shows honest offline warning after 5 min -> reconnect -> backlog drains cleanly in sequence order. |
| **7. Safe Disconnect & Irreversible Revocation** | Branch B disconnects online -> `branch-revoke` succeeds (200) -> DPAPI wiped -> Portal marks revoked -> repeated ingest returns 403 -> Portal admin cannot reactivate revoked installation. Offline disconnect test on Branch A enters `pending_remote_revocation`, halts sync, and completes revocation on reconnect. |
| **8. Post-Test Hygiene** | Clean reversible synthetic projections for `ACC_TEST_01`/`ACC_TEST_02`, revoke test installations, mark test branches `inactive` with `qr_tracking_enabled = false`, verify existing real branches untouched. |

---

### 11.1 Rollback & Forward-Recovery Procedures
1. **No Destructive Database Rollbacks:** Never run `supabase db reset` or drop production/journal tables on `cqihgaxxpyrhuxbdldhw`.
2. **Database Recovery (Forward-Fix Only):** Because all Phase 1 migrations are additive (new tables, expanded `CHECK` constraints, `CREATE OR REPLACE FUNCTION`), any SQL defect is remediated via a forward-fix migration restoring the prior function body or relaxing a constraint without losing ingested events.
3. **Edge Function Rollback:** Edge Functions are stateless; revert immediately by redeploying the last known-good version from archived local source (and `branch-sync-ingest` remains backward-compatible with both bare array and `{ events: [...] }`).
4. **Incident Containment Kill-Switches:**
   - Halt ingestion from a misbehaving branch immediately via `admin_suspend_branch_installation` (reversible) or `admin_revoke_branch_installation` (irreversible).
   - Halt public QR exposure per branch immediately via `admin_toggle_branch_qr_tracking(branch_id, false)`.
   - Branch local operations continue uninterrupted regardless of cloud rollback or suspension.

---

## 12. Unresolved Decisions & Conflicting Requirements (Require Sign-Off Before Phase 1)

| ID | Topic | Exact Conflict / Open Decision | Recommended Resolution |
|---|---|---|---|
| **U-01** | **Exact Branch Feedback v2 JSON Payloads** | Section 8 of the Phase 0B prompt was truncated right before the branch Feedback v2 payload examples. Exact property names, answer item schema, score types, language codes, channel strings, and complaint status enum emitted by QMS Universal are not yet frozen in this baseline. | Provide the exact QMS Universal Feedback v2 payload samples for `feedback.submission_created`, `feedback.questionnaire_published`, and `feedback.complaint_status_updated` before authoring Phase 1 Feedback v2 SQL migrations. |
| **U-02** | **`'name'` Key Policy in PII Filter vs `department.*` / Feedback v2** | `SECURITY-AND-PII-REVIEW.md#L119` and `branch-sync-ingest/index.ts#L13` prohibit the key `'name'` globally, while `ingest_branch_event_batch` (`20261121000800#L136`) explicitly expects `payload.name` for `department.*` events (and Feedback v2 questionnaires may use `name` or `title`/`label`). | **Option A (Strictest):** Rename branch `department.*` field to `department_name` and Feedback v2 fields to `title`/`label`, keeping bare `'name'` banned everywhere (zero ambiguity). **Option B (Scoped):** Allow top-level `payload.name` exclusively for `aggregate_type = 'department'` (accepting `department_name` as preferred alias) while banning `'name'` on all other aggregate types and nested objects. Confirm A vs B. |
| **U-03** | **Timing of Disabling `allow_dev_aal1` on `cqihgaxxpyrhuxbdldhw`** | Live `private.system_settings.allow_dev_aal1 = 'true'` permits AAL1 sessions on `cqihgaxxpyrhuxbdldhw` (which migrations describe as a dev project, while Supabase CLI targets it as the live `production` project). Flipping `allow_dev_aal1 = 'false'` immediately will block any existing Head Office Portal admin user who has not yet enrolled TOTP/MFA. | Verify all active `super_admin` and `head_office_admin` accounts on `cqihgaxxpyrhuxbdldhw` have enrolled AAL2 MFA factors first, then flip `allow_dev_aal1 = 'false'` as part of Phase 1/3 security sign-off (or explicitly document a time-boxed exception if `cqihgaxxpyrhuxbdldhw` remains dev-only). |
| **U-04** | **HTTP 422 `rejected_ids` Wire Shape** | Section 4 asks whether `rejected_ids` are strings or objects containing `event_id`, `reason`, and `permanent`/`retryable` classification. | Standardize on **array of objects**: `[{ "event_id": "uuid", "reason": "string", "code": "string", "permanent": true, "retryable": false }]` so the branch has deterministic quarantine reason and retryability without scraping prose strings. Confirm compatibility with QMS Universal's planned 422 parser. |
| **U-05** | **Approved Production Project Reference** | `cqihgaxxpyrhuxbdldhw` is currently linked and tested, yet `20261119000200_dev_allow_aal1.sql` and `admin-invite-user/index.ts` hardcode it as the *"dedicated development Supabase project"*. | Confirm explicitly whether `cqihgaxxpyrhuxbdldhw` is the permanent production project ref to embed in QMS Universal's exact allowlist and `vercel.json` CSP, or whether a separate production project ref will be provisioned later. |
| **U-06** | **Legacy `admin_activate_branch_installation` vs `admin_reactivate_branch_installation`** | DB defines `admin_activate_branch_installation` (which currently allows reactivating `revoked` rows), while Portal UI calls `admin_reactivate_branch_installation`. | Introduce `admin_reactivate_branch_installation` strictly limited to `suspended -> active` and harden `admin_activate_branch_installation` with the exact same `status = 'suspended'` guard (or drop it once no callers remain). |
