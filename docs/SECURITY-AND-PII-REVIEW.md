# Security and PII Review: Branch-to-Cloud Data Minimization

**Document Purpose**: Security audit, Personally Identifiable Information (PII) inventory, credential risk analysis, and data minimization policy for synchronizing Hospital-QMS branch data to the QMS Head Office Portal.  
**Source Path**: `<BRANCH_QMS_REPO>/backend/`  
**Target Ingestion Target**: `QMS Head Office Portal`  
**Audit Date**: November 2026  
**Operating Mode**: READ-ONLY Technical Audit  

---

## 1. Regulatory Context & Minimization Objectives

The QMS Head Office Portal is a centralized cloud reporting and management portal aggregating data across hospital and clinic branches. Under healthcare privacy principles (HIPAA Safe Harbor, GDPR Data Minimization, and local healthcare privacy standards):
1. **Local Authoritative Authority**: The branch local PostgreSQL database is the clinical and operational authority. All user logins, operator credentials, patient interactions, and thermal printing occur locally.
2. **Principle of Data Minimization**: Only the minimum data strictly necessary for cross-branch operational analytics, queue load balancing, and administrative governance may leave the local branch perimeter.
3. **Strict Credential Containment**: Passwords, encryption keys, hardware tokens, and active session tokens must **never** be transmitted or stored in the cloud.

---

## 2. Exhaustive Branch Data Classification Inventory

| Table | Column | Classification | Sensitivity | Cloud Sync Action | Rationale |
|---|---|---|---|---|---|
| `patients` | `name` | Direct PII | **High** | **OMIT / NEVER SYNC** | Patient identity must remain confidential within the local hospital boundary. |
| `patients` | `phone` | Direct PII | **High** | **OMIT / NEVER SYNC** | Mobile phone numbers are direct personal identifiers. |
| `patients` | `email` | Direct PII | **High** | **OMIT / NEVER SYNC** | Email addresses are direct personal identifiers. |
| `patients` | `national_id` | Sensitive Gov ID (CNIC) | **Critical** | **OMIT / NEVER SYNC** | National identity numbers carry extreme identity theft risks. |
| `patients` | `date_of_birth` | Demographic PII | **Medium** | **OMIT / REDACT** | Exact birth dates constitute PII; age bracket can be computed locally if needed. |
| `patients` | `gender` | Demographic | **Low** | **Optional Pseudonymized** | Allowed if aggregated for demographic reporting; omit if unneeded. |
| `tickets` | `patient_name` | Direct PII | **High** | **OMIT / STRIP** | Free-text name entered at kiosk or desk. Stripped in `_cleanPayload`. |
| `tickets` | `patient_phone` | Direct PII | **High** | **OMIT / STRIP** | SMS/contact number. Stripped in `_cleanPayload`. |
| `tickets` | `ticket_number` | Operational Pseudonym | **Low** | **ALLOW** | Synthetic queue token (e.g. `A001`). Reusable daily; not identifiable alone. |
| `tickets` | `patient_id` | Indirect Pseudonym | **Medium** | **HASH / OMIT** | Foreign key to `patients.id`. Replace with salted cryptographic hash if tracked. |
| `users` | `password` | Secret / Auth Credential | **Critical** | **STRICT PROHIBITION** | Bcrypt hash. Never transmitted to cloud. PostgREST column made nullable in cloud. |
| `users` | `encrypted_password` | Vault Secret (AES-256-GCM) | **Critical** | **STRICT PROHIBITION** | Reversible vault secret for local operator autologin. Must never leave local disk. |
| `users` | `username` | System Identifier | **Low** | **ALLOW** | Required for auditing which operator served a ticket. |
| `counters` | `password` | Vault Secret (AES-256-GCM) | **Critical** | **STRICT PROHIBITION** | Credential vault column. Stripped in `_cleanPayload`. |
| `counters` | `operator_login_token` | Secret Access Link | **High** | **OMIT / STRIP** | Opaque token allowing operator desk login on LAN. Never expose to cloud. |
| `dispensers` | `password` | Vault Secret | **Critical** | **STRICT PROHIBITION** | Credential vault column. Stripped in `_cleanPayload`. |
| `dispensers` | `device_token` | Auth Token | **Critical** | **STRICT PROHIBITION** | Hardware authentication token. Stripped in `_cleanPayload`. |
| `dispensers` | `device_login_token` | Secret Access Link | **High** | **OMIT / STRIP** | Kiosk launcher token. Stripped in `_cleanPayload`. |
| `displays` | `view_token` | Secret Access Link | **High** | **OMIT / STRIP** | Display URL token. Stripped in `_cleanPayload`. |
| `user_sessions` | `session_token` | Active Auth Token | **Critical** | **NEVER SYNC** | Table excluded entirely from cloud sync. |
| `user_refresh_tokens` | `token` | Refresh Token | **Critical** | **NEVER SYNC** | Table excluded entirely from cloud sync. |
| `activities` | `details` | Unstructured Audit Log | **Medium** | **INSPECT / SANITIZE** | Contains strings like `"Ticket A001 issued for OPD"`. Must not embed patient names. |
| `activities` | `user_name` | Audit Actor Name | **Low** | **ALLOW** | Operator display name for audit attribution. |

