# Ticket State Machine Specification: Hospital-QMS Branch Architecture

**Document Purpose**: Authoritative state transition model for tickets within the Hospital-QMS local database, detailing database write paths, concurrency locks, transaction boundaries, actor verification, side effects, and audit records.  
**Source Path**: `<BRANCH_QMS_REPO>/backend/`  
**Target Ingestion Target**: `QMS Head Office Portal`  
**Audit Date**: November 2026  
**Operating Mode**: READ-ONLY Technical Audit  

---

## 1. Canonical State Definitions & Semantic Mapping

The PostgreSQL database enforces the `tickets_status_check` constraint defined in migration `001_initial_schema.sql`:
```sql
CHECK (status IN ('waiting', 'called', 'serving', 'completed', 'skipped', 'cancelled', 'transferred', 'hold'))
```

The 9 states requested in the synchronization contract map onto the physical database schema and operational service layers as follows:

| Conceptual State | Physical Database `status` | Supplementary Predicate / Columns | Semantic Definition |
|---|---|---|---|
| **Pending** | `'waiting'` | `assigned_counter_id IS NULL` | Ticket has been issued and is waiting in the department queue. Has not been claimed or called by any counter desk. |
| **Called** | `'called'` | `assigned_counter_id IS NOT NULL`, `called_at IS NOT NULL` | Ticket has been announced / claimed by a counter operator desk via `fn_call_next_ticket`. |
| **Serving** | `'serving'` | `served_at IS NOT NULL` | Patient is physically at the counter desk actively receiving service. |
| **Completed** | `'completed'` | `completed_at IS NOT NULL` | Service has concluded successfully. Counter is released. |
| **Skipped** | `'skipped'` | `skipped_at IS NOT NULL` | Patient failed to appear when called. Ticket moved to skipped history. Counter is released. |
| **Held (Hold)** | `'hold'` | `hold_at IS NOT NULL`, `assigned_counter_id IS NULL` | Ticket service was temporarily suspended (e.g., patient sent for lab tests or fees). Counter is released. |
| **Resumed** | `'waiting'` | `hold_at IS NULL` (formerly `'hold'`) | Held ticket returned to active waiting queue via `fn_resume_ticket`. Retains original priority and sequence order. |
| **Transferred** | `'waiting'` (or `'transferred'` in legacy) | `transferred_at IS NOT NULL`, `transferred_from_id IS NOT NULL` | Ticket routed to a different department. Under migration 035, ticket retains its original printed number and UUID. |
| **Cleared-Pending** | `'cancelled'` | `queue_closed_at IS NOT NULL`, `queue_close_reason = 'Closed without service'` | Unserved waiting tickets closed at end-of-day or queue maintenance via `PendingQueueService.clear`. |

---

## 2. State Transition Flow Diagram

```mermaid
stateDiagram-v2
    [*] --> Pending : fn_generate_ticket\n[POST /api/tickets/generate]
    
    Pending --> Called : fn_call_next_ticket\n[POST /api/counters/:id/call-next]
    Pending --> ClearedPending : PendingQueueService.clear\n[POST /api/pending-queue/clear]
    
    Called --> Called : fn_recall_ticket\n[POST /api/counters/:id/recall]
    Called --> Serving : fn_serve_ticket\n[POST /api/counters/:id/serve]
    Called --> Completed : fn_complete_ticket\n[POST /api/counters/:id/complete]
    Called --> Skipped : fn_skip_ticket\n[POST /api/counters/:id/skip]
    Called --> Held : fn_hold_ticket\n[POST /api/counters/:id/hold]
    Called --> Transferred : fn_transfer_ticket\n[POST /api/counters/:id/transfer]
    Called --> Cancelled : fn_cancel_ticket\n[POST /api/counters/:id/cancel]
    Called --> Completed : Auto-completed when next called\n[TICKET_AUTO_COMPLETED]
    
    Serving --> Completed : fn_complete_ticket\n[POST /api/counters/:id/complete]
    Serving --> Skipped : fn_skip_ticket\n[POST /api/counters/:id/skip]
    Serving --> Held : fn_hold_ticket\n[POST /api/counters/:id/hold]
    Serving --> Transferred : fn_transfer_ticket\n[POST /api/counters/:id/transfer]
    Serving --> Cancelled : fn_cancel_ticket\n[POST /api/counters/:id/cancel]
    Serving --> Completed : Auto-completed when next called\n[TICKET_AUTO_COMPLETED]
    
    Held --> Resumed : fn_resume_ticket\n[POST /api/tickets/:id/resume]
    Resumed --> Called : fn_call_next_ticket / call-specific
    
    Transferred --> Called : Target dept operator calls ticket
    
    Completed --> [*]
    Skipped --> [*]
    Cancelled --> [*]
    ClearedPending --> [*]
```

