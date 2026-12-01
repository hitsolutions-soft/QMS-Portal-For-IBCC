# Branch Event Mapping: Specification for Cloud Ingestion

**Document Purpose**: Definitive event transformation contract mapping existing branch PostgreSQL operations to the domain event stream required by `BRANCH-SYNC-CONTRACT.md`.  
**Source Path**: `<BRANCH_QMS_REPO>/backend/`  
**Target Ingestion Target**: `QMS Head Office Portal`  
**Audit Date**: November 2026  
**Operating Mode**: READ-ONLY Technical Audit  

---

## 1. Domain Event Envelope Specification

As mandated by `BRANCH-SYNC-CONTRACT.md`, all synchronization from the branch to Head Office Portal must be published as immutable business domain events, not raw database table dumps.

### Canonical Cloud Event Structure
```json
{
  "event_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "branch_id": "a0000000-0000-0000-0000-000000000001",
  "installation_id": "inst_lahore_main_server_01",
  "aggregate_type": "ticket",
  "aggregate_id": "8f3b2e1a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
  "aggregate_sequence": 1,
  "event_type": "ticket.created",
  "schema_version": "1.0.0",
  "occurred_at": "2026-11-20T10:30:00.000Z",
  "actor": {
    "type": "branch_device",
    "id": "kiosk_dispenser_01",
    "username": "kiosk-01"
  },
  "payload": {},
  "metadata": {
    "client_request_id": "req_abc123",
    "timezone": "Asia/Karachi"
  }
}
```

---

## 2. Comprehensive Event Mapping Matrix

### 2.1. Ticket Lifecycle Events

#### Event: `ticket.created`
- **Business Trigger**: Kiosk or reception issues a new ticket.
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_generate_ticket` via `POST /api/tickets/generate`.
- **Actor Identity**: Device token/ID (`dispensers.id`) or authenticated staff (`users.id`).
- **Transaction Boundary**: `fn_generate_ticket` (includes department sequence increment, idempotency lock on `request_id`).
- **Existing Outbox Record**: `sync_outbox` captures `INSERT tickets`.
- **PII Handling**:
  - `patient_name`: **OMIT / REDACT**.
  - `patient_phone`: **OMIT / REDACT**.
  - `national_id`: **OMIT / REDACT**.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "ticket_number": "A001",
    "department_id": "uuid",
    "dispenser_id": "uuid",
    "priority": "normal",
    "priority_score": 10,
    "estimated_wait_time": 15,
    "issued_at": "2026-11-20T10:30:00.000Z"
  }
  ```

#### Event: `ticket.called`
- **Business Trigger**: Desk operator calls next patient.
- **Source Table & PK**: `tickets.id` (UUID), `counters.id` (UUID).
- **Authoritative Write Path**: `fn_call_next_ticket` via `POST /api/counters/:id/call-next`.
- **Actor Identity**: Authenticated operator (`users.username`).
- **Transaction Boundary**: `fn_call_next_ticket` (locks counter, selects ticket `FOR UPDATE SKIP LOCKED`).
- **Previous State**: `'waiting'`.
- **New State**: `'called'`.
- **Existing Outbox Record**: `sync_outbox` captures `UPDATE tickets`, `UPDATE counters`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "ticket_number": "A001",
    "counter_id": "uuid",
    "counter_number": 1,
    "call_count": 1,
    "called_at": "2026-11-20T10:35:12.000Z"
  }
  ```

#### Event: `ticket.recalled`
- **Business Trigger**: Desk operator re-announces the ticket currently at counter.
- **Source Table & PK**: `tickets.id` (UUID), `counters.id` (UUID).
- **Authoritative Write Path**: `fn_recall_ticket` via `POST /api/counters/:id/recall`.
- **Actor Identity**: Authenticated operator (`users.username`).
- **Transaction Boundary**: `fn_recall_ticket` (`FOR UPDATE` on counter).
- **State Change**: Remains `'called'`, `call_count` increments.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "ticket_number": "A001",
    "counter_id": "uuid",
    "counter_number": 1,
    "call_count": 2,
    "recalled_at": "2026-11-20T10:36:45.000Z"
  }
  ```

#### Event: `ticket.serving`
- **Business Trigger**: Operator starts serving patient.
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_serve_ticket` via `POST /api/counters/:id/serve`.
- **Actor Identity**: Authenticated operator (`users.username`).
- **Previous State**: `'called'`.
- **New State**: `'serving'`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "counter_id": "uuid",
    "served_at": "2026-11-20T10:37:00.000Z"
  }
  ```

