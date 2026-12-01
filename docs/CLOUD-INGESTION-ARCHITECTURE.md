# Cloud Ingestion Architecture: Secure Multi-Branch Synchronization

**Document Version**: 1.0.0  
**Phase**: Phase 02 — Secure Multi-Branch Synchronization  
**Target Systems**: Hospital-QMS Local Branch Installations & QMS Head Office Cloud Portal  
**Date**: November 2026  
**Status**: Authoritative Architectural Standard  

---

## 1. Executive Summary & Architectural Principles

Centralizing queue management across distributed, mission-critical healthcare branches requires reconciling two conflicting requirements:
1. **Local Operational Survivability**: The hospital branch must continue issuing tickets, calling patients, operating counters, and printing receipts even when offline, with zero latency dependency on cloud infrastructure.
2. **Centralized Governance & Analytics**: Head Office requires low-latency, tamper-evident operational visibility into queue volume, wait times, service durations, operator throughput, and counter statuses across all branches.

To achieve this without compromising security or patient confidentiality, Phase 02 establishes the **Cloud Ingestion Architecture** governed by six inviolable principles:

- **Canonical Event Sourcing (Not Table Replication)**: Branch databases do not dump or replicate internal relational tables. Instead, business transitions are published as strongly-typed, immutable domain events inside the local transactional boundary.
- **Append-Only Immutability**: The cloud maintains an append-only event journal (`ingested_events`). No update or deletion is permitted on historical events; corrective actions are modeled as subsequent compensating events.
- **Strict PII Minimization**: Direct patient identifiers (`patient_name`, `phone`, `cnic`, `email`) and local secrets (`password`, `device_token`, `view_token`) are strictly prohibited from leaving the local perimeter. The cloud ingestion gateway rejects any payload containing restricted attributes.
- **Decoupled Installation Identities**: Branch nodes never receive the cloud `service_role` key. Each physical branch server is provisioned with an independent, revocable installation credential (`inst_live_...`), authenticated independently of event payload content.
- **Idempotency with Two-Way Acknowledgments**: Network retries and disconnections are expected. Events are deduplicated on their immutable `event_id` (UUID). The cloud acknowledges accepted event IDs, allowing the branch outbox to safely mark them delivered.
- **Aggregate Sequence Validation**: Event order is enforced per aggregate (`ticket`, `counter`) using an incrementing sequence number, guaranteeing that delayed or out-of-order network arrivals never overwrite newer operational state.

---

## 2. End-to-End System Architecture

```mermaid
flowchart TD
    subgraph Branch["Local Hospital Branch Network"]
        direction TB
        Operator["Operator Action\n(Call / Serve / Complete)"]
        LocalDB[("Local PostgreSQL\nAuthoritative OLTP")]
        Trigger["fn_capture_sync_outbox()\n(Same DB Transaction)"]
        Outbox[("sync_outbox Table\nFIFO Queue")]
        Publisher["Branch Sync Worker\n(Node.js Background Daemon)"]
        DPAPI["Windows DPAPI Vault\n(inst_live_... Key)"]

        Operator -->|Write Path| LocalDB
        LocalDB -->|Trigger AFTER INSERT/UPDATE| Trigger
        Trigger -->|Atomic Commit| Outbox
        Publisher -->|Read Undelivered FIFO| Outbox
        DPAPI -->|Secure Key Injection| Publisher
    end

    subgraph Transport["Encrypted Transport (TLS 1.3)"]
        Publisher -->|POST /functions/v1/branch-sync-ingest\nHeaders: x-branch-key\nBody: Batch JSON| EdgeFunction["Supabase Edge Function\n(branch-sync-ingest)"]
    end

    subgraph CloudPortal["Head Office Portal Cloud"]
        direction TB
        AuthCheck{"Verify Key Hash\n& Status = active"}
        SpoofCheck{"Match branch_id\nwith Installation"}
        PIICheck{"Scan Payload\nfor PII / Secrets"}
        DBRPC["RPC: ingest_branch_event_batch\n(SECURITY DEFINER)"]
        EventJournal[("public.ingested_events\n(Append-Only / Immutable)")]
        CountersProj[("public.branch_current_counters\n(Operational Read Model)")]
        TicketsProj[("public.branch_current_tickets\n(Live Queue Read Model)")]
        DailySummary[("public.branch_daily_summaries\n(Aggregated Analytics)")]

        EdgeFunction --> AuthCheck
        AuthCheck -- Invalid --> Return401["Return 401 Unauthorized"]
        AuthCheck -- Valid --> SpoofCheck
        SpoofCheck -- Mismatch --> Return403["Return 403 Forbidden"]
        SpoofCheck -- Match --> PIICheck
        PIICheck -- Found PII --> Return422["Return 422 Unprocessable"]
        PIICheck -- Clean --> DBRPC

        DBRPC -->|1. Idempotent Insert| EventJournal
        DBRPC -->|2. Seq Check >= Current| CountersProj
        DBRPC -->|3. Seq Check >= Current| TicketsProj
        DBRPC -->|4. Daily Aggregation| DailySummary
        DBRPC -->|5. Return Accepted IDs| EdgeFunction
    end

    EdgeFunction -->|JSON Response:\naccepted_ids: [uuid1, uuid2]| Publisher
    Publisher -->|UPDATE sync_outbox\nSET status='synced'| Outbox
```

