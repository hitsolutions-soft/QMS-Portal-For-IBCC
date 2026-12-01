# Branch Database Map: Hospital-QMS Local PostgreSQL Schema

**Document Purpose**: Definitive technical reference mapping all PostgreSQL tables, primary keys, foreign key constraints, indexes, triggers, and functions from the authoritative branch project (`hospital-queue-management-system` / `HitzQMS - IBCC Lahore Branch`).  
**Source Path**: `<BRANCH_QMS_REPO>/backend/`  
**Target Ingestion Target**: `QMS Head Office Portal`  
**Audit Date**: November 2026  
**Operating Mode**: READ-ONLY Technical Audit  

---

## 1. Architectural Overview & Migration Sequence

The local branch database runs on PostgreSQL (default port `5433` in standalone packaging or `5435` in Lahore dev isolation). The schema is managed by `backend/db/migrator.js` executing sequential SQL files against the `schema_migrations` ledger.

### Authoritative Migration Ledger (`backend/db/migrations/`)
| Migration | Filename | Scope / Purpose |
|---|---|---|
| `001` | `001_initial_schema.sql` | Core relational schema (hospitals, departments, counters, dispensers, displays, tickets, users, patients, activities) |
| `002` | `002_indexes_constraints.sql` | FK integrity resolutions and high-performance operational indexes |
| `003` | `003_triggers_functions.sql` | Automated triggers (`updated_at`, `priority_score`) and atomic RPC queue procedures |
| `004` | `004_views_analytics.sql` | Analytical views (`v_daily_department_summary`, `v_counter_performance_summary`, etc.) |
| `005` | `005_seed_data.sql` | Initial system roles, departments, counter desk seed records |
| `006` | `006_idempotency.sql` | Ticket issuance idempotency column `tickets.request_id` and unique partial index |
| `007` | `007_sync_outbox.sql` | Transactional outbox pattern (`sync_outbox`, `sync_progress`) and trigger `fn_capture_sync_outbox()` |
| `008` | `008_migration_tracking.sql` | Explicit `schema_migrations` tracking table creation |
| `009` | `009_temporary_call_requests_columns.sql` | Call request priority, centralized_id columns |
| `010` | `010_sync_outbox_backoff.sql` | Retry scheduling (`next_retry_at`, `status`) on `sync_outbox` |
| `011` | `011_media_files_and_universal_display.sql` | Media file storage metadata and display profiles |
| `012` | `012_counter_management_hardening.sql` | Active counter uniqueness (`dept_number_active`), desk claim exclusivity |
| `013` | `013_department_normalized_unique_constraints.sql` | Normalized uniqueness on department name, code, prefix |
| `014` | `014_ticket_sequence_formatting_beyond_999.sql` | Dynamic formatting beyond 999 (`GREATEST(3, LENGTH(seq::TEXT))`) |
| `015` | `015_head_office_connection.sql` | Head Office configuration table (`head_office_config`) and branch UUID |
| `016` | `016_counter_operator_login_link.sql` | Opaque rotatable operator login links (`operator_login_token`) |
| `017` | `017_displays_type_reception_universal.sql` | Reception and universal display type definitions |
| `018` | `018_user_ui_preferences.sql` | User layout and theme preferences |
| `019` | `019_counter_number_soft_delete_unique.sql` | Enforces counter-number uniqueness strictly among non-deleted rows |
| `020` | `020_ticket_reset_and_maintenance.sql` | Idempotent ticket reset tracking (`ticket_reset_idempotency`, `queue_maintenance_state`) |
| `021` | `021_queue_maintenance_operations.sql` | Serializes ticket transitions against maintenance via `qms_queue_maintenance_lock` |
| `022` | `022_cloud_ticket_reset_boundary.sql` | Durable branch reset boundary (`branch_reset_boundaries`) and stale ticket rejection trigger |
| `023` | `023_local_cloud_schema_compatibility.sql` | Stamps permanent `branch_uuid` on local tickets; adds `user_refresh_tokens.family_id` |
| `024` | `024_branch_identity_and_ingestion_safety.sql` | Strict isolation of single-branch local issuance vs. multi-branch cloud ingestion |
| `025` | `025_session_revocation.sql` | Explicit session revocation tracking |
| `026` | `026_refresh_attempt_proof.sql` | Refresh token replay detection |
| `027` | `027_patient_counter_screen_theme.sql` | Patient display layout customizations |
| `028` | `028_device_identity_links.sql` | Stable opaque device links for dispensers (`device_login_token`) and displays (`view_token`) |
| `029` | `029_settings_persistence_fields.sql` | UI settings persistence and priority rules calculation |
| `030` | `030_authenticated_credential_vault.sql` | AES-256-GCM encrypted credential vault (`users.encrypted_password`, device secrets) |
| `031` | `031_pending_queue_clear.sql` | Non-destructive pending clear requests (`qms_pending_clear_requests`, `queue_closed_at`) |
| `032` | `032_login_lockout_policy.sql` | Failed login attempt lockout configuration |
| `033` | `033_sequence_restart.sql` | Non-destructive department sequence restart (`qms_sequence_reset_requests`, `qms_sequence_reset_state`) |
| `034` | `034_peshawar_fresh_branding.sql` | Branding configuration (Peshawar deployment profile) |
| `035` | `035_transfer_preserve_ticket_number.sql` | Ticket transfers preserve ticket number and row identity |
| `036` | `036_registered_workstations.sql` | Authenticated workstation registration, fleet approval, and heartbeat tracking |
| `037` | `037_lahore_fresh_branding.sql` | Branding configuration (Lahore deployment profile) |
| `038` | `038_user_cloud_identity.sql` | Maps local `users.id` to cloud user UUIDs |
| `039` | `039_displays_type_universal_reception.sql` | Display types check constraint alignment |
| `040` | `040_fresh_install_asks_for_organization.sql` | Setup completion flag and initial organization naming |
| `041` | `041_organization_name_default.sql` | Default organization naming guard |