#### Event: `ticket.completed`
- **Business Trigger**: Consultation/service concludes successfully (or auto-completed when next called).
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_complete_ticket` via `POST /api/counters/:id/complete` (or auto-complete inside `fn_call_next_ticket`).
- **Actor Identity**: Authenticated operator (`users.username`).
- **Previous State**: `'called'` or `'serving'`.
- **New State**: `'completed'`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "counter_id": "uuid",
    "completed_at": "2026-11-20T10:45:00.000Z",
    "wait_duration_seconds": 420,
    "service_duration_seconds": 480,
    "is_auto_completed": false
  }
  ```

#### Event: `ticket.skipped`
- **Business Trigger**: Patient absent when called.
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_skip_ticket` via `POST /api/counters/:id/skip`.
- **Actor Identity**: Authenticated operator (`users.username`).
- **Previous State**: `'called'` or `'serving'`.
- **New State**: `'skipped'`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "counter_id": "uuid",
    "skipped_at": "2026-11-20T10:40:00.000Z"
  }
  ```

#### Event: `ticket.held`
- **Business Trigger**: Service temporarily paused.
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_hold_ticket` via `POST /api/counters/:id/hold`.
- **Actor Identity**: Authenticated operator (`users.username`).
- **Previous State**: `'called'` or `'serving'`.
- **New State**: `'hold'`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "counter_id": "uuid",
    "hold_at": "2026-11-20T10:41:00.000Z"
  }
  ```

#### Event: `ticket.resumed`
- **Business Trigger**: Patient returns; ticket placed back into active queue.
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_resume_ticket` via `POST /api/tickets/:id/resume`.
- **Actor Identity**: Authenticated staff/operator (`users.username`).
- **Previous State**: `'hold'`.
- **New State**: `'waiting'`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "department_id": "uuid",
    "resumed_at": "2026-11-20T10:55:00.000Z"
  }
  ```

#### Event: `ticket.transferred`
- **Business Trigger**: Ticket routed to destination department.
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_transfer_ticket` via `POST /api/counters/:id/transfer`.
- **Actor Identity**: Authenticated operator (`users.username`).
- **Previous State**: `'called'` or `'serving'`.
- **New State**: Target department `'waiting'`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "ticket_number": "A001",
    "from_department_id": "uuid_dept_1",
    "to_department_id": "uuid_dept_2",
    "from_counter_id": "uuid_counter_1",
    "transferred_at": "2026-11-20T10:42:00.000Z"
  }
  ```

#### Event: `ticket.cancelled`
- **Business Trigger**: Ticket cancelled by operator.
- **Source Table & PK**: `tickets.id` (UUID).
- **Authoritative Write Path**: `fn_cancel_ticket` via `POST /api/counters/:id/cancel`.
- **Actor Identity**: Authenticated operator (`users.username`).
- **Previous State**: `'called'` or `'serving'`.
- **New State**: `'cancelled'`.
- **Cloud Event Payload**:
  ```json
  {
    "ticket_id": "uuid",
    "counter_id": "uuid",
    "cancelled_at": "2026-11-20T10:43:00.000Z"
  }
  ```

---

### 2.2. Queue Maintenance & Sequence Reset Events

#### Event: `queue.pending_cleared`
- **Business Trigger**: Administrator cancels unserved waiting tickets at shift/day close.
- **Source Table & PK**: `qms_pending_clear_requests.id` (UUID).
- **Authoritative Write Path**: `PendingQueueService.clear` via `POST /api/pending-queue/clear`.
- **Actor Identity**: Authenticated Administrator (`users.id`, `users.username`).
- **Transaction Boundary**: Exclusive table locks on `counters`, `departments`, `tickets` with `pg_advisory_xact_lock(hashtext('qms_queue_maintenance_lock'))`.
- **Cloud Event Payload**:
  ```json
  {
    "request_id": "uuid",
    "cleared_count": 42,
    "ticket_ids": ["uuid-1", "uuid-2"],
    "date_range": {
      "mode": "today",
      "startDate": "2026-11-20",
      "endDate": "2026-11-20"
    },
    "reason": "Closed without service",
    "cleared_at": "2026-11-20T18:00:00.000Z"
  }
  ```

#### Event: `queue.sequence_reset`
- **Business Trigger**: Administrator restarts department ticket sequence to `001`.
- **Source Table & PK**: `qms_sequence_reset_requests.id` (UUID).
- **Authoritative Write Path**: `SequenceResetService.reset` via `POST /api/pending-queue/sequence/reset`.
- **Actor Identity**: Authenticated Administrator (`users.id`, `users.username`).
- **Transaction Boundary**: Advisory lock `qms_queue_maintenance_lock`, table locks on `counters`, `departments`, `tickets`.
- **Affected Data**: `departments.current_sequence` set to `0`. Existing ticket rows are **preserved**.
- **Cloud Event Payload**:
  ```json
  {
    "request_id": "uuid",
    "reset_at": "2026-11-20T08:00:00.000Z",
    "departments": [
      {
        "department_id": "uuid_dept_1",
        "previous_sequence": 145,
        "next_number": "A001",
        "live_tickets_at_reset": 3
      }
    ]
  }
  ```

