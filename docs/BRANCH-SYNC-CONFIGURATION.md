# Branch Synchronization Configuration & Operations Manual

**Document Version:** 1.0.0  
**Target Systems:** QMS Head Office Portal / Hospital QMS Branch Backend  
**Reference Installation:** IBCC Lahore Regional Office  
**Module:** `headOfficeSyncPublisher.js` & `branch-sync-ingest`  

---

## 1. Architectural Overview

The Phase 03 synchronization engine operates as a non-blocking, local-first transactional outbox publisher. 

```mermaid
flowchart LR
    subgraph Local Branch Workstation
        Clinic[Local Clinic Activity] -->|Transaction| LocalDB[(PostgreSQL 5435)]
        LocalDB -->|Writes outbox row| Outbox[(sync_outbox)]
        Publisher[Head Office Sync Publisher] -->|Read Uncommitted| Outbox
        Publisher -->|Track Status| DeliveryTable[(head_office_sync_delivery)]
    end

    subgraph Cloud Gateway
        Publisher -->|HTTPS Batch POST| EdgeFn[branch-sync-ingest]
        EdgeFn -->|Validate & Ingest| CloudJournal[(public.ingested_events)]
        EdgeFn -->|Realtime Projections| Projections[(Daily Summaries & Counters)]
        EdgeFn -->|Return accepted_ids| Publisher
    end
```

### Key Properties:
- **Zero Local Mutation Blocking:** Local ticketing, counter calls, and prints commit instantly without waiting for cloud HTTPS round-trips.
- **Two-Way Delivery Commitment:** An outbox row is ONLY marked `delivered` when its `operation_id` is explicitly returned in `accepted_ids` by the cloud gateway.
- **Independent Tracking:** Uses `head_office_sync_delivery` to track sync progress without modifying legacy Supabase sync timestamps (`sync_outbox.synced_at`).

---

## 2. Configuration Parameters & Tuning

Configuration is managed dynamically through runtime options and environment variables.

| Parameter | Default | Recommended Production | Description |
| :--- | :--- | :--- | :--- |
| `DEFAULT_BATCH_SIZE` | `25` | `25`–`50` | Maximum number of outbox rows processed in a single HTTPS batch. Enforced cloud ceiling is 100. |
| `DEFAULT_INTERVAL_MS` | `5000` (5s) | `5000` (5s) | Periodic outbox polling interval when connected. |
| `DEFAULT_PROBE_INTERVAL_MS` | `10000` (10s) | `10000` (10s) | Frequency of lightweight heartbeat ping to detect link restoration. |
| `QMS_DISABLE_CLOUD_SYNC` | `0` | `0` (or `1` for isolation) | Emergency kill-switch. When set to `1`, cloud sync loop is completely suppressed. |
| `HTTPS Timeout` | `15000` (15s) | `15000` (15s) | Socket timeout for ingestion gateway POST requests. |

---

## 3. Diagnostic APIs & Local Visibility

Local technicians, IT officers, and Electron administrative screens inspect synchronization health via authenticated endpoints that **never leak plaintext credentials**.

### 3.1 Lightweight Status Check
- **Endpoint:** `GET /api/sync/head-office-status`
- **Access:** Local administrative users or diagnostic tools
- **Sample Output:**
```json
{
  "success": true,
  "configured": true,
  "isOnline": true,
  "isSyncing": false,
  "isRevoked": false,
  "lastError": null,
  "lastErrorAt": null,
  "lastSyncAttemptAt": "2026-11-21T09:10:51.100Z",
  "lastSuccessfulSyncAt": "2026-11-21T09:10:51.350Z",
  "consecutiveErrors": 0,
  "backoffDelayMs": 0,
  "nextRetryAttemptAt": null,
  "credentials": {
    "installationId": "57e42cd5-fa95-4ab8-936f-237f468013bf",
    "branchId": "4a917d54-a1f8-49b9-b770-afc0bf8736b0",
    "apiKey": "inst_live_lahore...e8f9",
    "endpoint": "https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest"
  }
}
```

### 3.2 Detailed Diagnostic Report
- **Endpoint:** `GET /api/settings/head-office/cloud-sync-status`
- **Access:** Requires Administrator JWT (`authenticateToken`, `requireAdmin`)
- **Sample Output:**
```json
{
  "success": true,
  "diagnostics": {
    "configured": true,
    "isOnline": true,
    "isSyncing": false,
    "isRevoked": false,
    "lastError": null,
    "lastSuccessfulSyncAt": "2026-11-21T09:10:51.350Z",
    "credentials": {
      "installationId": "57e42cd5-fa95-4ab8-936f-237f468013bf",
      "branchId": "4a917d54-a1f8-49b9-b770-afc0bf8736b0",
      "apiKey": "inst_live_lahore...e8f9",
      "endpoint": "https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest"
    },
    "outboxStats": {
      "pendingCount": 0,
      "deliveredCount": 18,
      "blockedCount": 0,
      "totalDeliveredEvents": 18,
      "lastSyncAt": "2026-11-21T09:10:51.350Z",
      "syncState": "idle"
    }
  }
}
```

---

## 4. Error Codes & Interpretation

| Status / Code | Cause | Immediate System Action | Resolution Action |
| :--- | :--- | :--- | :--- |
| `HTTP 401 Unauthorized` | Invalid or corrupt installation token in vault. | Sync pauses; `lastError` logged. | Rotate installation key in portal and run `branchVault.rotateCredentials`. |
| `HTTP 403 Forbidden: Cross-branch spoofing rejected` | Event declared a `branch_id` different from enrolled installation. | Event blocked in outbox; `attempts` incremented. | Verify database `system_settings.branch_uuid` matches Head Office registration. |
| `HTTP 403 Forbidden: Revoked` | Installation marked `revoked` in Central Portal. | Permanent halt of publisher loop; `isRevoked = true`. | Contact Head Office Admin to restore or re-enroll installation. |
| `HTTP 422 Unprocessable Entity: Prohibited PII` | Event payload contains restricted field (e.g. `patient_name`, `phone`, `cnic`). | Batch quarantined; individual records marked failure with error. | Inspect local outbox mapper; ensure `sanitizePayload()` is applied. |
| `HTTP 400 Bad Request: Batch exceeds limit` | Submission array has > 100 events. | Batch rejected; retried with smaller window. | Ensure publisher batch limit is set to $\le 50$. |
| `network_error / ETIMEDOUT` | Branch ISP or WAN connectivity outage. | Exponential backoff with random jitter ($2^n \times 1000$ ms, capped at 300s). | Zero manual action needed; auto-recovers when internet returns. |

---

## 5. Emergency Isolation Procedures

### Scenario A: Branch WAN Outage
If the branch internet goes down:
- The QMS continues serving patients locally without interruption.
- The publisher enters backoff probe mode.
- When internet restores, the publisher burst-drains all accumulated events in chronological sequence.

### Scenario B: Cloud Ingestion Maintenance / Temporary Isolation
If Head Office requests immediate isolation of a branch:
1. Set environment variable: `QMS_DISABLE_CLOUD_SYNC=1`.
2. Or invoke `/api/settings/head-office` with `{ "enabled": false }`.
3. The publisher will stop all outbound HTTP calls immediately.
4. When maintenance completes, re-enable to resume ingestion without duplicate tickets or dropped data.
