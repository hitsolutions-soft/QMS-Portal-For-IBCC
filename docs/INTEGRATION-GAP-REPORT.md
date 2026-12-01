# Integration Gap Report: Hospital-QMS Branch vs. Head Office Sync Contract

**Document Purpose**: Detailed engineering gap analysis evaluating the existing Hospital-QMS branch implementation against the requirements defined in `docs/BRANCH-SYNC-CONTRACT.md`.  
**Source Path**: `<BRANCH_QMS_REPO>/backend/`  
**Target Ingestion Target**: `QMS Head Office Portal`  
**Audit Date**: November 2026  
**Operating Mode**: READ-ONLY Technical Audit  

---

## 1. Compliance Matrix Overview

| Requirement from `BRANCH-SYNC-CONTRACT.md` | Status | Implementation in Branch | Missing / Gap / Action Required |
|---|---|---|---|
| **Same-Transaction Outbox Write** | **Compliant** | `fn_capture_sync_outbox()` trigger runs inside the same PostgreSQL transaction as business writes. | None. Fully verified in migration `007_sync_outbox.sql`. |
| **Immutable Event UUID** | **Compliant** | `sync_outbox.operation_id` generated via `gen_random_uuid()` with unique constraint. | None. |
| **Branch & Installation Identity** | **Partial** | `system_settings.branch_uuid` stored durably. `head_office_config.branch_uuid` exists. | `sync_outbox` table lacks explicit `installation_id` and `branch_id` columns; currently relies on payload JSON. |
| **Aggregate Type & Aggregate ID** | **Compliant** | `sync_outbox.entity_type` (table name) and `sync_outbox.entity_id` (UUID PK). | None. |
| **Domain Event Types vs. CRUD Ops** | **Gap** | `sync_outbox.operation` stores raw CRUD verbs (`INSERT`, `UPDATE`, `DELETE`). | Must map database mutations to semantic domain events (e.g. `ticket.called`, `ticket.completed`) for cloud ingestion. |
| **Schema Versioning** | **Missing** | `sync_outbox` lacks a `schema_version` column. | Add `schema_version` (e.g. `'1.0.0'`) to outbox events. |
| **Occurred-At Timestamp** | **Compliant** | `sync_outbox.created_at` timestamp with timezone. | None. |
| **Independent Installation Auth** | **Partial** | `HeadOfficeClient` uses `branchApiKey`. `SyncService` uses Supabase service role key directly in branch `.env`. | Direct cloud service-role key sharing must be replaced with scoped branch installation tokens. |
| **Two-Way Delivery Acknowledgment** | **Partial** | Branch marks `synced_at = NOW()` after successful HTTP response. | Requires cloud ingestion endpoint returning explicit array of accepted `event_id`s. |
| **Idempotent Ingestion & Retries** | **Compliant** | Bounded exponential backoff (up to 300s) with jitter; upsert on conflict in cloud. | None. |
| **Out-of-Order Aggregate Sequencing** | **Partial** | Handled locally via `getPendingOutbox` FIFO and `isOutboxEventSuperseded`. | Lacks an explicit `aggregate_sequence` / monotonic revision number in outbound payload. |
| **Auditable Tombstones on Deletion** | **Compliant** | Counters, dispensers, displays use `is_deleted = TRUE`. Pending clear uses `queue_closed_at`. | Legacy global reset (`resetAllTickets`) uses hard `DELETE FROM tickets`, guarded by reset boundary. |
| **Offline Autonomous Operation** | **Compliant** | Local PostgreSQL is 100% authoritative. Outbox accumulates rows during disconnects and drains automatically. | None. |
| **Ticket Created Event** | **Compliant** | `fn_generate_ticket` (migrations `003`, `014`, `020`). | Map `INSERT tickets` to `ticket.created`. |
| **Ticket Transition Events (9 States)** | **Compliant** | Full state transition functions in migrations `003`, `020`, `021`, `031`, `035`. | Map `UPDATE tickets` to specific lifecycle events based on `status`. |
| **Sequence Reset Event & Actor** | **Compliant** | `SequenceResetService` (migration `033`) logs `qms_sequence_reset_requests` + `activities`. | Map sequence reset to `queue.sequence_reset`. |
| **Counter Status & Heartbeat** | **Compliant** | Socket.IO `counter-heartbeat`, 45s disconnect grace period, `registered_workstations`. | Stream periodic status events instead of high-frequency raw socket pings. |
| **Department Assignment Changes** | **Compliant** | `PUT /api/counters/:id/department` updates DB and triggers outbox. | Map to `counter.department_assigned`. |
| **Display Heartbeat & Telemetry** | **Compliant** | `displays.last_ping`, `display-heartbeat` Socket.IO event. | Map to `display.heartbeat`. |
| **Feedback Dispenser Data Structures** | **Missing** | **No table, no route, no UI found in branch codebase.** | Feature does not exist in branch. Must be designed and implemented before sync. |
| **QR Public Tracking Projection** | **Missing** | **No public tracking token or route exists.** Existing QR codes are for LAN device pairing. | Must implement opaque public tracking tokens on ticket generation before cloud exposure. |
| **Personal Information Minimization** | **Compliant** | `syncService.js` whitelists columns; strips `patient_name`, `patient_phone`, passwords. | Formalize cloud ingestion rejection of unauthorized PII. |

