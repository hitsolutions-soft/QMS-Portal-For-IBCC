# Branch Authentication Design: Secure Credential Management & Windows DPAPI

**Document Version**: 1.0.0  
**Phase**: Phase 02 — Secure Multi-Branch Synchronization  
**Target Systems**: Branch On-Premises Servers (Windows/Electron/Node.js) & Head Office Portal  
**Date**: November 2026  
**Status**: Authoritative Architectural Standard  

---

## 1. Security Context & Threat Model

In the legacy implementation, local branch nodes stored the central Supabase `SUPABASE_SERVICE_ROLE_KEY` in local plain-text `.env` configuration files. This represented a critical architectural risk:
1. **Global Compromise Blast Radius**: The service role key bypasses PostgreSQL Row Level Security (RLS). A breach of any single physical branch machine (or inspection of its local filesystem) would grant total read/write/delete access across all branches in the cloud database.
2. **Zero Revocation Granularity**: Revoking a compromised service role key requires rotating the cloud master secret and manually reconfiguring every active hospital branch simultaneously, causing immediate systemic downtime.
3. **Electron Renderer Vulnerability**: In Electron-based desktop deployments, configuration variables loaded into the browser/renderer process can be extracted via Chrome DevTools or memory dumps.

### Phase 02 Security Mandates

To remediate these risks permanently:
- **Zero Central Key Distribution**: Central Supabase Service Role keys are **never** shared with or stored on branch installations.
- **Independent, Revocable Credentials**: Each physical branch server instance is assigned a unique, cryptographic installation key (`inst_live_<random_bytes>`).
- **Cryptographic Hashing at Rest in Cloud**: The cloud database stores only a SHA-256 hash of the key (`api_key_hash`), preventing key exposure even if the cloud database backups are inspected.
- **Hardware/OS Protection via Windows DPAPI**: On Windows branch servers, the installation secret is encrypted at rest using the Windows Data Protection API (DPAPI).
- **Process Isolation**: The branch sync service executes strictly within the Node.js background process / Electron main process. Credentials are never made accessible to the web renderer.

---

## 2. Branch Installation Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Registered: Head Office Admin registers installation
    Registered --> Active: Generated API key deployed to branch server
    Active --> Suspended: Admin temporarily suspends branch sync
    Suspended --> Active: Admin reactivates installation
    Active --> KeyRotated: Zero-downtime key rotation executed
    KeyRotated --> Active: Branch switches to new key
    Active --> Revoked: Admin permanently revokes installation
    Suspended --> Revoked: Permanent decommissioning
    Revoked --> [*]: Cryptographically invalid forever
```

### 2.1. Registration (`admin_register_branch_installation`)
- **Actor**: Super Admin or Head Office Admin with verified MFA session (`is_aal_sufficient()`).
- **Inputs**:
  - `p_branch_id`: UUID of registered branch hospital.
  - `p_installation_code`: Human-readable server tag (e.g. `lahore-main-server-01`).
  - `p_display_name`: Descriptive name (e.g. `"Lahore General Hospital — Main Rack Server"`).
  - `p_raw_api_key`: Cryptographically secure random token (64 hex characters with prefix `inst_live_`).
- **Storage**:
  - The raw key is hashed using SHA-256: `encode(sha256(p_raw_api_key::bytea), 'hex')`.
  - Prefix (`inst_live_` + first 6 hex characters) is recorded in `api_key_prefix` for operator identification.
  - Initial status is set to `'active'`.
  - Comprehensive audit log entry recorded in `public.audit_logs`.

### 2.2. Activation & Verification
- When the branch server initializes, it executes a handshake ping to `/functions/v1/branch-sync-ingest` with an empty event batch.
- The cloud verifies the key hash and returns `200 OK` with `accepted_count: 0`.
- Cloud updates `last_heartbeat_at` and `last_ip_address` in `public.branch_installations`.

### 2.3. Zero-Downtime Key Rotation (`admin_rotate_installation_key`)
- When a credential reaches its scheduled rotation window (e.g., 90 days) or after operator personnel departure:
  1. Super Admin issues `admin_rotate_installation_key` generating a new key pair.
  2. The cloud updates `api_key_hash` to the new secret and updates `api_key_prefix`.
  3. The branch installation replaces its local DPAPI-encrypted token.

### 2.4. Immediate Revocation (`admin_revoke_branch_installation`)
- If a physical server is stolen, decommissioned, or suspected of compromise:
  1. Head Office Administrator invokes `admin_revoke_branch_installation(p_installation_id, p_reason)`.
  2. Status transitions to `'revoked'`, and `revoked_at` timestamp is set.
  3. The Edge Function rejects all subsequent calls with HTTP 403 Forbidden.
  4. Any subsequent attempt triggers an alert in `public.audit_logs`.

---

## 3. Credential Protection at Rest: Windows DPAPI

On Windows-based hospital servers (standard deployment target for Hospital-QMS Electron nodes), credentials must never be stored in plaintext configuration files.

### 3.1. Windows DPAPI Architecture

```mermaid
flowchart TD
    subgraph App["Branch Electron / Node.js Main Process"]
        RawKey["Raw Installation Secret\n(inst_live_...)"]
        VaultService["Local Credential Vault Service\n(services/branchVault.js)"]
    end

    subgraph OS["Windows Operating System Security Boundary"]
        DPAPI["Windows Data Protection API (DPAPI)\nCryptProtectData / CryptUnprotectData"]
        MachineMasterKey["LSA Machine Master Key\n(Protected by TPM / System Keyring)"]
        DPAPI --> MachineMasterKey
    end

    subgraph Disk["Local File System"]
        EncryptedBlob["vault/branch_credentials.bin\n(DPAPI Encrypted Ciphertext)"]
    end

    RawKey -->|Save Key on Provisioning| VaultService
    VaultService -->|CryptProtectData(DATA_BLOB, MachineScope)| DPAPI
    DPAPI -->|Ciphertext| EncryptedBlob

    EncryptedBlob -->|Read at Boot| VaultService
    VaultService -->|CryptUnprotectData(DATA_BLOB)| DPAPI
    DPAPI -->|Decrypted Secret into Memory Only| RawKey