---

## 3. Canonical Domain Event Envelope

Every event dispatched to the Head Office Portal strictly conforms to the following schema:

```json
{
  "event_id": "8f3b2e1a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
  "branch_id": "11111111-1111-4111-8111-111111111111",
  "installation_id": "a0000000-0000-0000-0000-000000000001",
  "aggregate_type": "ticket",
  "aggregate_id": "7d2c3b4a-5e6f-7a8b-9c0d-1e2f3a4b5c6d",
  "aggregate_sequence": 2,
  "event_type": "ticket.called",
  "schema_version": "1.0.0",
  "occurred_at": "2026-11-20T10:35:12.450Z",
  "actor": {
    "type": "user",
    "id": "e4b2c1a0-9f8e-7d6c-5b4a-3f2e1d0c9b8a",
    "username": "dr_ahmed"
  },
  "payload": {
    "ticket_id": "7d2c3b4a-5e6f-7a8b-9c0d-1e2f3a4b5c6d",
    "ticket_number": "A001",
    "counter_id": "55555555-5555-5555-5555-555555555555",
    "counter_number": 3,
    "call_count": 1,
    "called_at": "2026-11-20T10:35:12.450Z"
  },
  "metadata": {
    "client_request_id": "req_88f2a1b9",
    "timezone": "Asia/Karachi"
  }
}
```

### Envelope Attribute Definitions

| Field | Type | Description |
|---|---|---|
| `event_id` | UUID | Globally unique identifier generated at event origin; primary key for deduplication. |
| `branch_id` | UUID | Identifier of the branch hospital registered in Head Office Portal. |
| `installation_id` | UUID | Identifier of the specific branch physical server instance. |
| `aggregate_type` | String | Aggregate category: `'ticket'`, `'counter'`, `'department'`, `'dispenser'`, `'sequence_reset'`, `'branch_sync'`. |
| `aggregate_id` | UUID | Primary entity ID (e.g., `tickets.id` or `counters.id`). |
| `aggregate_sequence` | BigInt | Monotonically increasing sequence number for this specific aggregate instance (starts at 1). |
| `event_type` | String | Dot-notated domain event name (e.g., `'ticket.created'`, `'ticket.called'`). |
| `schema_version` | String | Semantic version of the event schema (e.g., `'1.0.0'`). |
| `occurred_at` | Timestamp (ISO 8601) | Authoritative timestamp from local branch PostgreSQL transaction commit. |
| `actor` | JSONB | Identification of the trigger: operator username, kiosk dispenser ID, or system process. |
| `payload` | JSONB | Event-specific data attributes strictly free of personal identifiers. |
| `metadata` | JSONB | Operational context: network request IDs, client IP, local timezone. |

---

## 4. Supported Event Types & Payload Schemas

### 4.1. Ticket Aggregate (`aggregate_type: 'ticket'`)

