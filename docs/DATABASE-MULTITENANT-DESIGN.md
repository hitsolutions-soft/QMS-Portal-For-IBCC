# Central Database Multi-Tenant Design Specification

**Project:** QMS Head Office Portal  
**Database:** Single Central Supabase PostgreSQL 15+ Instance  
**Document Version:** 1.0.0 (Production Blueprint)

---

## 1. Architectural Strategy: Single Central Database Multi-Tenancy

In strict compliance with architectural directives:
- We do **NOT** provision separate physical databases or separate Supabase projects for each branch.
- Exactly **ONE** central Supabase PostgreSQL database serves the entire organization.
- Multi-tenancy is achieved through **strict logical isolation** enforced at the PostgreSQL database engine layer via:
  1. Mandatory `branch_id uuid not null` foreign key relationships on all operational records.
  2. PostgreSQL **Row Level Security (RLS)** with `FORCE ROW LEVEL SECURITY`.
  3. Strict server-side validation ensuring client-supplied branch IDs are never trusted blindly.

---

## 2. Table Catalog & Reuse Architecture

All existing database migrations (Phases 01 through 06 plus Final Directive Migrations) have been audited and unified into a clean relational hierarchy:

```
+-----------------------------------------------------------------------------------+
|                        CONTROL PLANE & GOVERNANCE                                 |
+-----------------------------------------------------------------------------------+
|  profiles                  - Head Office and Branch user profile metadata         |
|  global_user_roles         - System-wide RBAC: super_admin, head_office_admin, etc|
|  branches                  - Registered branch entities, timezones, QR toggle    |
|  branch_memberships        - Scoped branch assignments for Branch Managers        |
|  branch_installations      - Physical QMS installation credentials & DPAPI keys   |
|  branch_installation_telemetry - Real-time heartbeats, sync health, and IP tracking|
|  branch_activation_codes   - One-time cryptographically hashed activation keys    |
+-----------------------------------------------------------------------------------+
                                          |
                                          | 1:N Foreign Key (branch_id)
                                          v
+-----------------------------------------------------------------------------------+
|                        OPERATIONAL CLOUD PROJECTIONS                              |
+-----------------------------------------------------------------------------------+
|  ingested_events           - Immutable append-only synchronized branch event log  |
|  branch_current_tickets    - Live queue state (waiting, serving, completed)       |
|  branch_current_counters   - Live physical counter states and serving ticket nums |
|  branch_departments        - Branch department configuration and queue prefixes   |
|  branch_daily_summaries    - Daily aggregate KPIs (wait times, service times, vol)|
|  branch_department_daily_summaries - Department-level granular KPI summaries      |
|  branch_feedback           - Citizen feedback submissions & CSAT scores           |
+-----------------------------------------------------------------------------------+
                                          |
                                          v
+-----------------------------------------------------------------------------------+
|                        AUDIT & IMMUTABLE LOGS                                     |
+-----------------------------------------------------------------------------------+
|  audit_logs                - Tamper-proof record of all admin and system actions  |
+-----------------------------------------------------------------------------------+
```

---

## 3. Entity Specification

### 3.1 Control Plane Entities

#### `public.branches`
Represents an administrative branch office.
```sql
create table public.branches (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,               -- e.g. 'LHR-01'
  name text not null,                      -- e.g. 'Lahore Regional Office'
  city text not null,
  address text,
  timezone text not null default 'Asia/Karachi',
  is_active boolean not null default true,
  qr_tracking_enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
```

#### `public.branch_installations`
Represents a physical QMS workstation authorized to ingest branch events.
```sql
create table public.branch_installations (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null references public.branches(id) on delete cascade,
  installation_code text not null unique,  -- e.g. 'INST-LHR-01'
  display_name text not null,
  api_key_hash text not null unique,       -- SHA-256 hash of revocable branch secret
  api_key_prefix text not null,            -- First 8 characters for identification
  status text not null default 'active' check (status in ('active', 'suspended', 'revoked')),
  last_heartbeat_at timestamptz,
  last_ip_address inet,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
```

