# Branch Synchronization & Outbox Technical Audit

**Document Purpose**: In-depth audit of existing branch synchronization mechanisms, transactional outbox tables, retry strategies, idempotency controls, device heartbeats, and failure modes across the Hospital-QMS branch codebase.  
**Source Path**: `<BRANCH_QMS_REPO>/backend/`  
**Target Ingestion Target**: `QMS Head Office Portal`  
**Audit Date**: November 2026  
**Operating Mode**: READ-ONLY Technical Audit  

---

## 1. Executive Summary: Dual Synchronization Mechanisms

The branch codebase contains **two completely separate, distinct synchronization subsystems** developed at different stages of the project:

1. **Subsystem 1: Transactional Outbox Direct Row Replication (`SyncService`)**
   - **Source Code**: `backend/services/syncService.js`, `backend/routes/sync.js`, `backend/config/localDAL.js`.
   - **Database Tables**: `sync_outbox` (migration `007`, `010`), `sync_progress` (migration `007`).
   - **Database Trigger**: `fn_capture_sync_outbox()` attached to 8 operational tables.
   - **Target**: Pushes raw PostgreSQL table row mutations (`INSERT`, `UPDATE`, `DELETE`) directly into a remote branch-specific Supabase PostgreSQL database using PostgREST / `@supabase/supabase-js`.
   - **Scope**: Replicates operational entities: `tickets`, `counters`, `departments`, `dispensers`, `displays`, `users`, `system_settings`, `activities`.

2. **Subsystem 2: Central Metrics Aggregator (`HeadOfficeWorker` / `HeadOfficeClient`)**
   - **Source Code**: `backend/services/headOfficeWorker.js`, `backend/services/headOfficeClient.js`, `backend/routes/headOffice.js`.
   - **Database Table**: `head_office_config` (migration `015`).
   - **Target**: Pushes an HTTPS POST metrics snapshot periodically (~60s) to an external Head Office service URL.
   - **Scope**: Sends aggregated numbers only (`waitingTickets`, `servingTickets`, `completedTodayTickets`), app version, and facility timezone.

Neither subsystem currently implements the unified business domain event envelope specified in `BRANCH-SYNC-CONTRACT.md`.

---

## 2. Transactional Outbox Architecture (`sync_outbox`)

### 2.1. Capture Mechanism (`fn_capture_sync_outbox`)
The transactional outbox relies on a single PostgreSQL PL/pgSQL function triggered `AFTER INSERT OR UPDATE OR DELETE` across all queue tables:

```sql
CREATE OR REPLACE FUNCTION fn_capture_sync_outbox()
RETURNS TRIGGER AS $$
DECLARE
    v_entity_type TEXT;
    v_entity_id UUID;
    v_operation TEXT;
    v_payload JSONB;
BEGIN
    -- Check if outbox capture is suppressed in this session/transaction
    IF current_setting('hospital_qms.suppress_outbox', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
    END IF;

    v_entity_type := TG_TABLE_NAME;

    IF TG_OP = 'DELETE' THEN
        v_operation := 'DELETE';
        v_entity_id := OLD.id;
        v_payload := jsonb_build_object('id', OLD.id);
    ELSIF TG_OP = 'UPDATE' THEN
        v_operation := 'UPDATE';
        v_entity_id := NEW.id;
        v_payload := to_jsonb(NEW);
    ELSE
        v_operation := 'INSERT';
        v_entity_id := NEW.id;
        v_payload := to_jsonb(NEW);
    END IF;

    INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
    VALUES (v_entity_type, v_entity_id, v_operation, v_payload, NOW());

    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$ LANGUAGE plpgsql;
```

