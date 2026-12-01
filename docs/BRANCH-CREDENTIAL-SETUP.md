# Branch Credential Setup & Windows DPAPI Vault Guide

**Document Version:** 1.0.0  
**Target Installation:** IBCC Regional Offices & Hospital QMS Branches  
**Reference Branch:** IBCC Lahore (`4a917d54-a1f8-49b9-b770-afc0bf8736b0`)  
**Security Classification:** Confidential / Operational Security  

---

## 1. Executive Security Architecture

Branch installations authenticate to the Central Head Office Portal via **dedicated, revocable installation tokens** (`inst_live_<prefix>_<random_hex>`).

To guarantee defense-in-depth and comply with enterprise security constraints:
1. **Never Distribute Service Role Keys:** Branch servers never possess Supabase Service Role keys, master database passwords, or broad cloud administrative permissions.
2. **Windows DPAPI Encryption at Rest:** On Windows workstations, installation tokens are encrypted using the Windows Data Protection API (`System.Security.Cryptography.ProtectedData`) under `DataProtectionScope.CurrentUser` with domain/machine-specific cryptographic entropy.
3. **Memory Isolation & Process Boundary:** Plaintext keys reside strictly inside the isolated Node.js backend process memory. Plaintext keys are **never** passed to Electron renderer processes, IPC channels, browser `localStorage`, or web storage.
4. **Log Redaction:** All diagnostic endpoints, audit logs, and console error traces automatically redact secret material (e.g. `inst_live_lahore_01a2... -> inst_live_lahore_...e8f9`).

---

## 2. Vault Storage & File Permissions

### 2.1 File Location Hierarchy
The branch vault resolves its encrypted file in the following priority order:
1. `C:\ProgramData\HospitalQMS-IBCC-Lahore\vault\branch_installation.dpapi` (Standard Production Service Path)
2. `C:\ProgramData\HitzQMS\vault\branch_installation.dpapi` (Multi-branch ProgramData Path)
3. `<backend_root>\data\vault\branch_installation.dpapi` (Development/Testing Fallback)

### 2.2 Vault Envelope Format
The file on disk contains a structured JSON envelope storing the Base64-encoded DPAPI ciphertext:

```json
{
  "version": "1.0.0",
  "mode": "windows_dpapi",
  "ciphertext": "AQAAANCMnd8BFdERjHoAwE/Cl+sBAAAA...",
  "savedAt": "2026-11-21T07:44:31.000Z"
}
```

### 2.3 Filesystem Access Control Lists (ACLs)
The `.dpapi` file is created with Windows file mode `0o600` (Read/Write strictly restricted to the user profile running the Node.js backend service). Even administrators browsing the file system cannot decrypt the ciphertext without the specific user account session key.

---

## 3. Workstation Hardware & Identity Binding

Windows DPAPI derives its master decryption key from:
- The Windows User Security Identifier (SID).
- The Windows Local Security Authority (LSA) machine secret stored in the TPM/Registry.
- The branch vault entropy salt (`hitzqms-ibcc-lahore-branch-vault-v1`).

### Implications:
- **Physical Drive Theft:** If the physical hard drive is removed and attached to another PC, decryption will immediately fail with `CryptographicException`.
- **Different Windows User:** If the backend service is switched from `LOCALSYSTEM` to a standard user account (or vice versa), the new account cannot read the existing vault file.
- **Image Cloning:** Cloning a Windows disk image to another workstation invalidates the DPAPI envelope because the hardware machine GUID differs.

---

## 4. Initial Workstation Enrollment

To provision a newly installed branch server:

1. **Generate Installation Key in Head Office Portal:**
   A Head Office Super Administrator navigates to **Branches > Installations** and creates an installation entry:
   - Branch: `IBCC Lahore Regional Office`
   - Installation Code: `lahore-main-server`
   - Description: `Primary Queue Management Server Workstation`
   - Generates API Key: `inst_live_lahore_<hex_token>`

2. **Execute Provisioning on Branch Server:**
   From an elevated PowerShell terminal under the service account running Hospital QMS:

   ```powershell
   Set-Location "<BRANCH_QMS_INSTALL_DIR>\backend"
   node -e "
     const branchVault = require('./services/branchVault');
     branchVault.saveCredentials({
       installationId: '57e42cd5-fa95-4ab8-936f-237f468013bf',
       branchId: '4a917d54-a1f8-49b9-b770-afc0bf8736b0',
       apiKey: 'inst_live_lahore_01a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9',
       endpoint: 'https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest'
     });
     console.log('✅ Branch vault enrolled successfully via DPAPI');
   "
   ```

3. **Verify Enrollment & Connectivity:**
   ```powershell
   node -e "
     const publisher = require('./services/headOfficeSyncPublisher');
     publisher.checkConnectivity().then(online => console.log('Connectivity:', online));
   "
   ```

---

## 5. Credential Rotation Guide

Credential rotation is recommended periodically (every 90 days) or immediately if a workstation technician departs or an unauthorized host access is suspected.

### Zero-Downtime Rotation Procedure:
1. **Head Office Portal:** Execute `admin_rotate_installation_key(p_installation_id)`:
   - Generates a new installation token.
   - Updates `api_key_hash` in `branch_installations`.
   - Records key version and rotation timestamp.
2. **Branch Workstation:** Apply new token using `branchVault.rotateCredentials`:
   ```javascript
   const branchVault = require('./services/branchVault');
   branchVault.rotateCredentials('inst_live_lahore_new_token_here...');
   ```
3. **Automatic Cache Busting:** `rotateCredentials` immediately encrypts the new key via DPAPI, writes to disk, and updates the in-memory cache without requiring a server reboot.
4. **Verification:** The next sync heartbeat validates the new key against `branch-sync-ingest`.

---

## 6. Disaster Recovery & Machine Replacement

If a branch server workstation experiences physical hardware failure, motherboard replacement, or Windows OS reinstallation:

1. **Do NOT Re-use Old DPAPI Files:** Copying `branch_installation.dpapi` from a backup to new hardware will fail because the DPAPI machine binding is invalid.
2. **Head Office Revocation & Re-issue:**
   - In Head Office Portal, mark the old installation status as `revoked`.
   - Create a replacement installation (e.g. `lahore-main-server-r2`) under the permanent branch UUID (`4a917d54-a1f8-49b9-b770-afc0bf8736b0`).
3. **Provision Replacement Workstation:** Run the provisioning command with the newly issued credentials.
4. **Re-sync Existing Outbox:** The newly provisioned workstation connects to the existing local PostgreSQL database on port 5435. The publisher will inspect `head_office_sync_delivery`, detect any uncommitted historical records, and drain them to the cloud with complete sequence fidelity.