#### Event: `queue.global_tickets_reset` (Legacy Maintenance Event)
- **Business Trigger**: Legacy reset clearing all operational tickets.
- **Source Table & PK**: `ticket_reset_idempotency.request_id` (TEXT).
- **Authoritative Write Path**: `LocalDAL.resetAllTickets` via `POST /api/settings/reset-all-tickets`.
- **Boundary Recorded**: `branch_reset_boundaries` (`last_ticket_reset_at`).
- **Cloud Event Payload**:
  ```json
  {
    "request_id": "req_reset_01",
    "tickets_cleared": 350,
    "departments_reset": 8,
    "counters_reset": 12,
    "reset_at": "2026-11-20T07:30:00.000Z",
    "backup_checksum": "sha256:abc..."
  }
  ```

---

### 2.3. Counter & Device Events

#### Event: `counter.status_changed`
- **Business Trigger**: Operator logs in, logs out, takes a break, or returns to desk.
- **Source Table & PK**: `counters.id` (UUID).
- **Authoritative Write Path**: `PUT /api/counters/:id/status` (or Socket.IO disconnect timeout).
- **Actor Identity**: Authenticated operator or system disconnect timer.
- **Cloud Event Payload**:
  ```json
  {
    "counter_id": "uuid",
    "counter_number": 1,
    "previous_status": "active",
    "new_status": "offline",
    "reason": "disconnect_timeout_45s",
    "changed_at": "2026-11-20T12:00:00.000Z"
  }
  ```

#### Event: `counter.department_assigned`
- **Business Trigger**: Administrator updates desk queue routing.
- **Source Table & PK**: `counters.id` (UUID).
- **Authoritative Write Path**: `PUT /api/counters/:id/department`.
- **Actor Identity**: Authenticated Administrator (`users.username`).
- **Cloud Event Payload**:
  ```json
  {
    "counter_id": "uuid",
    "previous_department_id": "uuid_dept_1",
    "new_department_id": "uuid_dept_2",
    "assigned_at": "2026-11-20T09:00:00.000Z"
  }
  ```

#### Event: `counter.heartbeat`
- **Business Trigger**: Operator station keeps WebSocket alive.
- **Transport**: Socket.IO event `"counter-heartbeat"`.
- **Write Path**: In-memory `counterPresenceMap`, periodic throttle to `counters.last_activity`.
- **Cloud Telemetry Strategy**: Aggregate periodic summary (e.g. 60s pulse) rather than high-frequency socket noise.

#### Event: `workstation.heartbeat`
- **Business Trigger**: Registered client terminal sends health pulse.
- **Source Table & PK**: `registered_workstations.id` (UUID).
- **Authoritative Write Path**: `POST /api/workstations/heartbeat`.
- **Cloud Event Payload**:
  ```json
  {
    "device_id": "DESK-PC-01",
    "device_role": "counter_client",
    "ip_address": "192.168.1.105",
    "software_version": "2.0.0",
    "heartbeat_at": "2026-11-20T11:00:00.000Z"
  }
  ```

---

### 2.4. Telemetry & Missing Features Mapping

#### Telemetry: Display Screen State
- **Branch Implementation**: `displays.status` (`online`, `offline`), `displays.last_ping`, `displays.current_content`.
- **Heartbeat Transport**: Socket.IO `"display-heartbeat"`.
- **Cloud Event**: `display.heartbeat` mapping `display_id`, `type`, `location`, `status`, `last_ping`.

#### Missing Feature: Patient Feedback Submissions
- **Status in Branch**: **UNIMPLEMENTED / MISSING**.
- **Required Cloud Contract**:
  - `feedback.submitted`: Language (`ur` / `en`), rating (1..5), question responses, privacy-minimized metadata.
  - Integration recommendation: Deploy dedicated feedback table and outbox event when dispenser feedback hardware is commissioned.

#### Missing Feature: QR Public Tracking Status Projection
- **Status in Branch**: **UNIMPLEMENTED / MISSING**.
- **Required Cloud Contract**:
  - `ticket.tracking_projected`: Ticket progress token generated at issuance.
  - Security Requirement: The public token must be an opaque, unguessable cryptographic token (e.g. 128-bit hex), completely decoupled from internal database UUIDs, patient names, and phone numbers.