#### Trigger Attachment Matrix
| Source Table | Trigger Name | Trigger Timing | Events Captured |
|---|---|---|---|
| `tickets` | `trg_outbox_tickets` | `AFTER INSERT OR UPDATE OR DELETE` | `INSERT`, `UPDATE`, `DELETE` |
| `counters` | `trg_outbox_counters` | `AFTER INSERT OR UPDATE OR DELETE` | `INSERT`, `UPDATE`, `DELETE` |
| `departments` | `trg_outbox_departments` | `AFTER INSERT OR UPDATE OR DELETE` | `INSERT`, `UPDATE`, `DELETE` |
| `dispensers` | `trg_outbox_dispensers` | `AFTER INSERT OR UPDATE OR DELETE` | `INSERT`, `UPDATE`, `DELETE` |
| `displays` | `trg_outbox_displays` | `AFTER INSERT OR UPDATE OR DELETE` | `INSERT`, `UPDATE`, `DELETE` |
| `users` | `trg_outbox_users` | `AFTER INSERT OR UPDATE OR DELETE` | `INSERT`, `UPDATE`, `DELETE` |
| `system_settings` | `trg_outbox_system_settings` | `AFTER INSERT OR UPDATE OR DELETE` | `INSERT`, `UPDATE`, `DELETE` |
| `activities` | `trg_outbox_activities` | `AFTER INSERT` | `INSERT` |

### 2.2. Transaction Boundary Guarantee
Because `fn_capture_sync_outbox()` is an `AFTER` trigger running inside the local caller's database transaction:
- The business write (e.g. ticket claim inside `fn_call_next_ticket`) and the insertion into `sync_outbox` execute within the **same atomic transaction**.
- If the ticket claim rolls back due to a constraint or conflict, the outbox record is automatically rolled back.
- If outbox insertion fails, the entire business operation aborts.

---

## 3. Worker Processing, Ordering & Dependency Resolution

### 3.1. Fetching Pending Outbox Entries (`getPendingOutbox`)
The worker fetches pending entries using `localDAL.getPendingOutbox(limit = 50)`:
```sql
SELECT o.* FROM sync_outbox o
WHERE o.synced_at IS NULL
  AND (o.status IS NULL OR o.status != 'blocked')
  AND (o.next_retry_at IS NULL OR o.next_retry_at <= NOW())
  AND NOT EXISTS (
    SELECT 1 FROM sync_outbox earlier
    WHERE earlier.entity_type = o.entity_type
      AND earlier.entity_id = o.entity_id
      AND earlier.id < o.id
      AND earlier.synced_at IS NULL
      AND (earlier.status = 'blocked' OR (earlier.next_retry_at IS NOT NULL AND earlier.next_retry_at > NOW()))
  )
ORDER BY o.id ASC
LIMIT $1;
```
**Per-Entity Head-of-Line Blocking**: If an earlier mutation for a specific entity (e.g., Ticket `UUID-1`) fails and enters exponential backoff or becomes blocked, subsequent mutations for *that same ticket* are withheld to prevent out-of-order application. Unrelated entities (e.g., Ticket `UUID-2` or Counter `UUID-3`) continue synchronizing unimpeded.

### 3.2. Foreign-Key Dependency Ranking
Within each fetched batch, entries are reordered in memory before transmission to respect remote foreign key hierarchies:
```javascript
const DEPENDENCY_RANK = {
  hospitals: 1,
  system_settings: 2,
  roles: 3,
  departments: 4,
  counters: 5,
  dispensers: 6,
  displays: 7,
  users: 8,
  patients: 9,
  tickets: 10,
  activities: 11
};
```
- For `INSERT` / `UPDATE`: Lower rank (parents like `departments`) synced before higher rank (children like `tickets`).
- For `DELETE`: Higher rank (children) deleted before lower rank (parents).

### 3.3. Circular Reference Deferral (`counters.current_ticket_id`)
To prevent deadlock and FK violations between `counters` (which references `current_ticket_id`) and `tickets` (which references `assigned_counter_id`):
1. In Phase 1, `counters.current_ticket_id` is stripped and set to `null` on initial upsert.
2. In Phase 2 (after tickets in the batch have been safely upserted), deferred counter links are executed via a second update (`supabaseClient.from('counters').update({ current_ticket_id: link.ticketId })`).