---

## 2. Relational Entity-Relationship Diagram

```mermaid
erDiagram
    HOSPITALS ||--o{ SYSTEM_SETTINGS : "configures"
    HOSPITALS ||--o{ DEPARTMENTS : "contains"
    HOSPITALS ||--o{ COUNTERS : "operates"
    HOSPITALS ||--o{ DISPENSERS : "provisions"
    HOSPITALS ||--o{ DISPLAYS : "controls"
    HOSPITALS ||--o{ USERS : "employs"
    HOSPITALS ||--o{ PATIENTS : "registers"
    HOSPITALS ||--o{ TICKETS : "issues"

    DEPARTMENTS ||--o{ COUNTERS : "assigned_to"
    DEPARTMENTS ||--o{ TICKETS : "queues"
    DEPARTMENTS ||--o{ DISPENSER_DEPARTMENTS : "enabled_on"
    DEPARTMENTS ||--o{ DISPLAY_DEPARTMENTS : "viewed_on"
    DEPARTMENTS ||--o{ QMS_SEQUENCE_RESET_STATE : "tracks_sequence"

    COUNTERS ||--o| TICKETS : "currently_serving"
    COUNTERS ||--o{ TICKETS : "history_served"
    COUNTERS ||--o{ DISPLAY_COUNTERS : "displayed_on"
    COUNTERS ||--o| USERS : "claimed_by"

    DISPENSERS ||--o{ DISPENSER_DEPARTMENTS : "maps"
    DISPENSERS ||--o{ TICKETS : "prints"

    DISPLAYS ||--o{ DISPLAY_DEPARTMENTS : "shows_dept"
    DISPLAYS ||--o{ DISPLAY_COUNTERS : "shows_counter"

    PATIENTS ||--o{ TICKETS : "holds"

    TICKETS ||--o| TICKETS : "transferred_from"
    TICKETS ||--o| TICKETS : "original_ticket"
    TICKETS ||--o{ ACTIVITIES : "logs"

    USERS ||--o{ USER_REFRESH_TOKENS : "issues"
    USERS ||--o{ USER_SESSIONS : "authenticates"
    USERS ||--o| USER_CLOUD_IDENTITY : "maps_cloud_uuid"
    USERS ||--o{ ACTIVITIES : "performs"

    SYNC_OUTBOX ||--o{ SYNC_PROGRESS : "drives"
    HEAD_OFFICE_CONFIG ||--o{ BRANCH_RESET_BOUNDARIES : "scopes"
```