---

## 3. Transition Workflow Specifications

### 3.1. Ticket Creation (`[*] -> Pending`)
- **Action**: Kiosk or Reception desk generates a new queue ticket.
- **Authoritative Write Path**:
  - Route: `POST /api/tickets/generate` in `backend/routes/tickets.js`
  - Database Function: `fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID, UUID)` in `backend/db/migrations/020_ticket_reset_and_maintenance.sql`
- **Transaction Boundary & Concurrency**:
  - `PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'))`: Serializes ticket issuance against administrative reset/maintenance.
  - `PERFORM pg_advisory_xact_lock(hashtext('ticket_issuance_' || p_request_id::text))`: Ensures atomic idempotency for client `request_id`.
  - `SELECT * FROM departments WHERE id = p_department_id FOR UPDATE`: Exclusive row lock on department sequence counter.
  - `SELECT * FROM dispensers WHERE id = p_dispenser_id FOR UPDATE`: Kiosk validation lock.
- **Actor Identity & Permissions**:
  - Unauthenticated kiosk (must provide registered, active `dispenserId`) OR authenticated staff (`admin`, `operator`, `reception`, `counter`).
  - Dispenser token binding enforced in route lines 107-130.
- **State Changes**:
  - `departments.current_sequence` incremented by 1 (rolled over if `sequence_date < (NOW() AT TIME ZONE 'Asia/Karachi')::DATE`).
  - `tickets` row inserted:
    ```sql
    status = 'waiting',
    priority_score = calculated (10..100),
    branch_uuid = system_settings.branch_uuid,
    ticket_number = dept.prefix || LPAD(seq, GREATEST(3, LENGTH(seq::TEXT)), '0'),
    generated_at = NOW()
    ```
- **Side Effects**:
  - Real-time Socket.IO: `ticket-generated`, `queue-count-updated`.
  - Background Outbox: `trg_outbox_tickets` captures `INSERT` event in `sync_outbox`.
  - Scoped print token signed (JWT 15m expiration) for physical receipt spooler.
- **Audit Record**:
  - Insert into `activities`: `action = 'TICKET_GENERATED'`, `ticket_id = new.id`, `user = 'system'`, details = `'Ticket A001 issued for Department'`.

---

### 3.2. Calling a Ticket (`Pending -> Called`)
- **Action**: Counter operator requests the next eligible patient in queue.
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/call-next` in `backend/routes/counters.js` (also alias `POST /api/tickets/call-next` in `routes/tickets.js`)
  - Database Function: `fn_call_next_ticket(UUID, UUID, TEXT)` in `backend/db/migrations/020_ticket_reset_and_maintenance.sql`
- **Transaction Boundary & Concurrency**:
  - `PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'))`
  - `SELECT * FROM counters WHERE id = p_counter_id FOR UPDATE`: Exclusive lock on counter desk.
  - `SELECT id FROM tickets WHERE department_id = v_target_dept_id AND status = 'waiting' ORDER BY priority_score DESC, generated_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`: Prevents race conditions with concurrent operators calling tickets.
- **Actor Identity & Permissions**:
  - Authenticated operator assigned to the counter (`requireCounterAccess` middleware).
- **State Changes**:
  - **Previous Ticket Auto-Completion**: If `counter.current_ticket_id` references a ticket with status `'called'` or `'serving'`, that ticket is atomically completed:
    ```sql
    UPDATE tickets SET status = 'completed', completed_at = NOW(), served_at = COALESCE(served_at, NOW()) WHERE id = prev.id;
    UPDATE counters SET tickets_served_today = tickets_served_today + 1 WHERE id = p_counter_id;
    INSERT INTO activities(action) VALUES ('TICKET_AUTO_COMPLETED');
    ```
  - **Claimed Ticket**:
    ```sql
    UPDATE tickets SET 
      status = 'called',
      assigned_counter_id = p_counter_id,
      assigned_counter_number = v_counter.counter_number,
      called_at = NOW(),
      call_count = call_count + 1
    WHERE id = v_next_ticket_id;
    ```
  - **Counter**:
    ```sql
    UPDATE counters SET 
      current_ticket_id = v_claimed_ticket.id,
      status = 'busy',
      last_activity = NOW()
    WHERE id = p_counter_id;
    ```