### 3.4. Superseding Optimization (`isOutboxEventSuperseded`)
Before sending an outbox event, `SyncService` verifies whether a newer event for the same entity has already synced or is pending in the same batch:
- If a newer event has already synced, the intermediate event is marked skipped/synced without wasting cloud bandwidth.
- If the current event is an `UPDATE` and a newer `UPDATE` or `DELETE` is pending for the same entity, the intermediate `UPDATE` is discarded.

---

## 4. Retry Mechanisms & Backoff Calculations

### 4.1. Bounded Exponential Backoff with Jitter
When an item sync fails, `localDAL.markOutboxFailed(id, errorMsg)` updates the outbox row:
```sql
UPDATE sync_outbox
SET sync_attempts = sync_attempts + 1,
    last_sync_error = $1,
    last_sync_attempt_at = NOW(),
    next_retry_at = NOW() + (LEAST(300, FLOOR(POWER(2, LEAST(sync_attempts + 1, 8)) * (1.0 + random() * 0.25))) || ' seconds')::INTERVAL,
    status = CASE WHEN sync_attempts + 1 >= 10 THEN 'blocked' ELSE 'pending' END
WHERE id = $2;
```
- **Base Backoff**: $2^{\text{attempts}}$ seconds.
- **Randomized Jitter**: Multiplied by $(1.0 + 0.25 \times \text{random}())$ to avoid stampeding herds.
- **Upper Ceiling**: Capped at `LEAST(300, ...)` = 5 minutes (300 seconds).
- **Poison Pill Quarantine**: After 10 consecutive failures (`sync_attempts >= 10`), status is marked `'blocked'`, preventing further retries until manual administrative intervention.

---

## 5. Idempotency Implementation

### 5.1. Ticket Generation Idempotency
- **Client Request ID**: Dispenser kiosks generate a client UUID (`request_id`) per print attempt.
- **Database Lock**: `fn_generate_ticket` calls `PERFORM pg_advisory_xact_lock(hashtext('ticket_issuance_' || p_request_id::text))`.
- **Duplicate Check**:
  ```sql
  SELECT * INTO v_existing_ticket FROM tickets WHERE request_id = p_request_id;
  IF FOUND THEN
      -- If parameters match, return existing ticket row idempotently
      -- If parameters conflict, raise SQLSTATE 23505 conflict exception
      RETURN v_existing_ticket;
  END IF;
  ```
- **Unique Constraint**: `idx_tickets_request_id UNIQUE (request_id) WHERE request_id IS NOT NULL`.
- **Client Recovery Route**: `GET /api/tickets/recovery/:requestId` enables kiosks to retrieve an issued ticket if the HTTP connection dropped before receipt confirmation.

### 5.2. Ticket Reset Idempotency
- **Table**: `ticket_reset_idempotency` keys on `request_id TEXT PRIMARY KEY`.
- `localDAL.resetAllTickets` locks `ticket_reset_idempotency` with `FOR UPDATE`. If an identical request was already completed, it returns the cached completion payload immediately without re-executing.

### 5.3. Sequence Reset Idempotency
- **Table**: `qms_sequence_reset_requests` keys on `id UUID PRIMARY KEY`.
- `SequenceResetService.reset` checks `qms_sequence_reset_requests`. If already recorded, returns the previous result with `{ replayed: true }`.

### 5.4. Cloud Destination Idempotency
- `syncService.js` pushes to Supabase using `.upsert(cleaned, { onConflict: 'id' })`.
- Because primary keys (`id UUID`) are stable immutable UUIDs generated by the branch PostgreSQL database, duplicate uploads of the same record cleanly update existing rows rather than creating duplicate records.

---

## 6. Device Heartbeats & Presence Tracking

### 6.1. Counter Desks
- **Transport**: Socket.IO event `"counter-heartbeat"` and route `POST /api/counters/:id/status`.
- **In-Memory Tracking**:
  - `counterPresenceMap = new Map()` (`socketId -> { counterId, canonicalId, counterNumber, lastHeartbeat }`).
  - `counterDisconnectTimers = new Map()` (`counterId -> timerHandle`).
