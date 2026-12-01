# Branch Connection & Ingestion Interface Specification

**Project:** QMS Head Office Portal  
**Target Component:** QMS Branch Connector (Node.js Local Daemon)  
**Contract Version:** 1.0.0 (Production Connector Specification)

---

## 1. Overview & Non-Interference Directive

> **IMPORTANT:** In strict compliance with directives, the QMS branch source code is **NOT** modified as part of this portal implementation task. This document provides the authoritative, frozen interface contract for the branch software update.

The connection between an autonomous QMS Branch and the central Head Office Portal is strictly **OPTIONAL** and **DECOUPLED**.
- A branch functions completely normally without internet access or Head Office registration.
- If registered, the branch connector runs as a low-priority background worker sending batched copies of events from a local PostgreSQL outbox table to the Supabase Edge Function gateway.

---

## 2. Installation Lifecycle & One-Time Activation

```
+-----------------------------------------------------------------------------+
|                     BRANCH ACTIVATION HANDSHAKE FLOW                        |
+-----------------------------------------------------------------------------+
|                                                                             |
|   Head Office Admin                   QMS Branch Admin                      |
|         |                                    |                              |
|         | 1. Generates Activation Code       |                              |
|         |    (e.g., ACT-8D2A1C0E-F93B4711)   |                              |
|         |----------------------------------->|                              |
|         |    (via phone / secure memo)       |                              |
|         |                                    |                              |
|         |                                    | 2. Enters code in QMS setup  |
|         |                                    |    POST /functions/v1/...    |
|         |<-----------------------------------|    (Code Handshake)          |
|         |                                    |                              |
|         | 3. Validates Code & Returns:       |                              |
|         |    - installation_id               |                              |
|         |    - x-branch-key (256-bit secret) |                              |
|         |----------------------------------->|                              |
|         |                                    |                              |
|         |                                    | 4. Encrypts key via DPAPI    |
|         |                                    |    Stores in local config    |
|         |                                    |    Begins Outbox Dispatch    |
|         |                                    v                              |
+-----------------------------------------------------------------------------+
```

### Step 1: Activation Code Generation
Super Admins or Head Office Admins generate a 24-hour single-use activation code from the Head Office Portal:
- **Format:** `ACT-XXXXXXXX-XXXXXXXX` (e.g. `ACT-4F2A90E1-88B3C104`)
- **Storage:** Only the SHA-256 hash of this code is stored in the cloud database (`public.branch_activation_codes`).

### Step 2: Installation Registration & Key Issuance
The branch connector executes a one-time registration request presenting the raw activation code.
Upon validation:
1. The code status is transitioned to `used`.
2. A unique `installation_id` (UUID) is assigned to the physical machine.
3. A unique 256-bit cryptographic API key is generated and returned to the branch.
4. The cloud stores only the SHA-256 hash in `public.branch_installations.api_key_hash`.

### Step 3: Secure Local Storage (Windows DPAPI)
- The branch Node.js backend encrypts the received installation API key using **Windows Data Protection API (DPAPI)** (`CryptProtectData`).
- The encrypted ciphertext is stored in the local service directory (e.g., `%ProgramData%\QMS\secrets.dat`).
- **Renderer Isolation:** The Electron renderer UI and browser local storage have zero access to the decrypted key or DPAPI credentials.

---

## 3. Transactional Outbox Pattern (Branch-Side)

### Local Outbox Table Schema (`outbox_events`)
Inside the branch's local PostgreSQL database:
```sql
create table public.outbox_events (
  id bigserial primary key,
  event_id uuid not null default gen_random_uuid(),
  aggregate_type text not null,       -- 'ticket', 'counter', 'department'
  aggregate_id text not null,
  event_type text not null,           -- 'ticket.created', 'ticket.called', etc.
  payload jsonb not null,
  metadata jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending', 'in_flight', 'synced', 'quarantined')),
  retry_count integer not null default 0,
  last_error text,
  synced_at timestamptz
);
create index idx_outbox_pending on public.outbox_events(id) where status = 'pending';
```