---

## 3. Exhaustive Table Specifications

### 3.1. Operational Queue Tables

#### `tickets`
The central operational entity storing all queued, active, and completed tickets.
- **Source Migration**: `001_initial_schema.sql`, altered in `002`, `006`, `023`, `031`, `035`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Foreign Keys**:
  - `hospital_id REFERENCES hospitals(id) ON DELETE CASCADE`
  - `department_id REFERENCES departments(id) ON DELETE CASCADE`
  - `patient_id REFERENCES patients(id) ON DELETE SET NULL`
  - `assigned_counter_id REFERENCES counters(id) ON DELETE SET NULL`
  - `transferred_from_id REFERENCES tickets(id) ON DELETE SET NULL`
  - `original_ticket_id REFERENCES tickets(id) ON DELETE SET NULL`
  - `dispenser_id REFERENCES dispensers(id) ON DELETE SET NULL`
- **Columns**:
  - `ticket_number TEXT NOT NULL`: Formatted display number (e.g., `A001`, `O1050`).
  - `priority TEXT NOT NULL DEFAULT 'normal'`: Checked in `('normal', 'emergency', 'priority', 'senior', 'child')`.
  - `priority_score INT NOT NULL DEFAULT 10`: Computed by trigger `trg_tickets_priority_score` (100=emergency, 50=priority, 40=senior, 30=child, 10=normal, dynamically weighted in migration 029).
  - `status TEXT NOT NULL DEFAULT 'waiting'`: Checked in `('waiting', 'called', 'serving', 'completed', 'skipped', 'cancelled', 'transferred', 'hold')`.
  - `assigned_counter_number INT`: Denormalized counter desk number.
  - `call_count INT NOT NULL DEFAULT 0`: Number of times recalled/called.
  - `estimated_wait_time INT`: Estimated wait in minutes at issuance.
  - `request_id UUID`: Client-supplied idempotency key (migration 006).
  - `branch_uuid UUID`: Permanent branch identity stamped on issuance (migration 023).
  - `queue_closed_at TIMESTAMPTZ`: Set when cleared via pending queue operations (migration 031).
  - `queue_close_reason TEXT`: Reason code (e.g., `'Closed without service'`).
  - `generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`: Time ticket was issued at kiosk.
  - `called_at TIMESTAMPTZ`: Timestamp when counter first called ticket.
  - `served_at TIMESTAMPTZ`: Timestamp when counter began serving ticket.
  - `completed_at TIMESTAMPTZ`: Timestamp when ticket service concluded.
  - `skipped_at TIMESTAMPTZ`: Timestamp when ticket was marked absent/skipped.
  - `cancelled_at TIMESTAMPTZ`: Timestamp when ticket was cancelled.
  - `transferred_at TIMESTAMPTZ`: Timestamp when ticket was transferred to another department.
  - `hold_at TIMESTAMPTZ`: Timestamp when ticket was placed on hold.
  - `patient_name TEXT`: Free-text patient name (**PII**).
  - `patient_phone TEXT`: Free-text phone number (**PII**).
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- **Indexes**:
  - `idx_tickets_queue_claim ON tickets(department_id, status, priority_score DESC, generated_at ASC)`: Queue ordering index.
  - `idx_tickets_request_id UNIQUE (request_id) WHERE request_id IS NOT NULL`: Idempotency index.
  - `idx_tickets_branch_uuid ON tickets(branch_uuid)`
  - `idx_tickets_assigned_counter ON tickets(assigned_counter_id, status)`
  - `idx_tickets_status ON tickets(status)`
  - `idx_tickets_ticket_number ON tickets(ticket_number)`
  - `idx_tickets_generated_at ON tickets(generated_at DESC)`
  - `idx_tickets_served_at ON tickets(served_at DESC) WHERE served_at IS NOT NULL`
