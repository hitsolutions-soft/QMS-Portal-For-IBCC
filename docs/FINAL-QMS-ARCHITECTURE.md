# QMS Head Office Portal — Final Architecture Specification

**Project:** QMS Head Office Portal  
**Architecture Status:** FINALIZED  
**Deployment Model:** Serverless & Managed Cloud (Vercel Hobby + Central Supabase)  
**Document Version:** 1.0.0 (Production Blueprint)

---

## 1. Executive Summary & Core Principles

The QMS Head Office Portal is a centralized cloud management, observability, and reporting platform connecting distributed, autonomous branch queue management installations.

### Hard Architectural Constraints (Non-Negotiable)
1. **No VPS or Self-Managed Servers:** Zero virtual private servers (Linode, DigitalOcean, EC2, Hetzner, etc.) are used or required.
2. **No Docker Containers in Production Backend:** Zero custom Docker runtime containers or container orchestration layers.
3. **No Separate Physical Database Per Branch:** Exactly **ONE** central Supabase PostgreSQL database serves the entire organization using logical multi-tenancy.
4. **Independent Branch Autonomy:** The existing QMS Branch Software (Electron + Node.js + Local PostgreSQL) operates with 100% autonomy. Queue issuance, ticket calling, counter operations, and local reporting run offline without requiring internet access or cloud connectivity.
5. **Optional Cloud Connection:** Branch synchronization to the Head Office is strictly an optional, decoupled, asynchronous telemetry upload via an outbox pattern.

```
+-----------------------------------------------------------------------------------+
|                            QMS DISTRIBUTED TOPOLOGY                               |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|   +--------------------------+             +--------------------------+           |
|   |   BRANCH A (LAHORE)      |             |   BRANCH B (KARACHI)     |           |
|   |  - Electron Client       |             |  - Electron Client       |           |
|   |  - Local Node.js Backend |             |  - Local Node.js Backend |           |
|   |  - Local PostgreSQL DB   |             |  - Local PostgreSQL DB   |           |
|   |  - Transactional Outbox  |             |  - Transactional Outbox  |           |
|   +------------+-------------+             +------------+-------------+           |
|                |                                        |                         |
|                |  HTTPS POST (Encrypted Batches)        |  HTTPS POST (Outbox)    |
|                |  x-branch-key Authentication           |  x-branch-key Auth      |
|                v                                        v                         |
|   +---------------------------------------------------------------------------+   |
|   |                        CENTRAL BACKEND (SUPABASE)                         |   |
|   |                                                                           |   |
|   |   Edge Functions:                                                         |   |
|   |     - /branch-sync-ingest   (Batch Ingestion & PII Filtering)             |   |
|   |     - /public-queue-track   (Sanitized QR Status Queries)                 |   |
|   |                                                                           |   |
|   |   Central PostgreSQL Database (Multi-Tenant):                             |   |
|   |     - Logical Isolation via strict Row Level Security (RLS)               |   |
|   |     - Control Plane (Branches, Users, Roles, Credentials)                 |   |
|   |     - Operational Mirror (Ingested Events, Real-time Queues, Summaries)   |   |
|   |     - Audit Logs (Immutable Security & Operation Journal)                 |   |
|   +-------------------------------------+-------------------------------------+   |
|                                         |                                         |
|                   HTTPS (Supabase Auth) | Supabase Realtime (WebSockets)          |
|                                         v                                         |
|   +---------------------------------------------------------------------------+   |
|   |                       HEAD OFFICE PORTAL (VERCEL)                         |   |
|   |                                                                           |   |
|   |   React 18 + TypeScript + Vite SPA:                                       |   |
|   |     1. Dashboard        (Real-time Aggregates & Synchronization Health)   |   |
|   |     2. Branch Management(5-Tab Detail: Overview, Live, Staff, Tickets,    |   |
|   |                          Connection Status & Activation Codes)            |   |
|   |     3. User Management  (MFA-Enforced Admin & Manager Accounts)           |   |
|   |     4. Audit Trails     (Tamper-Proof Administrative History)             |   |
|   |     5. Settings         (Platform Configuration & Security Posture)       |   |
|   +---------------------------------------------------------------------------+   |
|                                                                                   |
|                                         |                                         |
|                                         | Public HTTPS (/track/:token)            |
|                                         v                                         |
|   +---------------------------------------------------------------------------+   |
|   |                       CITIZEN PUBLIC TRACKING                             |   |
|   |   - Mobile-First Web App (Vercel SPA route)                               |   |
|   |   - Bilingual (English / Urdu)                                            |   |
|   |   - Zero PII, Zero UUIDs, Honest Sync Warnings                            |   |
|   +---------------------------------------------------------------------------+   |
+-----------------------------------------------------------------------------------+
```