- **Offline Grace Period**: `COUNTER_OFFLINE_GRACE_SECONDS = 45`.
  - When the operator's socket disconnects, the server waits 45 seconds.
  - If no socket reconnects for that desk, the server updates PostgreSQL: `UPDATE counters SET status = 'offline' WHERE id = targetId`.
  - Emits real-time event `counter-offline` to dashboard and waiting displays.
- **Database Column**: `counters.last_activity TIMESTAMPTZ` is updated on every ticket state transition and status change.

### 6.2. Ticket Dispensers
- **Transport**: Socket.IO event `"dispenser-heartbeat"` with payload `{ isPrintingCapable, clientType, printerName }`.
- **In-Memory Tracking**: `dispenserPresenceMap = new Map()`.
- **Database Column**: `dispensers.last_ping TIMESTAMPTZ` updated during heartbeat and ticket generation.

### 6.3. Waiting Displays
- **Transport**: Socket.IO event `"display-heartbeat"`.
- **In-Memory Tracking**: `displayPresenceMap = new Map()`.
- **Database Column**: `displays.last_ping TIMESTAMPTZ` and `displays.last_updated TIMESTAMPTZ`.

### 6.4. Authenticated Fleet Workstations
- **Transport**: HTTP POST `/api/workstations/heartbeat` in `backend/routes/workstations.js`.
- **Database Columns**: `registered_workstations.last_heartbeat_at TIMESTAMPTZ` and `last_seen_at TIMESTAMPTZ`.
- **Fleet Update**: Emits Socket.IO `fleet-updated` with `{ action: 'heartbeat', deviceId }`.

---

## 7. Electron IPC Handlers Analysis

A critical finding of this audit is that **Electron IPC handlers are NOT part of the ticket workflow or synchronization pipeline**. 

In `main.js`, `ipcMain.handle` is strictly scoped to local desktop OS hardware integration:
- Application lifecycle: `get-launch-session-id`, `exit-app`, `relaunch-app`
- App runtime configuration: `get-app-config`, `save-app-config`, `reset-app-config`
- LAN discovery: `get-network-interfaces`, `discover-qms-servers`, `test-server-connection`
- Backup management: `open-backup-folder`, `select-backup-folder`
- Setup security: `get-setup-token`, `get-setup-token-status`
- Hardware thermal printing: `get-local-printers`, `print-local-receipt` (invokes bundled SumatraPDF or silent Chromium print)
- Kiosk window: `open-kiosk-window`, `open-in-browser`

All business queue operations, state machines, and synchronization routines execute entirely within the Express HTTP backend and PostgreSQL database.

---

## 8. Failure Modes & Edge Case Resilience

| Scenario | Local Branch Behavior | Sync Impact | Recovery Mechanism |
|---|---|---|---|
| **Internet Outage** | 100% operational. Queue continues issuing, calling, and serving tickets locally. | `syncService` marks `_isOnline = false`. `sync_outbox` accumulates rows with `synced_at = NULL`. | When connectivity probe succeeds, `SyncService` drains accumulated outbox in FIFO dependency order. |
| **Branch Power Loss / Crash** | PostgreSQL WAL recovers uncorrupted state. Incomplete transactions rolled back cleanly. | In-flight HTTP sync aborted. Incomplete outbox rows retain `synced_at = NULL`. | On restart, `SyncService.start()` immediately checks connectivity and resumes pending outbox. |
| **Supabase Cloud Unavailable (HTTP 5xx)** | Local branch operations unaffected. Kiosks and counters operate with zero latency. | Outbox failures trigger exponential backoff up to 300s with jitter. | Health probe polls `/rest/v1/` every 10s. Resumes automatically once cloud returns. |
| **Poison Pill / Invalid Cloud Constraint** | Local operations unaffected. | Single invalid record fails 10 times and transitions to `status = 'blocked'`. | Blocked row is quarantined. Outbox query skips blocked item, allowing subsequent items to sync. |
| **Stale Ticket Sync Post-Reset** | Local tickets deleted or reset according to operation. | Cloud reset boundary recorded in `branch_reset_boundaries`. | Cloud trigger `trg_enforce_ticket_reset_boundary` rejects stale tickets created prior to reset boundary. |