| Event Type | Sequence | Business Operation | Allowed Previous States | Payload Attributes |
|---|---|---|---|---|
| `ticket.created` | 1 | Ticket issued at dispenser/kiosk | None | `ticket_id`, `ticket_number`, `department_id`, `dispenser_id`, `priority`, `priority_score`, `estimated_wait_time`, `issued_at` |
| `ticket.called` | ≥ 2 | Operator calls ticket to counter | `waiting` | `ticket_id`, `ticket_number`, `counter_id`, `counter_number`, `call_count`, `called_at` |
| `ticket.recalled` | ≥ 3 | Operator repeats announcement | `called` | `ticket_id`, `ticket_number`, `counter_id`, `counter_number`, `call_count`, `recalled_at` |
| `ticket.serving` | ≥ 3 | Operator starts consultation | `called` | `ticket_id`, `counter_id`, `served_at` |
| `ticket.completed` | ≥ 3 | Consultation finished | `called`, `serving` | `ticket_id`, `counter_id`, `completed_at`, `wait_duration_seconds`, `service_duration_seconds`, `is_auto_completed` |
| `ticket.skipped` | ≥ 3 | Patient absent on call | `called`, `serving` | `ticket_id`, `counter_id`, `skipped_at` |
| `ticket.held` | ≥ 3 | Service paused (e.g. lab test) | `serving`, `called` | `ticket_id`, `counter_id`, `hold_reason`, `held_at` |
| `ticket.resumed` | ≥ 4 | Resumed from hold | `held` | `ticket_id`, `counter_id`, `resumed_at` |
| `ticket.transferred` | ≥ 3 | Sent to another department | `serving`, `called` | `ticket_id`, `from_department_id`, `to_department_id`, `from_counter_id`, `transfer_reason`, `transferred_at` |
| `ticket.cleared_pending` | ≥ 2 | Emergency / end-of-day sweep | `waiting`, `called`, `held` | `ticket_id`, `cleared_reason`, `cleared_at` |

### 4.2. Counter Aggregate (`aggregate_type: 'counter'`)

| Event Type | Trigger | Payload Attributes |
|---|---|---|
| `counter.status_changed` | Operator logs in / changes status | `counter_id`, `counter_number`, `status` (`online`, `offline`, `paused`, `serving`), `operator_username`, `department_id` |
| `counter.heartbeat` | Background periodic telemetry (1-5 min) | `counter_id`, `counter_number`, `status`, `last_active_at`, `current_ticket_id` |
| `counter.department_assigned` | Counter assigned to new service/dept | `counter_id`, `department_id`, `effective_at` |

### 4.3. Sequence Reset Aggregate (`aggregate_type: 'sequence_reset'`)

| Event Type | Trigger | Payload Attributes |
|---|---|---|
| `sequence.reset` | Midnight auto-reset or manual reset | `department_id`, `department_code`, `previous_sequence`, `new_sequence`, `reset_reason`, `reset_by` |
| `sequence.global_reset` | Full branch reset across all queues | `branch_id`, `affected_departments_count`, `reset_reason`, `reset_by` |

---

## 5. Security & Ingestion Pipeline Validation

### 5.1. Authentication Gateway (`x-branch-key`)
When a batch arrives at `POST /functions/v1/branch-sync-ingest`:
1. **Extraction**: The Edge Function extracts `x-branch-key` from headers.
2. **Cryptographic Hashing**: The key is hashed using SHA-256 (`crypto.subtle.digest`).
3. **Database Lookup**: The database checks `public.branch_installations` where `api_key_hash = computed_hash`.
4. **State Verification**: The installation record must have `status = 'active'`. If status is `'suspended'` or `'revoked'`, the request is rejected with HTTP 401/403.
5. **Decoupled Identity**: The caller never passes raw SQL, table names, or service keys.

### 5.2. Cross-Branch Spoofing Prevention
A compromised or misconfigured branch node must never be permitted to submit events attributed to another branch:
```typescript
if (event.branch_id !== installation.branch_id) {
  return reply(403, { 
    error: `Cross-branch spoofing rejected: Installation belongs to branch ${installation.branch_id}, but event declared branch ${event.branch_id}` 
  });
}
```

### 5.3. PII & Secret Quarantine Gate
The ingestion gateway enforces defense-in-depth sanitization:
1. Every event payload and metadata dictionary is recursively inspected.
2. If any restricted key is detected, the **entire batch is rejected** with HTTP 422:
   - Restricted Personal Keys: `patient_name`, `name`, `patient_phone`, `phone`, `cnic`, `national_id`, `email`, `date_of_birth`
   - Restricted Secret Keys: `password`, `encrypted_password`, `device_token`, `device_login_token`, `view_token`, `session_token`, `secret`

