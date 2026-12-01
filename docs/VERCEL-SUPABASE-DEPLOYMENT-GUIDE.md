# Vercel & Supabase Deployment Guide

**Project:** QMS Head Office Portal  
**Target Environments:** Vercel Hobby (Frontend) + Supabase Managed Cloud (Backend)  
**Document Version:** 1.0.0 (Production Blueprint)

---

## 1. Hosting Architecture Overview

The QMS Head Office Portal operates on an ultra-lean, highly resilient serverless topology:
- **Frontend Hosting:** Vercel Hobby Tier for eligible non-commercial development and demonstration hosting.
- **Backend & Database:** Exactly **ONE** central Supabase project (`<YOUR_PROJECT_REF>.supabase.co`).
- **Edge Compute:** Supabase Edge Functions (Deno runtime on global edge).
- **Zero Infrastructure Burden:** No VPS servers to maintain, no OS patching, no manual Docker runtime configuration.

```
+-----------------------------------------------------------------------------------+
|                           DEPLOYMENT ARCHITECTURE                                 |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                          VERCEL HOBBY PLATFORM                            |   |
|   |                                                                           |   |
|   |   Static Assets & Single Page Application (SPA):                          |   |
|   |     - Framework: Vite + React 18 + TypeScript                             |   |
|   |     - Build Command: npm run build                                        |   |
|   |     - Output Directory: dist                                              |   |
|   |     - SPA Routing Rewrites: vercel.json -> /index.html                    |   |
|   |     - Global CDN Edge Caching                                             |   |
|   +-------------------------------------+-------------------------------------+   |
|                                         |                                         |
|                                         | HTTPS / WSS API Requests                |
|                                         v                                         |
|   +---------------------------------------------------------------------------+   |
|   |                      SUPABASE MANAGED CLOUD                               |   |
|   |                                                                           |   |
|   |   Central PostgreSQL 15+ Database:                                        |   |
|   |     - Migrations: 20261119000100 through 20261122000100                   |   |
|   |     - Logical Multi-Tenancy via PostgreSQL Row Level Security (RLS)       |   |
|   |                                                                           |   |
|   |   Supabase Auth:                                                          |   |
|   |     - Email / Password + Mandatory TOTP MFA (AAL2)                        |   |
|   |     - Public Registration DISABLED (Invite-only by Super Admin)           |   |
|   |                                                                           |   |
|   |   Supabase Edge Functions:                                                |   |
|   |     - branch-sync-ingest (Batch Ingestion Gateway)                        |   |
|   |     - public-queue-track (Sanitized Public Tracking API)                  |   |
|   +---------------------------------------------------------------------------+   |
+-----------------------------------------------------------------------------------+
```

---

## 2. Frontend Deployment on Vercel

### Step 1: Git Repository Linking
1. Log in to [Vercel](https://vercel.com).
2. Click **Add New...** > **Project**.
3. Import your QMS Head Office Portal Git repository.

### Step 2: Build & Output Settings
Configure the project settings in the Vercel dashboard:
- **Framework Preset:** `Vite`
- **Root Directory:** `./`
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **Install Command:** `npm install`

### Step 3: Single Page Application (SPA) Routing Configuration
Ensure `vercel.json` exists in the repository root to support deep client-side routing (including `/track/:token`):
```json
{
  "rewrites": [
    {
      "source": "/(.*)",
      "destination": "/index.html"
    }
  ],
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "X-Frame-Options", "value": "DENY" },
        { "key": "X-XSS-Protection", "value": "1; mode=block" },
        { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" }
      ]
    }
  ]
}
```

### Step 4: Environment Variables (Vercel Dashboard)
Set the following environment variables in **Project Settings > Environment Variables**:

| Variable Name | Environment | Value Description | Sensitive? |
| :--- | :--- | :--- | :--- |
| `VITE_SUPABASE_URL` | Production, Preview | `https://<YOUR_PROJECT_REF>.supabase.co` | No |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Production, Preview | `<YOUR_SUPABASE_PUBLISHABLE_KEY>` (`VITE_SUPABASE_ANON_KEY` also accepted as fallback) | No (Safe for browser) |

> **Note on Public Tracking URLs:** Public QR tracking URLs are derived dynamically at runtime from `window.location.origin` (`src/pages/QrQueueTracking.tsx`); no separate `VITE_PUBLIC_TRACKING_BASE_URL` variable is required.
>
> **SECURITY NOTICE:** Never add `SUPABASE_SERVICE_ROLE_KEY` or database connection strings to Vercel environment variables. Frontend bundles must only contain the public publishable/anonymous key.

---

## 3. Central Supabase Cloud Configuration

### Step 1: Database Migrations
Deploy all database migrations to the central Supabase PostgreSQL instance in sequential order:
```bash
# Link project (if not linked)
npx supabase link --project-ref <YOUR_PROJECT_REF>

# Apply all migrations to remote production database
npx supabase db push
```

### Step 2: Supabase Edge Functions Deployment
Deploy the serverless Edge Functions to Supabase:
```bash
# Deploy branch event ingestion gateway
npx supabase functions deploy branch-sync-ingest --no-verify-jwt

# Deploy public queue tracking and feedback gateways
npx supabase functions deploy public-queue-track --no-verify-jwt
npx supabase functions deploy public-feedback-submit --no-verify-jwt

# Deploy Super Admin user invitation function (JWT verified)
npx supabase functions deploy admin-invite-user
```

### Step 3: Edge Functions Secrets Configuration
Ensure the necessary backend secrets are set on Supabase Cloud:
```bash
npx supabase secrets set \
  PORTAL_ORIGIN="https://<YOUR_VERCEL_DOMAIN>" \
  SUPABASE_URL="https://<YOUR_PROJECT_REF>.supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="<YOUR_SECRET_SERVICE_ROLE_KEY>" \
  SUPABASE_ANON_KEY="<YOUR_PUBLIC_ANON_KEY>"
```

---

## 4. Production Security & MFA Hardening Verification

Before opening the portal to operational staff:
1. **Disable Public Sign-ups:** Navigate to Supabase Dashboard > **Authentication** > **Sign In / Up** > set **Enable Signups** to `OFF`.
2. **Mandatory TOTP MFA:** Ensure `private.is_aal_sufficient()` is active. All administrative users must enroll in TOTP upon first login.
3. **Automated Cross-Branch Denial Verification:** Run the automated security test suite:
   ```bash
   node --experimental-strip-types scripts/test-final-directives.ts
   npm run test:security
   ```

---

## 5. Backup & Disaster Recovery Protocols

- **Automated Point-in-Time Recovery (PITR):** Managed natively by Supabase Cloud with daily automated WAL archiving.
- **Manual Logical Snapshot Export:**
  ```bash
  npx supabase db dump -f backup_$(date +%Y%m%d).sql
  ```
- **Branch Independence:** If cloud availability is ever interrupted, all physical branches continue issuing and calling tickets with 100% operational autonomy using their local PostgreSQL databases. When connectivity restores, branch outbox dispatchers automatically synchronize historical records with zero data loss.