- **Triggers**:
  - `trg_tickets_updated_at`: `BEFORE UPDATE` -> `trigger_set_updated_at()`
  - `trg_tickets_priority_score`: `BEFORE INSERT OR UPDATE OF priority` -> `trigger_calculate_priority_score()`
  - `trg_enforce_ticket_reset_boundary`: `BEFORE INSERT OR UPDATE` -> `fn_enforce_ticket_reset_boundary()`
  - `trg_outbox_tickets`: `AFTER INSERT OR UPDATE OR DELETE` -> `fn_capture_sync_outbox()`

#### `departments`
Service departments / routing queues.
- **Source Migration**: `001_initial_schema.sql`, `003`, `013`, `014`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Columns**:
  - `hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE`
  - `name TEXT NOT NULL`: Department display name.
  - `code TEXT NOT NULL`: Unique department code.
  - `prefix TEXT NOT NULL DEFAULT 'A'`: Single or multi-character letter prefix.
  - `estimated_wait_time INT NOT NULL DEFAULT 15`: Minutes.
  - `active BOOLEAN NOT NULL DEFAULT TRUE`
  - `queue_status TEXT NOT NULL DEFAULT 'active'`: Checked in `('active', 'paused', 'ended')`.
  - `current_sequence INT NOT NULL DEFAULT 0`: Daily sequence accumulator.
  - `sequence_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'Asia/Karachi')::DATE)`: Rollover tracker.
  - `display_settings JSONB NOT NULL DEFAULT '{"backgroundColor": "#1a5276", "textColor": "#ffffff", "showInDispenser": true}'::jsonb`
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- **Constraints / Unique Indexes**:
  - `uq_departments_name_lower UNIQUE (LOWER(TRIM(name)))` (migration 013)
  - `uq_departments_code_lower UNIQUE (LOWER(TRIM(code)))` (migration 013)
  - `uq_departments_prefix_upper UNIQUE (UPPER(TRIM(prefix)))` (migration 013)
- **Triggers**:
  - `trg_departments_updated_at`: `BEFORE UPDATE` -> `trigger_set_updated_at()`
  - `trg_outbox_departments`: `AFTER INSERT OR UPDATE OR DELETE` -> `fn_capture_sync_outbox()`

#### `counters`
Physical operator service desks.
- **Source Migration**: `001_initial_schema.sql`, `002`, `012`, `016`, `019`, `030`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Columns**:
  - `hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE`
  - `counter_number INT NOT NULL`: Physical desk number.
  - `name TEXT NOT NULL`: Counter label (e.g. `Counter 1`).
  - `department_id UUID REFERENCES departments(id) ON DELETE CASCADE`: Assigned department (nullable for general counters).
  - `type TEXT NOT NULL DEFAULT 'department'`: Checked in `('department', 'multi_department', 'general', 'reception', 'special')`.
  - `status TEXT NOT NULL DEFAULT 'active'`: Checked in `('active', 'busy', 'serving', 'break', 'offline', 'disabled', 'available')`.
  - `enabled BOOLEAN NOT NULL DEFAULT TRUE`
  - `current_ticket_id UUID REFERENCES tickets(id) ON DELETE SET NULL`
  - `tickets_served_today INT NOT NULL DEFAULT 0`
  - `last_activity TIMESTAMPTZ DEFAULT NOW()`
  - `username TEXT`: Bound operator username.
  - `password TEXT`: Reversible encrypted operator password (migration 030).
  - `operator_login_token TEXT`: Opaque URL token for bound tablet/browser login (migration 016).
  - `settings JSONB NOT NULL DEFAULT '{"autoCall": true, "soundEnabled": true}'::jsonb`
  - `waiting_screen_settings JSONB NOT NULL DEFAULT '{}'::jsonb`
  - `is_deleted BOOLEAN NOT NULL DEFAULT FALSE`: Soft deletion flag.
  - `device_type TEXT NOT NULL DEFAULT 'counter_station'`
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- **Constraints / Unique Indexes**:
  - `idx_counters_dept_number_active UNIQUE (department_id, counter_number) WHERE is_deleted = FALSE AND department_id IS NOT NULL`
  - `idx_counters_general_number_active UNIQUE (counter_number) WHERE is_deleted = FALSE AND department_id IS NULL`
  - `idx_counters_operator_login_token_active UNIQUE (operator_login_token) WHERE is_deleted = FALSE AND operator_login_token IS NOT NULL`