#### `public.branch_activation_codes`
One-time activation codes generated by Super Admins to commission new branch installations.
```sql
create table public.branch_activation_codes (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null references public.branches(id) on delete cascade,
  code_hash text not null unique,          -- SHA-256 hash of ACT-XXXXXXXX-XXXXXXXX
  code_prefix text not null,               -- First 8 characters for admin listing
  status text not null default 'pending' check (status in ('pending', 'used', 'expired', 'revoked')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  used_at timestamptz,
  used_by_installation_id uuid references public.branch_installations(id) on delete set null,
  revocation_reason text
);
```

### 3.2 Operational Cloud Data Entities

#### `public.ingested_events`
The immutable event journal representing all synchronized actions from all branches.
```sql
create table public.ingested_events (
  id bigint generated always as identity primary key,
  installation_id uuid not null references public.branch_installations(id),
  branch_id uuid not null references public.branches(id) on delete cascade,
  event_id uuid not null,
  aggregate_type text not null,            -- 'ticket', 'counter', 'department'
  aggregate_id text not null,
  event_type text not null,                -- 'ticket.created', 'ticket.called', etc.
  occurred_at timestamptz not null,
  ingested_at timestamptz not null default now(),
  payload jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  constraint uq_ingested_events_branch_event unique (branch_id, event_id)
);
```

#### `public.branch_current_tickets`
Live operational projection of current active and recently completed tickets.
```sql
create table public.branch_current_tickets (
  branch_id uuid not null references public.branches(id) on delete cascade,
  ticket_id uuid not null,
  ticket_number text not null,
  department_id uuid not null,
  counter_id uuid,
  operator_id text,
  status text not null check (status in ('waiting', 'calling', 'serving', 'held', 'completed', 'cancelled', 'no_show')),
  priority boolean not null default false,
  issued_at timestamptz not null,
  called_at timestamptz,
  served_at timestamptz,
  completed_at timestamptz,
  qr_token_hash text,
  qr_token_created_at timestamptz,
  qr_token_revoked_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (branch_id, ticket_id)
);
```

---

## 4. Indexing & Query Optimization Strategy

Every table contains targeted composite and partial indexes to maintain single-digit millisecond query response times across millions of records:

1. **Multi-Tenant Scoping Indexes:**
   - `idx_ingested_events_branch_time`: `(branch_id, occurred_at desc)`
   - `idx_current_tickets_branch_status`: `(branch_id, status)`
   - `idx_current_tickets_dept_waiting`: `(branch_id, department_id, issued_at) where status = 'waiting'`
   - `idx_current_counters_branch_active`: `(branch_id, is_active, last_seen_at desc)`
2. **Public QR Hash Indexes:**
   - `idx_current_tickets_qr_token_hash`: `(qr_token_hash) where qr_token_hash is not null`
   - `idx_branch_activation_codes_hash`: `(code_hash)`
3. **Audit Log Chronological Indexes:**
   - `idx_audit_logs_branch_created`: `(branch_id, created_at desc)`
   - `idx_audit_logs_actor_created`: `(actor_user_id, created_at desc)`

---

## 5. Event Idempotency & Aggregation Guarantees

* **Unique Constraint on `(branch_id, event_id)`:** Guarantees that at-least-once outbox deliveries from branches will never create duplicate events in the central cloud journal.
* **Database RPC Ingestion (`ingest_branch_event_batch`):** Processes events in an atomic database transaction. Any event already ingested is skipped gracefully (`ON CONFLICT DO NOTHING`) and counted under `duplicate_count`.
* **State Projections:** Live state tables (`branch_current_tickets`, `branch_current_counters`) are updated using strict timestamp ordering (`occurred_at >= current.updated_at`), preventing out-of-order events from overwriting fresh state.