---

## 2. In-Depth Gap Analysis by Architectural Category

### 2.1. Domain Events vs. Raw Table Replication
- **Current Branch Behavior**:
  `fn_capture_sync_outbox()` captures raw relational table operations:
  `entity_type = 'tickets'`, `operation = 'UPDATE'`, `payload = { full row JSON }`.
- **Contract Requirement**:
  Cloud ingestion must receive domain business events:
  `event_type = 'ticket.called'`, `event_type = 'ticket.completed'`, etc.
- **Architectural Gap**:
  If the cloud ingests raw `UPDATE` operations, the cloud database must replicate all internal branch columns, and the cloud cannot easily discern *which* business transition took place without computing row diffs.
- **Remediation Specification**:
  The branch outbox processor (or an updated outbox trigger) must emit the specific business event type (`ticket.created`, `ticket.called`, `ticket.serving`, `ticket.completed`, `ticket.skipped`, `ticket.held`, `ticket.resumed`, `ticket.transferred`, `ticket.cancelled`, `queue.pending_cleared`, `queue.sequence_reset`).

---

### 2.2. Authentication & Credential Distribution
- **Current Branch Behavior**:
  The branch currently maintains two sync paths:
  1. `SyncService` reads `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` from local `.env` and connects directly to Supabase via PostgREST.
  2. `HeadOfficeClient` connects to a Head Office URL using an opaque `branchApiKey` issued during a pairing handshake.
- **Contract Requirement**:
  "Cloud ingestion authenticates the installation independently of the payload."
- **Architectural Gap**:
  Distributing a full cloud `SUPABASE_SERVICE_ROLE_KEY` to branch edge installations is a severe security vulnerability. If a branch machine is compromised, the attacker possesses administrative rights to the entire cloud database across all branches.
- **Remediation Specification**:
  Deprecate direct PostgREST synchronization with service-role keys. Standardize on the Head Office ingestion gateway where each branch authenticates using a scoped installation token (JWT or API key) bound strictly to that `branch_id`.

---

### 2.3. Out-of-Order Resolution & Aggregate Versioning
- **Current Branch Behavior**:
  Branch ordering relies on the `sync_outbox.id` BIGSERIAL auto-increment counter and per-entity sequential execution in `localDAL.getPendingOutbox`.
- **Contract Requirement**:
  "Out-of-order events must be detected and resolved using aggregate sequence/version, not arrival time alone."
- **Architectural Gap**:
  If events arrive at the cloud gateway out of order (e.g. over multiple HTTP connections or following network retries), the cloud cannot determine the true sequence of ticket states solely from arrival timestamp, because network jitter can invert arrival order.
- **Remediation Specification**:
  Add an `aggregate_sequence` (or monotonic revision counter) to the event payload. For a ticket, this sequence increments on each state transition:
  - Sequence 1: `ticket.created`
  - Sequence 2: `ticket.called`
  - Sequence 3: `ticket.serving`
  - Sequence 4: `ticket.completed`
  The cloud projection updates the aggregate only if `event.aggregate_sequence > current.aggregate_sequence`.

---

### 2.4. Missing Features: Feedback & QR Public Tracking

#### Gap 1: Feedback Dispenser Data Structures
- **Current Codebase Audit**:
  Search for `feedback` across all branch backend routes, models, services, migrations, and frontend components revealed:
  - Zero database tables for patient feedback (no `feedback`, `ratings`, `questionnaires`).
  - Zero API endpoints for feedback submission.
  - The word "feedback" appears only in UI context (e.g., toast banners, connection test feedback).
- **Remediation Specification**:
  Before cloud synchronization of feedback can occur, the branch project must implement:
  1. Migration creating table `patient_feedback` (`id UUID PK`, `ticket_id UUID`, `department_id UUID`, `language TEXT`, `rating INT CHECK (1..5)`, `responses JSONB`, `created_at TIMESTAMPTZ`).
  2. Dispenser / kiosk UI for collecting feedback.
  3. Outbox event `feedback.submitted`.