- **Side Effects**:
  - Socket.IO: `ticket-called`, `counter-updated`, `dashboard-counters-updated`.
  - Audio Announcement: Triggers voice queue synthesis (`voiceAnnouncementSystem.js`).
  - Outbox: Triggers capture `UPDATE` on old ticket (completed), `UPDATE` on counter, `UPDATE` on called ticket, `INSERT` on activities.
- **Audit Record**:
  - `activities`: `action = 'TICKET_CALLED'`, `ticket_id = claimed.id`, `counter_id = counter.id`, user = actor username.

---

### 3.3. Recalling a Ticket (`Called -> Called`)
- **Action**: Operator re-announces the ticket currently at the counter.
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/recall` in `backend/routes/counters.js`
  - Database Function: `fn_recall_ticket(UUID, TEXT)` in `backend/db/migrations/003_triggers_functions.sql`
- **Transaction Boundary & Concurrency**:
  - `SELECT * FROM counters WHERE id = p_counter_id FOR UPDATE`
- **Actor Identity & Permissions**:
  - Authenticated operator assigned to counter (`requireCounterAccess`, `checkCounterCooldownMiddleware`).
- **State Changes**:
  - Ticket: `call_count = call_count + 1`, `called_at = NOW()`, `updated_at = NOW()`
  - Counter: `last_activity = NOW()`
- **Side Effects**:
  - Socket.IO: `ticket-recalled`, chime + TTS announcement repeated.
  - Outbox: `UPDATE` on `tickets`.
- **Audit Record**:
  - `activities`: `action = 'TICKET_RECALLED'`, details = `'Ticket A001 recalled (Call #2) to Counter 1'`.

---

### 3.4. Serving a Ticket (`Called -> Serving`)
- **Action**: Operator clicks "Start Serving" when the patient arrives at the desk.
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/serve` in `backend/routes/counters.js` (and `POST /api/tickets/serve/:ticketId`)
  - Database Function: `fn_serve_ticket(UUID, TEXT)` in `backend/db/migrations/003_triggers_functions.sql` / `localDAL.serveTicket`
- **Transaction Boundary & Concurrency**:
  - `SELECT * FROM counters WHERE id = p_counter_id FOR UPDATE`
- **Allowed Transition**:
  - Ticket must have `current_ticket_id` matching counter and status in `('called', 'serving')`.
- **State Changes**:
  - Ticket: `status = 'serving'`, `served_at = COALESCE(served_at, NOW())`
  - Counter: `status = 'serving'`, `last_activity = NOW()`
- **Side Effects**:
  - Socket.IO: `ticket-serving`, `counter-updated`.
  - Outbox: `UPDATE` on `tickets`, `UPDATE` on `counters`.
- **Audit Record**:
  - `activities`: `action = 'TICKET_SERVING'`, details = `'Ticket A001 is now being served at Counter 1'`.

---

### 3.5. Completing a Ticket (`Serving` or `Called` -> `Completed`)
- **Action**: Operator finishes serving the patient.
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/complete` in `backend/routes/counters.js`
  - Database Function: `fn_complete_ticket(UUID, TEXT)` in `backend/db/migrations/021_queue_maintenance_operations.sql`
- **Transaction Boundary & Concurrency**:
  - `PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'))`
  - `SELECT * FROM counters WHERE id = p_counter_id FOR UPDATE`
- **State Changes**:
  - Ticket: `status = 'completed'`, `completed_at = NOW()`, `served_at = COALESCE(served_at, NOW())`
  - Counter:
    ```sql
    current_ticket_id = NULL,
    status = CASE WHEN NOT enabled THEN 'disabled' WHEN status IN ('busy', 'serving') THEN 'active' ELSE status END,
    tickets_served_today = tickets_served_today + 1,
    last_activity = NOW()
    ```
- **Side Effects**:
  - Socket.IO: `ticket-completed`, `counter-updated`.
  - Outbox: `UPDATE` on `tickets`, `UPDATE` on `counters`.