### Event Triggers
When tickets are created, called, transferred, or completed by local counter staff, local PostgreSQL triggers automatically insert the corresponding event into `outbox_events` in the exact same atomic transaction as the ticket table update. If the network is down, the outbox simply queues records safely on local disk.

---

## 4. HTTPS Synchronization Protocol

### Ingestion Endpoint
- **URL:** `POST https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest`
- **Headers:**
  - `Content-Type: application/json`
  - `x-branch-key: <RAW_INSTALLATION_API_KEY>`

### Request Payload Specification
The branch connector dispatches batches of up to 100 events:
```json
{
  "events": [
    {
      "event_id": "b3e944b0-394f-4d92-bb82-6f91f7c35520",
      "branch_id": "4a917d54-a1f8-49b9-b770-afc0bf8736b0",
      "aggregate_type": "ticket",
      "aggregate_id": "9bb1e457-3fb9-4f7d-85fa-7f8d3840aa61",
      "event_type": "ticket.created",
      "occurred_at": "2026-11-23T08:30:00.000Z",
      "payload": {
        "ticket_number": "A042",
        "department_id": "d1c2b3a4-0000-0000-0000-000000000001",
        "priority": false,
        "status": "waiting",
        "issued_at": "2026-11-23T08:30:00.000Z",
        "qr_token_hash": "6d45e69317d74070a2ec0e98033b00021b7959092497645d9472e90f230ecdd1"
      },
      "metadata": {
        "source": "kiosk-01",
        "version": "2.4.0"
      }
    }
  ]
}
```

### Supported Event Types
1. `ticket.created` — New ticket issued at kiosk or counter.
2. `ticket.called` — Counter operator calls ticket number.
3. `ticket.served` — Citizen arrives at counter and service begins.
4. `ticket.held` — Ticket placed on hold.
5. `ticket.resumed` — Held ticket resumed.
6. `ticket.transferred` — Ticket routed to another department or counter.
7. `ticket.completed` — Ticket service finished.
8. `ticket.cancelled` — Ticket cancelled.
9. `ticket.no_show` — Citizen missed call.
10. `counter.status_changed` — Physical counter opened, paused, or closed.
11. `staff.login` / `staff.logout` — Operator session logging.
12. `feedback.submitted` — Citizen CSAT rating collected.

### Heartbeat Dispatch
If no operational events occur for 60 seconds, the connector sends an empty batch (`{ "events": [] }`) to maintain online status and register latest IP telemetry.

---

## 5. Success Acknowledgment & Error Recovery

### Successful Response (HTTP 200)
```json
{
  "success": true,
  "installation_id": "d04a62e0-2410-48e2-b94f-1296c00d4182",
  "branch_id": "4a917d54-a1f8-49b9-b770-afc0bf8736b0",
  "accepted_count": 1,
  "duplicate_count": 0,
  "accepted_ids": ["b3e944b0-394f-4d92-bb82-6f91f7c35520"],
  "server_time": "2026-11-23T08:30:02.120Z"
}
```
Upon receiving HTTP 200, the local connector marks the `accepted_ids` in `outbox_events` as `status = 'synced'`.

### Retry & Exponential Backoff
If the cloud returns HTTP 5xx or the network connection fails:
1. Events remain `status = 'pending'` in the local outbox.
2. The connector increments `retry_count` and applies jittered exponential backoff:
   $$\text{delay} = \min(60, 2^{\text{retry}} + \text{jitter})$$
3. When connectivity restores, events are retransmitted in chronological sequence.

### Revocation & Suspension Handling
- **HTTP 401 Unauthorized:** Invalid key hash. Connector pauses sync and alerts branch administrator to request key rotation.
- **HTTP 403 Forbidden:** Installation has been suspended or revoked by Head Office. Ingestion stops immediately.
