# Public QR Queue Tracking Architecture Specification

**Project:** QMS Head Office Portal  
**Domain:** Citizen Queue Tracking & Privacy Protection  
**Document Version:** 1.0.0 (Production Blueprint)

---

## 1. Objective & Architecture Overview

The Public QR Queue Tracking system allows citizens to scan a printed QR code on their thermal paper slip and monitor their queue position, estimated waiting time, and current serving ticket on their smartphone in real time without downloading an app or logging in.

### Core Architecture
- **Public URL Format:** `https://YOUR-VERCEL-DOMAIN/track/:opaque_token`
- **Hosted Frontend:** Vercel Hobby Edge Network (React Single Page Application).
- **Backend API Gateway:** Supabase Edge Function (`/public-queue-track`).
- **Database Engine:** Central Supabase PostgreSQL RPC `public_track_ticket_by_token(p_token_hash)`.

```
[ Citizen Thermal Slip ]
          |
          | Scans QR with Camera
          v
[ https://portal.domain.com/track/A4f91J_0zQ92m... ] (Vercel Frontend)
          |
          | GET or POST with token (Client-side extraction)
          v
[ Supabase Edge Function: /public-queue-track ]
          |
          | 1. IP Sliding Window Rate Limit (60 req/min)
          | 2. Computes SHA-256 Hash of Token
          v
[ Supabase Database RPC: public_track_ticket_by_token ]
          |
          | 1. Matches qr_token_hash in public.branch_current_tickets
          | 2. Verifies branch.qr_tracking_enabled == true
          | 3. Computes queue position & estimated wait
          | 4. Attaches branch_is_connected & last_sync_at
          | 5. Scrubs 100% of PII and internal UUIDs
          v
[ Sanitized JSON Payload Returned to Citizen Device ]
```

---

## 2. Cryptographic Token Design & Entropy

1. **High-Entropy Generation (Branch Kiosk):**
   - Each ticket generates a 144-bit cryptographically secure random token (18 bytes from OS CSPRNG).
   - Encoded as URL-safe Base64 (`base64url`), yielding a 24-character opaque string (e.g. `g4m_7X92kL1qP8zR3vW0tA==`).
   - The token contains zero sequential IDs, no branch numbers, and no timestamps, eliminating enumeration attacks.
2. **One-Way SHA-256 Cloud Storage:**
   - The raw opaque token is **never stored** in the central cloud database.
   - The branch computes the standard SHA-256 hash (64-character lowercase hex string) and uploads only `qr_token_hash`.
   - Even in the event of an unauthorized cloud database read, an attacker cannot construct valid tracking URLs.

---

## 3. Threat Mitigation & Anti-Abuse Measures

### 3.1 Non-Enumeration & Anti-Probing
If an invalid, expired, or non-existent token is requested, the system returns a uniform, constant-time response:
```json
{
  "found": false,
  "error": "Ticket not found or tracking token has expired."
}
```
No distinction is made between malformed tokens, expired tickets, or non-existent tokens, preventing timing probes and queue state enumeration.

### 3.2 Sliding-Window Rate Limiting
- Enforced at the Supabase Edge Function layer per client IP.
- Allows a maximum of **60 requests per minute per IP**.
- Excessive requests receive HTTP 429:
  ```json
  { "error": "Too many tracking requests. Please slow down." }
  ```

### 3.3 Administrative Remote Kill-Switch
Head Office administrators can instantly disable public QR tracking per branch from the portal UI (`public.admin_toggle_branch_qr_tracking`).
When disabled, queries for that branch immediately return:
```json
{
  "found": false,
  "error": "Public online queue tracking is currently disabled for this branch."
}
```

---

## 4. Privacy Guarantee: Zero Citizen PII & Zero Internal UUIDs

Under no circumstances does the public queue tracking response include applicant identifying information or internal database identifiers:

| Prohibited Data | Enforcement | Status |
| :--- | :--- | :--- |
| **Applicant Name / Father Name** | Excluded from RPC `public_track_ticket_by_token` return shape | **PROTECTED** |
| **Citizen CNIC / National ID** | Filtered during ingestion & absent from public schema | **PROTECTED** |
| **Phone Number / Email** | Strictly forbidden in cloud operational projections | **PROTECTED** |
| **Internal Ticket UUID** | Never exposed; only public `ticket_number` (e.g. "A042") is returned | **PROTECTED** |
| **Database Primary Keys** | Replaced with public branch code and department names | **PROTECTED** |

### Public Tracking API Sanitized Schema
```json
{
  "found": true,
  "ticket_number": "A042",
  "status": "waiting",
  "priority": false,
  "branch_name": "Lahore Regional Office",
  "branch_code": "LHR-01",
  "department_name": "Attestation Services",
  "department_code": "ATT",
  "currently_serving_ticket": "A038",
  "queue_position": 4,
  "waiting_ahead": 3,
  "estimated_wait_minutes": 12,
  "issued_at": "2026-11-23T08:30:00.000Z",
  "last_updated_at": "2026-11-23T08:35:10.000Z",
  "last_sync_at": "2026-11-23T08:35:12.000Z",
  "branch_is_connected": true,
  "server_time": "2026-11-23T08:36:00.000Z"
}
```

---

## 5. Honest Disconnected Branch Warning

If a branch loses internet connectivity:
1. `branch_is_connected` returns `false` (heartbeat older than 5 minutes).
2. The Vercel public tracking web app displays a prominent amber warning banner:
   - **English:** *"Notice: This branch is temporarily offline. Displayed queue numbers reflect the last synchronized state at [timestamp]. Please refer to physical counter displays inside the branch."*
   - **Urdu:** *"نوٹس: یہ برانچ عارضی طور پر آف لائن ہے۔ دکھائے گئے ٹوکن نمبرز آخری مطابقت پذیری کی عکاسی کرتے ہیں۔ برائے مہربانی برانچ کے اندر موجود فزیکل اسکرینز دیکھیں۔"*
3. The interface never displays fake or misleading real-time updates when disconnected.