- **Audit Record**:
  - `activities`: `action = 'TICKET_COMPLETED'`, details = `'Ticket A001 completed at Counter 1'`.

---

### 3.6. Skipping a Ticket (`Called` or `Serving` -> `Skipped`)
- **Action**: Patient did not respond to calls. Operator skips the ticket.
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/skip` in `backend/routes/counters.js`
  - Database Function: `fn_skip_ticket(UUID, TEXT)` in `backend/db/migrations/021_queue_maintenance_operations.sql`
- **State Changes**:
  - Ticket: `status = 'skipped'`, `skipped_at = NOW()`, `assigned_counter_id` preserved for audit.
  - Counter: `current_ticket_id = NULL`, `status = 'active'`, `last_activity = NOW()`.
- **Audit Record**:
  - `activities`: `action = 'TICKET_SKIPPED'`, details = `'Ticket A001 skipped at Counter 1'`.

---

### 3.7. Holding a Ticket (`Called` or `Serving` -> `Held`)
- **Action**: Patient service is paused (e.g. paying voucher, undergoing diagnostic imaging).
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/hold` in `backend/routes/counters.js`
  - Database Function: `fn_hold_ticket(UUID, TEXT)` in `backend/db/migrations/003_triggers_functions.sql`
- **State Changes**:
  - Ticket: `status = 'hold'`, `hold_at = NOW()`, `assigned_counter_id = NULL`, `assigned_counter_number = NULL`.
  - Counter: `current_ticket_id = NULL`, `status = 'active'`, `last_activity = NOW()`.
- **Audit Record**:
  - `activities`: `action = 'TICKET_HELD'`, details = `'Ticket A001 placed on hold from Counter 1'`.

---

### 3.8. Resuming a Held Ticket (`Held` -> `Pending` / `Waiting`)
- **Action**: Patient returns with test results or payment. Operator resumes ticket.
- **Authoritative Write Path**:
  - Route: `POST /api/tickets/:id/resume` in `backend/routes/tickets.js`
  - Database Function: `fn_resume_ticket(UUID, TEXT)` in `backend/db/migrations/003_triggers_functions.sql`
- **State Changes**:
  - Ticket: `status = 'waiting'`, `hold_at = NULL`, `updated_at = NOW()`.
  - The ticket returns to the department queue with its original `priority_score` and `generated_at` timestamp intact, naturally positioning it near the front of the queue.
- **Audit Record**:
  - `activities`: `action = 'TICKET_RESUMED'`, details = `'Held Ticket A001 resumed back to waiting queue'`.

---