---

## 6. Idempotency, Sequence Validation, & Read Projections

### 6.1. Idempotent Ingestion Pattern
Network issues often cause branch retry attempts where events were already committed to the cloud.
```sql
insert into public.ingested_events (
  event_id, branch_id, installation_id, aggregate_type, aggregate_id,
  aggregate_sequence, event_type, schema_version, occurred_at, actor, payload, metadata
) values (
  v_event_id, v_branch_id, p_installation_id, v_aggregate_type, v_aggregate_id,
  v_aggregate_sequence, v_event_type, v_schema_version, v_occurred_at, v_actor, v_payload, v_metadata
)
on conflict (event_id) do nothing;
```
If an event is a duplicate (`NOT FOUND` on insert due to existing PK), it is counted as a duplicate, but its `event_id` is **still returned in `accepted_ids`**. This ensures the branch outbox worker receives an acknowledgment and does not get stuck retrying infinitely.

### 6.2. Aggregate Sequence Enforcement on Projections
Operational projections (`branch_current_counters`, `branch_current_tickets`) reflect the current state of active entities.
To prevent out-of-order delivery from corrupting live dashboards:
```sql
update public.branch_current_tickets
set
  status = v_new_status,
  aggregate_sequence = v_aggregate_sequence,
  updated_at = now()
where branch_id = v_branch_id
  and ticket_id = v_aggregate_id
  and aggregate_sequence < v_aggregate_sequence;
```
If an event arrives with `aggregate_sequence <= current_aggregate_sequence`, it is stored in `ingested_events` (for complete historical auditability), but the live projection is **not regressed**.

---

## 7. Operational Read Models & Analytics

### `public.branch_current_counters`
Tracks real-time desk/operator availability:
- `branch_id`, `counter_id` (PK)
- `counter_number`, `counter_name`, `department_id`, `operator_username`
- `status` (`online`, `serving`, `paused`, `offline`)
- `current_ticket_id`, `current_ticket_number`
- `last_seen_at`, `aggregate_sequence`, `updated_at`

### `public.branch_current_tickets`
Maintains live in-flight queues for Head Office monitoring:
- `branch_id`, `ticket_id` (PK)
- `ticket_number`, `department_id`, `counter_id`
- `status` (`waiting`, `called`, `serving`, `completed`, `skipped`, `held`, `transferred`, `pending`)
- `priority`, `call_count`, `issued_at`, `called_at`, `served_at`, `completed_at`
- `aggregate_sequence`, `updated_at`

### `public.branch_daily_summaries`
Maintains pre-aggregated hourly/daily analytics:
- `branch_id`, `date` (PK)
- `total_tickets_issued`, `total_tickets_served`, `total_tickets_completed`, `total_tickets_skipped`, `total_tickets_held`
- `avg_wait_duration_seconds`, `avg_service_duration_seconds`
- `last_event_at`, `updated_at`

---

## 8. Two-Way Delivery & Acknowledgment Contract

1. **Batch Fetch**: Branch sync worker selects up to 50 undelivered rows from `sync_outbox` where `status = 'pending'` ordered by `id ASC` (strict FIFO).
2. **Payload Envelope**: The worker maps local rows to canonical domain events.
3. **Dispatch**: POSTs batch to `/functions/v1/branch-sync-ingest` with `x-branch-key`.
4. **Cloud Response**: Cloud responds with HTTP 200:
   ```json
   {
     "success": true,
     "accepted_count": 50,
     "duplicate_count": 0,
     "accepted_ids": ["8f3b2e1a-...", "..."],
     "server_time": "2026-11-20T10:35:15.100Z"
   }
   ```
5. **Local Commitment**: Branch executes:
   ```sql
   UPDATE sync_outbox
   SET status = 'synced', synced_at = now()
   WHERE operation_id = ANY(ARRAY['8f3b2e1a-...'::uuid, ...]);
   ```
6. **Network Failure / Offline Behavior**:
   - If HTTP connection fails (offline, DNS failure, 5xx), the batch remains `'pending'`.
   - The worker backs off exponentially (1s, 2s, 4s, 8s, up to 60s max).
   - Local clinic operations continue uninterrupted. When the internet connection resumes, the worker drains the queue in strict FIFO order without gaps.