---

## 3. Analysis of Existing Branch Sanitization

In `backend/services/syncService.js`, the local branch implementation already enforces a defense-in-depth sanitization filter before generating PostgREST payloads:

```javascript
/** Fields that must never leave the local authority via cloud sync upserts. */
const CLOUD_SYNC_EXCLUDED_FIELDS = Object.freeze([
  'password',
  'device_token',
  'device_login_token',
  'view_token',
  'patient_name',
  'patient_phone'
]);

_cleanPayload(entityType, payload, operation = null) {
  // 1. Drops any column not in the strict TABLE_COLUMNS whitelist
  // 2. Explicitly deletes password for users
  // 3. Omits patient_name, patient_phone from tickets
}
```

### Critical Audit Findings on Existing Sanitization:
1. **`patients` Table Exclusion**: The `patients` table is intentionally **omitted entirely** from `TABLE_COLUMNS` whitelist in `syncService.js`. The local branch never attempts to replicate the `patients` table to the cloud.
2. **`tickets` Free-Text PII**: `tickets.patient_name` and `tickets.patient_phone` are excluded in `CLOUD_SYNC_EXCLUDED_FIELDS` and stripped prior to cloud transmission.
3. **`users.password` Nullability Strategy**: In migration `038_user_cloud_identity.sql`, the branch introduced `user_cloud_identity` to map local users to cloud users. For cloud tables that have a `NOT NULL` constraint on `users.password`, the branch architecture explicitly requires making `users.password` nullable in cloud replicas rather than sending a dummy or default password.
4. **Credential Vault**: Migration `030_authenticated_credential_vault.sql` introduced AES-256-GCM encryption for stored device and counter passwords on disk (`vault.key`). These encrypted fields (`encrypted_password`, `counters.password`, `dispensers.password`) are stripped and never synced.

---

## 4. Head Office Cloud Ingestion Boundary Rules

To ensure compliance with `BRANCH-SYNC-CONTRACT.md`, the Head Office Portal ingestion gateway must enforce the following security boundaries:

```mermaid
flowchart LR
    subgraph Branch["Local Branch Hospital Network"]
        direction TB
        LocalPG[("Local PostgreSQL\n(Authoritative)")]
        LocalOutbox["sync_outbox\n(Local Transaction)"]
        Sanitizer["Event Sanitizer\n(Stripping PII & Secrets)"]
        LocalPG -->|Trigger| LocalOutbox
        LocalOutbox --> Sanitizer
    end

    subgraph Transport["Encrypted Transport (TLS 1.3)"]
        Sanitizer -->|Mutual TLS / API Key| IngestionAPI["Cloud Ingestion Gateway\n(Edge Functions / RPC)"]
    end

    subgraph CloudPortal["Head Office Portal Cloud"]
        direction TB
        AuthCheck{"Installation\nAuth Verified?"}
        PayloadValidator{"Payload\nPII Free?"}
        CloudDB[("Cloud Database\n(Audited & RLS Enforced)")]
        
        IngestionAPI --> AuthCheck
        AuthCheck -- Yes --> PayloadValidator
        AuthCheck -- No --> Reject401["Reject (401/403)"]
        PayloadValidator -- Valid --> CloudDB
        PayloadValidator -- Contains PII --> Reject422["Quarantine & Reject (422)"]
    end
```

### Boundary Rule 1: Independent Installation Authentication
- Cloud ingestion authenticates the **branch installation identity** (`branch_id` and signed installation token / API key) at the transport/gateway layer.
- The installation identity is authenticated independently of the event payload content.

### Boundary Rule 2: Rejection of Unauthorized PII Fields
The cloud schema validator must enforce strict schema rejection (HTTP 422 Unprocessable Entity) if any payload contains:
- `patient_name`, `name`
- `patient_phone`, `phone`
- `national_id`, `cnic`
- `email`
- `password`, `hash`, `token`, `secret`

### Boundary Rule 3: Opaque Tracking Tokens
For the future QR public tracking capability:
- The branch or cloud must generate an **opaque, unguessable tracking token** (e.g. 128-bit cryptographically random token).
- Public tracking status queries must use this token alone.
- Internal database IDs (`tickets.id`, `patient_id`) and medical department IDs must never be exposed to public web clients.
