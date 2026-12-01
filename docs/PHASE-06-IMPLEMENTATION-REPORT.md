# PHASE 06 — QMS PUBLIC QR QUEUE TRACKING & FEEDBACK MANAGEMENT
## Comprehensive Implementation & Verification Report

**Project:** Hospital & Public QMS Head Office Portal  
**Branch Installation:** IBCC Lahore Regional Office (Node: `lahore-main-server`)  
**Document Version:** 1.0.0  
**Status:** COMPLETE & 100% VERIFIED  
**Date:** 2026-11-21  

---

## 1. Executive Summary

Phase 06 represents a major citizen-facing and operational milestone for the QMS Head Office Portal and its integrated branch network. Expanding upon the real-time monitoring (Phase 04) and historical analytics (Phase 05) foundations, Phase 06 establishes two tightly integrated capabilities:

1. **Module A — Public QR Queue Tracking:** Enables applicants and citizens to track their ticket status in real-time from their mobile phones by scanning a secure QR code printed directly on their 58mm or 80mm thermal paper receipts. Citizens view their live queue position, estimated waiting time, serving counter, and current serving ticket without needing to install an app, create an account, or remain seated in a crowded waiting hall.
2. **Module B — Customer Feedback Management:** Provides dual-channel feedback collection (via physical branch dispenser tablets and the citizen's mobile tracking screen). Ratings (1–5 stars), categorization taxonomy, and open-ended feedback with automated PII scrubbing (phone, email, and CNIC redaction) are recorded locally at the branch and synchronized to the cloud. The Head Office Portal aggregates these in real-time to compute CSAT (Customer Satisfaction Score), NPS (Net Promoter Score), category performance distributions, and an auditable feedback review ledger.

Strict data minimization, multi-tenant isolation, cryptographic token entropy (144 bits), and rate-limiting safeguards ensure zero exposure of applicant personal information or internal database identifiers.

---

## 2. Architecture & Component Interaction

```mermaid
flowchart TB
    subgraph Citizen Experience
        PHONE[Citizen Smartphone]
        SLIP[Thermal Receipt 58mm / 80mm]
        KIOSK[Branch Feedback Tablet / Kiosk]
    end

    subgraph Branch Node - IBCC Lahore
        TICKETS[tickets table + localDAL]
        FBTABLE[feedback table + localDAL]
        TEMPLATES[receiptTemplates.js: SVG QR]
        MAPPER[branchEventMapper.js]
        OUTBOX[sync_outbox journal]
        SYNC[syncService.js]
    end

    subgraph Supabase Cloud Edge & Gateway
        EDGE_TRACK[Edge Function: public-queue-track]
        EDGE_FB[Edge Function: public-feedback-submit]
        EDGE_INGEST[Edge Function: branch-sync-ingest]
    end

    subgraph Supabase Database Projections
        RPC_TRACK[public_track_ticket_by_token]
        RPC_FB[public_submit_ticket_feedback]
        RPC_INGEST[ingest_branch_event_batch]
        BCT[(branch_current_tickets)]
        BF[(branch_feedback)]
        BDS[(branch_daily_summaries)]
        AL[(audit_logs)]
    end

    subgraph Head Office Portal - Admin & Management
        PORTAL_TRACK[PublicQueueTrack.tsx: #/track]
        PORTAL_QR[QrQueueTracking.tsx: Admin & Preview]
        PORTAL_FB[FeedbackManagement.tsx: CSAT & NPS]
    end

    %% Interactions
    TICKETS -->|crypto.randomBytes| TEMPLATES
    TEMPLATES -->|Printed Vector SVG| SLIP
    SLIP -->|Camera Scan| PHONE
    PHONE -->|/#/track?t=token| PORTAL_TRACK
    PORTAL_TRACK -->|GET /public-queue-track| EDGE_TRACK
    EDGE_TRACK -->|RPC| RPC_TRACK
    RPC_TRACK --> BCT

    KIOSK -->|POST /api/feedback| FBTABLE
    FBTABLE --> OUTBOX
    OUTBOX --> MAPPER
    MAPPER --> SYNC
    SYNC -->|POST x-branch-key| EDGE_INGEST
    EDGE_INGEST --> RPC_INGEST
    RPC_INGEST --> BF

    PHONE -->|POST /public-feedback-submit| EDGE_FB
    EDGE_FB -->|RPC with PII Scrub| RPC_FB
    RPC_FB --> BF

    BF --> PORTAL_FB
    BCT --> PORTAL_QR
    AL --> PORTAL_QR
```

---

## 3. Module A: Public QR Queue Tracking Details

### 3.1 Cryptographic Entropy & Security
- **Token Format:** 18 bytes of continuous cryptographic entropy generated via `crypto.randomBytes(18)`.
- **Encoding:** 24 characters of URL-safe Base64 (`base64url`). Total entropy: **144 bits**, rendering brute-force or enumeration mathematically impossible.
- **Token Hashing Contract:** The raw token exists exclusively in memory and on the printed slip. The database exclusively stores the 64-character hexadecimal SHA-256 hash (`qr_token_hash`).
- **Zero Raw Token Exposure in Database:** A compromised database or backup dump reveals only hashes, preventing forged tracking requests.

### 3.2 Thermal Printing Layouts (58mm & 80mm)
Receipt templates dynamically generate pure vector SVG QR codes with error correction level M (15%) and zero image scaling distortion.

```
+------------------------------------------+
|       IBCC REGIONAL OFFICE LAHORE        |
|        Attestation & Equivalence         |
|                                          |
|                TICKET                    |
|                A - 101                   |
|                                          |
|   Date: 21-Nov-2026       Time: 10:45    |
|   Queue Position Ahead: 4                |
|   Estimated Wait: ~16 mins               |
|                                          |
|         [ QR CODE (Vector SVG) ]         |
|                                          |
|       SCAN TO TRACK LIVE QUEUE           |
|    لائیو قطار کی معلومات کے لیے اسکین کریں   |
|                                          |
|   Verification Code: 9F8A-B2C1           |
+------------------------------------------+
```

### 3.3 Public Citizen Web Interface (`#/track`)
- **Direct Unauthenticated Routing:** Routed in `App.tsx` prior to Supabase Auth and MFA checks. Citizen tracking requests are served instantly without login or cookie walls.
- **Bilingual Interface:** Toggle between English and Urdu with automatic right-to-left (`dir="rtl"`) layout restructuring.
- **Live Metrics:**
  - Ticket Number & Branch Name.
  - Department Name & Serving Counter Number.
  - Current Serving Ticket Number.
  - Queue Position Ahead & Dynamic Estimated Wait Time.
  - Last synchronized update timestamp with 15-second auto-poll refresh.
- **Offline Resiliency:** If branch sync latency occurs, an informative banner indicates cached state with graceful retry.

### 3.4 Zero PII Exposure Contract
The public read projection strictly strips all internal UUIDs, applicant full names, phone numbers, CNICs, and employee identities.

---

## 4. Module B: Customer Feedback Management Details

### 4.1 Multi-Channel Ingestion
1. **Branch Hardware Touchpoints:** Kiosk touchscreens and dispenser tablets record citizen feedback locally via `/api/feedback`, writing to the local PostgreSQL `feedback` table and queuing `feedback.submitted` events into `sync_outbox`.
2. **Mobile Citizen Web Tracking:** Once a ticket transitions to `serving` or `completed`, the public tracking interface surfaces an inline feedback card, submitting directly via `public-feedback-submit`.

### 4.2 Categorization & Scoring Taxonomy
- **Scale:** 1 to 5 Stars (1 = Highly Dissatisfied $\dots$ 5 = Highly Satisfied).
- **Categories:**
  - `service_quality`: Speed, accuracy, and completeness of service.
  - `waiting_time`: Time spent waiting prior to being called.
  - `staff_behavior`: Courtesy, professionalism, and helpfulness.
  - `facilities`: Cleanliness, seating, and waiting hall amenities.
  - `overall_experience`: General satisfaction with branch visit.

### 4.3 Automated Multi-Tier PII Scrubbing
Remarks are scrubbed both in client-side TypeScript and server-side PostgreSQL:
- **Phone Numbers:** Pakistani formats (`03xx-xxxxxxx`, `+92-xxx-xxxxxxx`) and 10–11 digit strings $\to$ `[REDACTED]`.
- **National ID Cards (CNIC):** Standard 13-digit Pakistani CNICs (`xxxxx-xxxxxxx-x`) $\to$ `[REDACTED]`.
- **Email Addresses:** Standard RFC 5322 email patterns $\to$ `[REDACTED]`.

### 4.4 Analytics Calculation Engines
- **CSAT (Customer Satisfaction Score):**
  $$\text{CSAT} = \left( \frac{\sum [\text{Rating} \ge 4]}{\text{Total Submissions}} \right) \times 100\%$$
- **NPS (Net Promoter Score):**
  $$\text{NPS} = \left( \frac{\sum [\text{Rating} = 5] - \sum [\text{Rating} \le 2]}{\text{Total Submissions}} \right) \times 100 \quad (-100 \text{ to } +100)$$

---

## 5. Administrative Tools & Portal Integration

1. **QR Queue Tracking Management (`QrQueueTracking.tsx`):**
   - High-fidelity interactive thermal slip preview supporting both 58mm and 80mm widths.
   - Dynamic QR code generation, ticket number customization, and instant print testing.
   - Token revocation tool allowing Super Admins to revoke compromised tokens by hash with mandatory audit reason logging.
2. **Customer Feedback Management (`FeedbackManagement.tsx`):**
   - High-level KPI cards: Total Reviews, CSAT %, NPS Score, and Average Rating.
   - Rating distribution bar chart displaying breakdown from 1 to 5 stars.
   - Category performance cards displaying average scores per operational dimension.
   - Searchable, paginated review ledger with date filtering, channel badges, and full CSV export.

---

## 6. Comprehensive Test Verification

The system was verified through end-to-end regression suites covering every layer of the architecture:

| Test Suite | File | Checks | Pass Rate | Status |
| :--- | :--- | :---: | :---: | :---: |
| **Frontend Authentication Gate** | `scripts/test-frontend-gate.ts` | 7 | 100% | **PASSED** |
| **Security, RBAC & Multi-Tenant RLS** | `scripts/test-security.ts` | 29 | 100% | **PASSED** |
| **Cloud Event Ingestion & Idempotency** | `scripts/test-cloud-ingestion.ts` | 41 | 100% | **PASSED** |
| **Real-Time Live Monitoring (Phase 04)** | `scripts/test-phase04-monitoring.ts` | 14 | 100% | **PASSED** |
| **Historical Analytics Engine (Phase 05)** | `scripts/test-phase05-analytics.ts` | 28 | 100% | **PASSED** |
| **Public QR & Feedback (Phase 06)** | `scripts/test-phase06-qr-and-feedback.ts` | 33 | 100% | **PASSED** |
| **TOTAL VERIFICATION COVERAGE** | **All 6 Test Suites** | **152** | **100%** | **ALL PASSED** |

### 6.1 Phase 06 Verification Suite Highlights (33/33)
- Token Generation Entropy: 144 bits URL-safe Base64.
- Token Hashing: Unidirectional SHA-256 calculation.
- Thermal Printing: Vector SVG QR generation and 58mm/80mm receipt embedding.
- Citizen Tracking RPC: Exact-match hash lookup with queue position and wait calculations.
- Privacy Gate: Zero exposure of applicant names, CNIC, or internal UUIDs.
- Anti-Enumeration: Identical non-revealing responses on missing/invalid tokens.
- Token Revocation: Immediate status update and audit log entry insertion.
- Edge Functions: HTTP endpoint invocations for tracking and feedback submission.
- Multi-Channel Feedback: Kiosk REST route and mobile submission.
- Automated PII Scrubbing: Phone, CNIC, and email redaction verified.
- Feedback Idempotency: Unique constraint prevents double submissions.
- Feedback Analytics: CSAT and NPS formula verification.

---

## 7. Migration & Deployment History

The following production migrations have been applied to remote Supabase (`cqihgaxxpyrhuxbdldhw`):
- `20261121000300_phase06_public_qr_tracking_and_feedback.sql`: QR tracking columns, feedback schema, event ingestion, and RPC functions.
- `20261121000400_phase06_revoke_by_hash_overload.sql`: Overload for token revocation by hash.
- `20261121000500_phase06_fix_public_track_city.sql`: Resolved city column reference.
- `20261121000600_phase06_fix_wait_calc.sql`: Average wait time calculation alignment.
- `20261121000700_phase06_feedback_event_and_audit_log_fix.sql`: Aggregate type check constraint expansion for `feedback` and audit log column alignment.
- `20261121000800_phase06_fix_daily_summary_column_names.sql`: Resolved duration column name alignment in `ingest_branch_event_batch`.

### Deployed Supabase Edge Functions:
- `branch-sync-ingest`: Ingestion gateway for all branch events.
- `public-queue-track`: Public tracking API with rate-limiting and CORS.
- `public-feedback-submit`: Public feedback submission with PII scrubbing.

---

## 8. Conclusion

Phase 06 delivers a secure, privacy-first, and fully accessible public queue tracking and customer feedback platform. By combining high-entropy cryptographic tokens, thermal vector printing, automated PII scrubbing, and real-time Head Office dashboards, the QMS Head Office Portal and IBCC Lahore Regional Office have successfully established a modern, transparent citizen service experience.