```

### 3.2. Implementation Mechanism
Windows DPAPI (`CryptProtectData` and `CryptUnprotectData`) binds decryption to either the specific Windows User Account (`CRYPTPROTECT_UI_FORBIDDEN`) or the specific Local Machine (`CRYPTPROTECT_LOCAL_MACHINE`).

- **Entropy Salting**: An optional application-specific cryptographic salt is passed as `pOptionalEntropy` so that another application executing under the same user account cannot decrypt the blob.
- **Node.js Integration**:
  In Node.js on Windows, DPAPI is invoked either via a native C++ addon (e.g. `@el3um4s/node-dpapi`) or via PowerShell / .NET `System.Security.Cryptography.ProtectedData`:
  ```powershell
  # PowerShell DPAPI encryption helper
  Add-Type -AssemblyName System.Security
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($rawKey)
  $encrypted = [System.Security.Cryptography.ProtectedData]::Protect(
    $bytes, 
    $entropyBytes, 
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  [System.IO.File]::WriteAllBytes($vaultPath, $encrypted)
  ```
- **Fallback for Non-Windows Development**:
  In local macOS/Linux development environments, an AES-256-GCM encrypted vault file with a locally stored permission-restricted key (`chmod 600`) is used as a drop-in fallback, matching the existing `backend/config/vault.key` pattern.

---

## 4. Secret Isolation & Process Separation in Electron

### 4.1. Separation of Concerns
```
+-------------------------------------------------------------+
| Electron Architecture                                       |
|                                                             |
| +-------------------------+     +-------------------------+ |
| | Renderer Process (UI)   |     | Main Process (Node.js)  | |
| |                         |     |                         | |
| | - HTML / React / CSS    |     | - Sync Background Worker| |
| | - Operator UI           |     | - DPAPI Vault Access    | |
| | - Kiosk Screen          |     | - HTTPS Network Client  | |
| |                         |     |                         | |
| | NO CREDENTIAL ACCESS    |     | HOLDS IN-MEMORY SECRET  | |
| +-------------------------+     +-------------------------+ |
|              |                               |              |
|              +------- IPC Handlers ----------+              |
|                      (Read-Only Sync Status)                |
|                      (Never passes API key)                 |
+-------------------------------------------------------------+
```

### 4.2. Concrete Protection Rules
1. **Renderer Exclusion**: `contextBridge.exposeInMainWorld` must **never** expose the installation key, key hash, or DPAPI decrypt functions to the Electron renderer window.
2. **IPC Sanitization**: IPC status channels (e.g. `ipcRenderer.invoke('get-sync-status')`) return only operational status:
   ```json
   {
     "connected": true,
     "pendingCount": 3,
     "lastSyncTime": "2026-11-20T10:35:00Z",
     "installationPrefix": "inst_live_a1b2c3"
   }
   ```
3. **No Web Storage**: Neither `localStorage`, `sessionStorage`, nor `IndexedDB` in the browser may contain installation secrets.
4. **Log Redaction**: Winston/Morgan loggers on the branch must filter out `x-branch-key` headers and `inst_live_` patterns before writing to log files.

---

## 5. Branch Identity Enforcement Matrix

| Attempted Operation | Gateway Validation | Result |
|---|---|---|
| Request missing `x-branch-key` | Header check | **401 Unauthorized** |
| Request with invalid / altered key | SHA-256 hash lookup in `branch_installations` | **401 Unauthorized** |
| Request from suspended installation | Status check: `status == 'suspended'` | **403 Forbidden** (`"Installation is suspended"`) |
| Request from revoked installation | Status check: `status == 'revoked'` | **403 Forbidden** (`"Installation has been revoked"`) |
| Event declaring `branch_id` different from installation | Cross-branch validation | **403 Forbidden** (`"Cross-branch event injection prohibited"`) |
| Event payload containing `patient_name` or `phone` | PII regex / key scan | **422 Unprocessable** (`"Payload contains prohibited PII"`) |
| Event payload containing `password` or `vault` data | Secret regex / key scan | **422 Unprocessable** (`"Payload contains sensitive secrets"`) |
| Replayed event with already-ingested `event_id` | `ON CONFLICT (event_id) DO NOTHING` | **200 OK** (Idempotent ACK in `accepted_ids`) |
| Out-of-order event with lower sequence number | `aggregate_sequence < current_sequence` | **200 OK** (Recorded in journal, projection untouched) |