- **Triggers**:
  - `trg_counters_updated_at`: `BEFORE UPDATE` -> `trigger_set_updated_at()`
  - `trg_outbox_counters`: `AFTER INSERT OR UPDATE OR DELETE` -> `fn_capture_sync_outbox()`

#### `dispensers`
Kiosk ticket printers.
- **Source Migration**: `001_initial_schema.sql`, `028`, `030`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Columns**: `dispenser_id TEXT NOT NULL UNIQUE`, `name TEXT NOT NULL`, `enabled BOOLEAN DEFAULT TRUE`, `username TEXT`, `password TEXT`, `device_token TEXT`, `device_login_token TEXT` (migration 028, unique active), `location TEXT`, `settings JSONB`, `status TEXT CHECK in ('online', 'offline', 'disabled')`, `is_deleted BOOLEAN DEFAULT FALSE`, `last_ping TIMESTAMPTZ`, `created_at`, `updated_at`.
- **Unique Indexes**: `idx_dispensers_device_login_token_active UNIQUE (device_login_token) WHERE is_deleted = FALSE AND device_login_token IS NOT NULL`.

#### `displays`
Waiting room, counter-top, and reception screens.
- **Source Migration**: `001_initial_schema.sql`, `017`, `028`, `039`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Columns**: `display_id TEXT NOT NULL UNIQUE`, `name TEXT NOT NULL`, `location TEXT`, `type TEXT CHECK in ('waiting', 'counter', 'department', 'central', 'reception', 'universal')`, `department_id UUID FK`, `counter_id UUID FK`, `enabled BOOLEAN DEFAULT TRUE`, `active BOOLEAN DEFAULT TRUE`, `status TEXT CHECK in ('online', 'offline', 'disabled')`, `current_content TEXT`, `settings JSONB`, `view_token TEXT` (migration 028, unique active), `is_deleted BOOLEAN DEFAULT FALSE`, `last_ping TIMESTAMPTZ`, `last_updated TIMESTAMPTZ`, `created_at`, `updated_at`.

#### `dispenser_departments` & `display_departments` & `display_counters`
Junction tables for M:N mapping of devices to queues and counters.
- `dispenser_departments`: `(dispenser_id, department_id)` UNIQUE, `sort_order INT`.
- `display_departments`: `(display_id, department_id)` UNIQUE.
- `display_counters`: `(display_id, counter_id)` UNIQUE.

---

### 3.2. Administrative & Identity Tables

#### `users`
Local user accounts (operators, receptionists, dispensers, administrators).
- **Source Migration**: `001_initial_schema.sql`, `012`, `030`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Columns**:
  - `username TEXT NOT NULL UNIQUE`
  - `password TEXT NOT NULL`: Bcrypt hash (or legacy SHA-256).
  - `encrypted_password TEXT`: AES-256-GCM encrypted credential vault (migration 030).
  - `role TEXT NOT NULL DEFAULT 'operator'`: Checked in `('admin', 'operator', 'dispenser', 'display', 'counter', 'reception', 'user')`.
  - `role_id UUID REFERENCES roles(id) ON DELETE SET NULL`
  - `counter_id UUID REFERENCES counters(id) ON DELETE SET NULL`
  - `dispenser_id UUID REFERENCES dispensers(id) ON DELETE SET NULL`
  - `department_id UUID REFERENCES departments(id) ON DELETE SET NULL`
  - `permissions JSONB NOT NULL DEFAULT '{...}'::jsonb`
  - `is_active BOOLEAN NOT NULL DEFAULT TRUE`
  - `is_deleted BOOLEAN NOT NULL DEFAULT FALSE`
  - `last_login TIMESTAMPTZ`, `login_attempts INT DEFAULT 0`, `lock_until TIMESTAMPTZ`, `session_expiry TIMESTAMPTZ`
  - `created_at`, `updated_at`