### 3.9. Transferring a Ticket (`Called` or `Serving` -> `Transferred` / Destination `Waiting`)
- **Action**: Patient requires consultation in another department.
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/transfer` in `backend/routes/counters.js`
  - Database Function: `fn_transfer_ticket(UUID, UUID, TEXT)` in `backend/db/migrations/035_transfer_preserve_ticket_number.sql`
- **Evolution Across Migrations**:
  - **Migration 003**: Created a new ticket row with new ticket number in destination department, marking original ticket `'transferred'`.
  - **Migration 035 (Canonical Production Behavior)**: Preserves the same ticket row identity and retains the original ticket number:
    ```sql
    UPDATE tickets SET
      department_id = p_new_department_id,
      status = 'waiting',
      assigned_counter_id = NULL,
      assigned_counter_number = NULL,
      called_at = NULL,
      served_at = NULL,
      completed_at = NULL,
      transferred_at = NOW(),
      transferred_from_id = COALESCE(transferred_from_id, id),
      original_ticket_id = COALESCE(original_ticket_id, id),
      updated_at = NOW()
    WHERE id = v_ticket.id AND ticket_number = v_retained_number;
    ```
- **Audit Record**:
  - `activities`: `action = 'TICKET_TRANSFERRED'`, details = `'Ticket A001 transferred from OPD to Radiology; issued number retained'`.

---

### 3.10. Cancelling a Ticket (`Called` or `Serving` -> `Cancelled`)
- **Action**: Ticket is aborted due to clerical error or patient withdrawal.
- **Authoritative Write Path**:
  - Route: `POST /api/counters/:id/cancel` in `backend/routes/counters.js` (and `POST /api/tickets/:id/cancel`)
  - Database Function: `fn_cancel_ticket(UUID, TEXT)` in `backend/db/migrations/021_queue_maintenance_operations.sql`
- **State Changes**:
  - Ticket: `status = 'cancelled'`, `cancelled_at = NOW()`.
  - Counter: `current_ticket_id = NULL`, `status = 'active'`.
- **Audit Record**:
  - `activities`: `action = 'TICKET_CANCELLED'`, details = `'Ticket A001 cancelled at Counter 1'`.

---

### 3.11. Clearing Pending Queue (`Pending` -> `Cleared-Pending`)
- **Action**: End-of-day closure or shift change clearing unserved waiting tickets without service.
- **Authoritative Write Path**:
  - Route: `POST /api/pending-queue/clear` in `backend/routes/pendingQueue.js`
  - Service Method: `PendingQueueService.clear(adminId, adminName, previewId)` in `backend/services/pendingQueueService.js`
- **Transaction Boundary & Concurrency**:
  - `BEGIN`
  - `SET LOCAL lock_timeout = '5s'`
  - `SET LOCAL statement_timeout = '30s'`
  - `SELECT pg_advisory_xact_lock(hashtext('qms_queue_maintenance_lock'))`
  - `SELECT * FROM qms_pending_clear_requests WHERE id = $1 AND admin_id = $2 FOR UPDATE`
  - `LOCK TABLE counters, departments IN SHARE ROW EXCLUSIVE MODE`
  - `LOCK TABLE tickets IN SHARE ROW EXCLUSIVE MODE`
- **State Changes**:
  - Tickets are **NOT DELETED**. History and numbering are preserved.
  - Updates matched tickets:
    ```sql
    UPDATE tickets t SET 
      status = 'cancelled',
      cancelled_at = NOW(),
      queue_closed_at = NOW(),
      queue_close_reason = 'Closed without service',
      updated_at = NOW()
    WHERE t.id = ANY(preview.ticket_ids) 
      AND t.status = 'waiting' 
      AND NOT EXISTS (SELECT 1 FROM counters c WHERE c.current_ticket_id = t.id);
    ```
- **Audit Record**:
  - `activities`: `action = 'PENDING_TICKET_CLOSED'`, ticket_id = ticket.id, department_id = ticket.department_id, details = `'Closed without service; ticket and report history retained. Batch <previewId>'`, user = adminName.
  - Recorded in `qms_pending_clear_requests.completed_at` and `result`.

---

## 4. State Matrix Summary Table

| From State | Event / Trigger | To State | Target Table & Mutation | Outbox Op |
|---|---|---|---|---|
| `[*]` | Generate Ticket | `waiting` (Pending) | `INSERT tickets (status='waiting')` | `INSERT` |
| `waiting` | Call Next | `called` | `UPDATE tickets (status='called', called_at=NOW())` | `UPDATE` |
| `called` | Recall | `called` | `UPDATE tickets (call_count+=1, called_at=NOW())` | `UPDATE` |
| `called` | Start Serve | `serving` | `UPDATE tickets (status='serving', served_at=NOW())` | `UPDATE` |
| `called`/`serving` | Complete | `completed` | `UPDATE tickets (status='completed', completed_at=NOW())` | `UPDATE` |
| `called`/`serving` | Call Next (Auto) | `completed` | `UPDATE tickets (status='completed', completed_at=NOW())` | `UPDATE` |
| `called`/`serving` | Skip | `skipped` | `UPDATE tickets (status='skipped', skipped_at=NOW())` | `UPDATE` |
| `called`/`serving` | Hold | `hold` | `UPDATE tickets (status='hold', hold_at=NOW())` | `UPDATE` |
| `hold` | Resume | `waiting` (Pending) | `UPDATE tickets (status='waiting', hold_at=NULL)` | `UPDATE` |
| `called`/`serving` | Transfer | `waiting` (Target Dept)| `UPDATE tickets (dept=new, status='waiting', transferred_at=NOW())` | `UPDATE` |
| `called`/`serving` | Cancel | `cancelled` | `UPDATE tickets (status='cancelled', cancelled_at=NOW())` | `UPDATE` |
| `waiting` | Clear Pending | `cancelled` (Cleared) | `UPDATE tickets (status='cancelled', queue_closed_at=NOW())` | `UPDATE` |