---

## 2. Product Architecture: Two Independent Products

### Product A: QMS Branch Software (Local Installation)
* **Technology Stack:** Electron, Node.js local daemon, local PostgreSQL database, local ESC/POS thermal printers.
* **Operational Source of Truth:** The local PostgreSQL database is the sole operational authority. Tickets are issued, incremented, transferred, and completed locally with zero network latency.
* **Offline Resilience:** If the branch experiences internet outage, power fluctuation, or cloud service interruption, branch queueing operations continue completely unaffected.
* **Security & Storage:** Branch credentials received during one-time activation are encrypted using **Windows DPAPI** (Data Protection API) inside the Node.js backend. Secret keys are never exposed to the Electron renderer UI or browser storage.

### Product B: QMS Head Office Portal (Cloud Management)
* **Technology Stack:** React 18, TypeScript, Vite, Tailwind CSS, Supabase Client (`@supabase/supabase-js`), Vercel Edge Network.
* **Backend Platform:** Supabase Managed Cloud (PostgreSQL 15+, Supabase Auth with AAL2 MFA, Row Level Security, Edge Functions in Deno, Supabase Realtime).
* **Role:** Read-heavy monitoring, analytical aggregation, installation credential lifecycle, user governance, audit trail verification, and citizen queue tracking gateway.

---

## 3. Boundary & Ingestion Principles

| Dimension | QMS Branch Software | Central Head Office Portal |
| :--- | :--- | :--- |
| **Primary Database** | Local PostgreSQL (`qms_branch_db`) | Central Cloud Supabase (`postgres`) |
| **Operational Dependency** | Zero cloud dependency | Read-only reflection of branch events |
| **Authentication Mode** | Local staff accounts / PINs | Cloud Supabase Auth (Email + Password + MFA) |
| **Data Flow** | Push events to outbox | Pull/listen to ingested event projections |
| **PII Handling** | Local names/phones (if configured) | **STRICT ZERO PII**: Cloud quarantines any PII |
| **Disaster Scenario** | Continues serving citizens locally | Displays clear "Branch Disconnected" banner |

---

## 4. Operational Ingestion Pipeline

1. **Local Transactional Outbox:** When a ticket is created or updated in the branch, a trigger inserts an immutable event record into local table `outbox_events` in the same local database transaction.
2. **Asynchronous Dispatcher:** A local Node.js background worker polls `outbox_events` every 3–5 seconds, constructs a batch (max 100 events), and signs the payload with its assigned `x-branch-key`.
3. **Cloud Gateway Ingestion (`/branch-sync-ingest`):**
   - Authenticates `x-branch-key` by computing SHA-256 and matching against `public.branch_installations.api_key_hash`.
   - Validates branch identity: rejects any event where `payload.branch_id != installation.branch_id` (anti-spoofing).
   - Scans payload for prohibited PII keys (`patient_name`, `cnic`, `phone`, `email`, `password`, `secret`). Quarantines violation with HTTP 422.
   - Executes database RPC `ingest_branch_event_batch` to atomically write to `public.ingested_events` and update projections (`branch_current_tickets`, `branch_current_counters`, `branch_daily_summaries`).
4. **Acknowledgment:** Cloud returns `{ success: true, accepted_ids: [...] }`. Local worker marks outbox events as synced.

---

## 5. Summary of Portal Structure

The Head Office Portal implements strictly **FIVE** primary navigation sections:
1. **Dashboard:** High-level executive overview, registered branches, active/offline states, system-wide ticket volumes, synchronization warnings, and quick-filter navigation.
2. **Branch Management:** Branch directory, branch creation/editing, QR tracking toggles, and dedicated 5-tab **Branch Detail Page**:
   - *Tab 1: Overview* — Branch metadata, sync health, operational summaries, and embedded customer feedback analytics.
   - *Tab 2: Live Operations* — Real-time ticket queue status, serving counters, waiting lists, and active staff counters.
   - *Tab 3: Staff Activity* — Operator logins, counter assignments, and administrative actions.
   - *Tab 4: Ticket History* — Searchable historical ticket journal, department filters, and lifecycle event inspection.
   - *Tab 5: Connection Status* — Installation codes, DPAPI installation key generation, key rotation, revocation, one-time activation codes, and telemetry.
3. **User Management:** Enterprise user management, invitations, role assignments (`super_admin`, `head_office_admin`, `branch_manager`, `head_office_auditor`), branch scoping, and session revocation.
4. **Audit Trails:** Immutable database audit logs capturing authentication events, configuration changes, credential actions, and operational exceptions.
5. **Settings:** Organization profile, public QR domain configuration, MFA enforcement policies, and platform disaster recovery procedures.