#### Gap 2: QR Public Tracking Implementation
- **Current Codebase Audit**:
  Search for `qr` across the branch codebase revealed:
  - QR codes exist in `frontend/src/components/ConnectionCenter.js`, `CounterManagement.js`, and `DispenserManagement.js`.
  - These QR codes encode **LAN URLs** to allow mobile devices and tablets to open operator desk login or kiosk printing pages on the local Wi-Fi.
  - There is **no public queue tracking mechanism**. No tracking tokens are assigned to tickets, and no tracking status projection endpoint exists.
- **Remediation Specification**:
  1. Add an opaque tracking token column: `ALTER TABLE tickets ADD COLUMN tracking_token TEXT UNIQUE;`.
  2. Populate `tracking_token` with 128-bit cryptographically secure random hex on issuance.
  3. Print a QR code on the physical receipt pointing to `https://portal.headoffice.com/track/{tracking_token}`.
  4. Project tracking status to cloud without exposing internal PostgreSQL IDs or patient PII.

---

## 3. Responsible Source Files & Migration Directory

| Functional Operation | Authoritative Source Files | Database Migrations |
|---|---|---|
| **Schema Definition & Constraints** | `backend/config/localDAL.js`, `backend/db/migrator.js` | `001_initial_schema.sql`, `002_indexes_constraints.sql`, `012_counter_management_hardening.sql`, `013_department_normalized_unique_constraints.sql`, `019_counter_number_soft_delete_unique.sql` |
| **Ticket Issuance & Idempotency** | `backend/routes/tickets.js`, `backend/services/printingService.js` | `003_triggers_functions.sql`, `006_idempotency.sql`, `014_ticket_sequence_formatting_beyond_999.sql`, `020_ticket_reset_and_maintenance.sql` |
| **Ticket State Machine Procedures** | `backend/routes/counters.js`, `backend/routes/tickets.js` | `003_triggers_functions.sql`, `020_ticket_reset_and_maintenance.sql`, `021_queue_maintenance_operations.sql`, `035_transfer_preserve_ticket_number.sql` |
| **Pending Queue Clearing** | `backend/routes/pendingQueue.js`, `backend/services/pendingQueueService.js` | `031_pending_queue_clear.sql` |
| **Sequence Restart (Non-destructive)**| `backend/routes/pendingQueue.js`, `backend/services/sequenceResetService.js` | `033_sequence_restart.sql` |
| **Legacy Global Ticket Reset** | `backend/routes/settings.js`, `backend/config/localDAL.js` | `020_ticket_reset_and_maintenance.sql`, `022_cloud_ticket_reset_boundary.sql`, `024_branch_identity_and_ingestion_safety.sql` |
| **Transactional Outbox Engine** | `backend/services/syncService.js`, `backend/config/localDAL.js` | `007_sync_outbox.sql`, `010_sync_outbox_backoff.sql` |
| **Head Office Metrics Client** | `backend/routes/headOffice.js`, `backend/services/headOfficeWorker.js`, `backend/services/headOfficeClient.js` | `015_head_office_connection.sql` |
| **Workstation Registration & Fleet** | `backend/routes/workstations.js`, `backend/config/localDAL.js` | `036_registered_workstations.sql` |
| **User Cloud Identity Mapping** | `backend/services/cloudUserIdentity.js` | `038_user_cloud_identity.sql` |
| **Desktop / Hardware Integration** | `main.js`, `preload.js`, `ipcSenderAuth.js` | N/A (Electron IPC layer) |

---

## 4. Remediation Roadmap Prior to Implementation

To achieve full compliance with `BRANCH-SYNC-CONTRACT.md` before cloud ingestion commences:

1. **Step 1: Outbox Event Formatter**
   Create an event translation layer in `backend/services/eventFormatter.js` that converts raw table rows from `sync_outbox` into standard domain events (`ticket.created`, `ticket.called`, `ticket.completed`, etc.) with the canonical envelope.
2. **Step 2: Deprecate Cloud Service-Role Key on Branch**
   Replace `SUPABASE_SERVICE_ROLE_KEY` in branch `.env` with a scoped branch installation token. Cloud ingestion must be performed via an HTTPS edge function / API gateway endpoint (e.g. `/api/v1/branch/events`) that verifies branch identity.
3. **Step 3: Implement Tracking Token Generation**
   Add a migration to generate an opaque `tracking_token` for each ticket on issuance, enabling patient QR status projection without exposing internal IDs.
4. **Step 4: Design Feedback Model**
   Before commissioning feedback sync, establish the database table and API routes in the branch project so the event schema matches cloud requirements.