- **Unique Indexes**:
  - `idx_users_active_counter_id UNIQUE (counter_id) WHERE is_deleted = FALSE AND is_active = TRUE AND counter_id IS NOT NULL`: Strictly enforces 1 active operator per counter desk.

#### `user_sessions` & `user_refresh_tokens`
Session security and JWT token refresh ledger.
- `user_sessions`: `session_token TEXT NOT NULL UNIQUE`, `user_id UUID FK`, `ip_address`, `user_agent`, `expires_at`, `last_active_at`.
- `user_refresh_tokens`: `token TEXT NOT NULL UNIQUE`, `family_id TEXT` (migration 023), `user_id UUID FK`, `expires_at`, `revoked_at`.

#### `user_cloud_identity`
Maps local user identity to cloud Supabase Auth accounts without replicating passwords.
- **Source Migration**: `038_user_cloud_identity.sql`
- **Primary Key**: `local_user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE`
- **Columns**: `cloud_user_id UUID NOT NULL UNIQUE`, `username TEXT NOT NULL UNIQUE`, `created_at TIMESTAMPTZ`.

---

### 3.3. Auditing & Queue Maintenance Tables

#### `activities`
Local operational audit log.
- **Source Migration**: `001_initial_schema.sql`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Columns**: `ticket_id UUID FK`, `counter_id UUID FK`, `department_id UUID FK`, `user_id UUID FK`, `action TEXT NOT NULL`, `details TEXT`, `"user" TEXT DEFAULT 'system'`, `user_name TEXT`, `metadata JSONB DEFAULT '{}'::jsonb`, `timestamp TIMESTAMPTZ DEFAULT NOW()`, `created_at TIMESTAMPTZ DEFAULT NOW()`.
- **Trigger**: `trg_outbox_activities` -> `fn_capture_sync_outbox()` captures every activity row to outbox.

#### `qms_sequence_reset_requests` & `qms_sequence_reset_state`
Additive, non-destructive department sequence restart ledger (migration 033).
- `qms_sequence_reset_requests`: `id UUID PRIMARY KEY`, `admin_id UUID NOT NULL`, `selection UUID[] NOT NULL`, `created_at TIMESTAMPTZ`, `result JSONB NOT NULL`.
- `qms_sequence_reset_state`: `department_id UUID PRIMARY KEY REFERENCES departments(id)`, `reset_at TIMESTAMPTZ NOT NULL`, `request_id UUID REFERENCES qms_sequence_reset_requests(id)`.

#### `qms_pending_clear_requests`
Safe cancellation of unserved waiting tickets (migration 031).
- `id UUID PRIMARY KEY`, `admin_id UUID NOT NULL`, `selection JSONB NOT NULL`, `ticket_ids UUID[] NOT NULL`, `created_at TIMESTAMPTZ`, `expires_at TIMESTAMPTZ`, `completed_at TIMESTAMPTZ`, `result JSONB`.

#### `ticket_reset_idempotency` & `queue_maintenance_state` & `branch_reset_boundaries`
Legacy/global ticket clearing lock and reset boundary tracking.
- `ticket_reset_idempotency` (020): `request_id TEXT PRIMARY KEY`, `admin_id UUID`, `admin_username TEXT`, `status TEXT CHECK in ('in_progress', 'completed', 'failed')`, `tickets_cleared INT`, `departments_reset INT`, `counters_reset INT`, `backup_file TEXT`, `backup_checksum TEXT`, `response_payload JSONB`.
- `queue_maintenance_state` (020): `id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1)`, `is_maintenance_active BOOLEAN DEFAULT FALSE`, `operation TEXT`, `started_at TIMESTAMPTZ`, `started_by TEXT`, `updated_at TIMESTAMPTZ`.
- `branch_reset_boundaries` (022, 024): `branch_uuid UUID PRIMARY KEY`, `hospital_id UUID`, `last_ticket_reset_at TIMESTAMPTZ NOT NULL`, `reset_count INT DEFAULT 1`.

#### `registered_workstations` & `workstation_pairing_codes`
Authenticated local workstation fleet management (migration 036).
- `registered_workstations`: `id UUID PRIMARY KEY`, `device_id TEXT NOT NULL UNIQUE`, `device_name TEXT`, `device_role TEXT NOT NULL`, `hostname TEXT`, `ip_address TEXT`, `software_version TEXT`, `status TEXT DEFAULT 'pending' CHECK in ('pending', 'approved', 'disabled', 'rejected')`, `device_token_hash TEXT`, `assigned_entity_type TEXT`, `assigned_entity_id TEXT`, `last_heartbeat_at TIMESTAMPTZ`, `last_seen_at TIMESTAMPTZ`, `approved_at TIMESTAMPTZ`, `approved_by TEXT`.
- `workstation_pairing_codes`: `id UUID PRIMARY KEY`, `code TEXT NOT NULL UNIQUE`, `expires_at TIMESTAMPTZ`, `created_by TEXT`, `used_at TIMESTAMPTZ`, `used_by_device_id TEXT`.

---

### 3.4. Transactional Outbox & Cloud Synchronization Tables

#### `sync_outbox`
Authoritative local outbox capturing database row mutations.
- **Source Migration**: `007_sync_outbox.sql`, `010_sync_outbox_backoff.sql`.
- **Primary Key**: `id BIGSERIAL PRIMARY KEY`
- **Columns**:
  - `operation_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE`: Globally unique event idempotency identifier.
  - `entity_type TEXT NOT NULL`: Name of table (`ticket`, `counter`, `department`, `dispenser`, `display`, `user`, `system_settings`, `activity`).
  - `entity_id UUID NOT NULL`: Primary key of modified entity row.
  - `operation TEXT NOT NULL`: `'INSERT'`, `'UPDATE'`, or `'DELETE'`.
  - `payload JSONB NOT NULL`: Full row snapshot captured at time of transaction commit.
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - `synced_at TIMESTAMPTZ`: NULL indicates pending transmission. Set to `NOW()` when confirmed by cloud.
  - `sync_attempts INT NOT NULL DEFAULT 0`
  - `last_sync_error TEXT`: Text message of last failure.
  - `last_sync_attempt_at TIMESTAMPTZ`
  - `next_retry_at TIMESTAMPTZ`: Exponential backoff timestamp (migration 010).
  - `status VARCHAR(20) DEFAULT 'pending'`: `'pending'`, `'synced'`, `'blocked'`, or `'reconciled'`.
- **Indexes**:
  - `idx_outbox_pending ON sync_outbox (synced_at) WHERE synced_at IS NULL`
  - `idx_outbox_pending_retry ON sync_outbox (synced_at, next_retry_at, status) WHERE synced_at IS NULL`
  - `idx_outbox_operation_id ON sync_outbox (operation_id)`
  - `idx_outbox_entity ON sync_outbox (entity_type, entity_id)`

#### `sync_progress`
Tracks high-water mark of cloud replication.
- **Source Migration**: `007_sync_outbox.sql`.
- **Primary Key**: `id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1)`
- **Columns**: `last_synced_outbox_id BIGINT NOT NULL DEFAULT 0`, `last_sync_at TIMESTAMPTZ`, `sync_state TEXT NOT NULL DEFAULT 'idle'`, `updated_at TIMESTAMPTZ`.

#### `head_office_config`
Configuration for optional metrics push client.
- **Source Migration**: `015_head_office_connection.sql`.
- **Primary Key**: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- **Columns**: `branch_uuid UUID NOT NULL UNIQUE DEFAULT gen_random_uuid()`, `enabled BOOLEAN NOT NULL DEFAULT FALSE`, `service_url TEXT`, `display_name TEXT NOT NULL DEFAULT 'Razi Hospital'`, `pairing_status TEXT NOT NULL DEFAULT 'unpaired' CHECK in ('unpaired', 'pending', 'paired', 'error')`, `pairing_code TEXT`, `pairing_token TEXT`, `pairing_expires_at TIMESTAMPTZ`, `last_sync_at TIMESTAMPTZ`, `last_error TEXT`, `created_at`, `updated_at`.
