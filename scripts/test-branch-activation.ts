/**
 * Local verification suite for QMS Universal branch activation,
 * Vercel endpoint discovery routing, atomic redemption SQL/RPC contract,
 * durable rate limiting, and Edge Function HTTP behavior.
 *
 * Runs strictly locally without touching production Supabase or deploying.
 */

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createBranchActivateHandler } from '../supabase/functions/branch-activate/handler.ts';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`  ✓ PASS: ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, error: message });
    console.error(`  ✗ FAIL: ${name}\n     ${message}`);
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// ============================================================================
// In-Memory Transactional Simulator Mirroring 20261202000200 Migration SQL
// ============================================================================

interface BranchRow {
  id: string;
  code: string;
  name: string;
  status: 'active' | 'inactive' | 'maintenance';
}

interface ActivationCodeRow {
  id: string;
  branch_id: string;
  code_hash: string;
  code_prefix: string;
  status: 'pending' | 'used' | 'expired' | 'revoked';
  expires_at_ms: number;
  used_at_ms: number | null;
  used_by_installation_id: string | null;
}

interface InstallationRow {
  id: string;
  branch_id: string;
  installation_code: string;
  display_name: string;
  status: 'active' | 'suspended' | 'revoked';
  api_key_prefix: string;
  api_key_hash: string;
  last_ip_address: string | null;
  metadata: Record<string, unknown>;
  registered_at: string;
}

interface RateLimitRow {
  rate_key: string;
  attempt_count: number;
  window_started_at_ms: number;
  locked_until_ms: number | null;
}

interface AuditLogRow {
  branch_id: string | null;
  actor_user_id: string | null;
  actor_type: string;
  action: string;
  resource_type: string;
  resource_id: string;
  outcome: string;
  metadata: Record<string, unknown>;
}

class LocalActivationDatabaseSimulator {
  nowMs = Date.now();
  branches = new Map<string, BranchRow>();
  activationCodes = new Map<string, ActivationCodeRow>();
  installations: InstallationRow[] = [];
  rateLimits = new Map<string, RateLimitRow>();
  auditLogs: AuditLogRow[] = [];
  forceApiKeyCollisionRemaining = 0;

  private lockChain: Promise<void> = Promise.resolve();

  private async withRowLocks<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  seedBranch(branch: BranchRow) {
    this.branches.set(branch.id, branch);
  }

  seedActivationCode(opts: {
    rawCode: string;
    branchId: string;
    status?: ActivationCodeRow['status'];
    expiresInMs?: number;
  }) {
    const normalized = opts.rawCode.trim().toUpperCase().replace(/\s+/g, '');
    this.activationCodes.set(sha256Hex(normalized), {
      id: randomUUID(),
      branch_id: opts.branchId,
      code_hash: sha256Hex(normalized),
      code_prefix: normalized.slice(0, 8),
      status: opts.status ?? 'pending',
      expires_at_ms: this.nowMs + (opts.expiresInMs ?? 24 * 3600 * 1000),
      used_at_ms: null,
      used_by_installation_id: null,
    });
  }

  private consumeRateLimit(
    rateKey: string,
    maxAttempts = 10,
    windowSeconds = 300,
    lockoutSeconds = 900,
  ) {
    const vNow = this.nowMs;
    const windowMs = windowSeconds * 1000;
    const lockoutMs = lockoutSeconds * 1000;
    const existing = this.rateLimits.get(rateKey);

    let row: RateLimitRow;
    if (!existing) {
      row = {
        rate_key: rateKey,
        attempt_count: 1,
        window_started_at_ms: vNow,
        locked_until_ms: maxAttempts <= 1 ? vNow + lockoutMs : null,
      };
    } else if (existing.locked_until_ms !== null && existing.locked_until_ms > vNow) {
      row = {
        rate_key: rateKey,
        attempt_count: Math.min(existing.attempt_count + 1, maxAttempts + 1),
        window_started_at_ms: existing.window_started_at_ms,
        locked_until_ms: existing.locked_until_ms,
      };
    } else if (
      (existing.locked_until_ms !== null && existing.locked_until_ms <= vNow) ||
      existing.window_started_at_ms + windowMs <= vNow
    ) {
      row = {
        rate_key: rateKey,
        attempt_count: 1,
        window_started_at_ms: vNow,
        locked_until_ms: maxAttempts <= 1 ? vNow + lockoutMs : null,
      };
    } else {
      const nextCount = existing.attempt_count + 1;
      row = {
        rate_key: rateKey,
        attempt_count: nextCount,
        window_started_at_ms: existing.window_started_at_ms,
        locked_until_ms: nextCount >= maxAttempts ? vNow + lockoutMs : null,
      };
    }

    this.rateLimits.set(rateKey, row);
    const allowed = row.attempt_count <= maxAttempts;
    const retryAfterSeconds =
      !allowed && row.locked_until_ms !== null && row.locked_until_ms > vNow
        ? Math.max(1, Math.ceil((row.locked_until_ms - vNow) / 1000))
        : 0;

    return {
      allowed,
      attempt_count: row.attempt_count,
      retry_after_seconds: retryAfterSeconds,
    };
  }

  private revertRateLimitSuccess(rateKey: string, maxAttempts = 10) {
    const existing = this.rateLimits.get(rateKey);
    if (!existing) return;
    if (
      existing.attempt_count <= maxAttempts &&
      (existing.locked_until_ms === null || existing.attempt_count === maxAttempts)
    ) {
      const nextCount = Math.max(existing.attempt_count - 1, 0);
      this.rateLimits.set(rateKey, {
        ...existing,
        attempt_count: nextCount,
        locked_until_ms: nextCount < maxAttempts ? null : existing.locked_until_ms,
      });
    }
  }

  async callRpc(
    fn: string,
    params: Record<string, unknown>,
    role: 'service_role' | 'authenticated' | 'anon' = 'service_role',
  ): Promise<{ data: unknown; error: { message?: string } | null }> {
    if (role !== 'service_role') {
      return {
        data: null,
        error: { message: 'Permission denied: service_role required.' },
      };
    }

    if (fn === 'check_activation_rate_limit') {
      return this.withRowLocks(async () => ({
        data: this.consumeRateLimit(
          String(params.p_rate_key),
          Number(params.p_max_attempts ?? 10),
          Number(params.p_window_seconds ?? 300),
          Number(params.p_lockout_seconds ?? 900),
        ),
        error: null,
      }));
    }

    if (fn !== 'branch_activate_installation') {
      return { data: null, error: { message: `Unknown RPC: ${fn}` } };
    }

    return this.withRowLocks(async () => {
      // Simulate PostgreSQL row serialization lock yielding across awaits
      await new Promise((r) => setTimeout(r, 5));

      const rawInstallCode = String(params.p_installation_code ?? '').trim().toLowerCase();
      if (rawInstallCode && !/^[a-z0-9_-]{3,64}$/.test(rawInstallCode)) {
        return {
          data: {
            success: false,
            status_code: 400,
            code: 'QMS_INVALID_INSTALLATION_CODE',
            error: 'Invalid installation_code format (expected 3-64 chars matching [a-z0-9_-]).',
          },
          error: null,
        };
      }

      const localBranchUuid = params.p_local_branch_uuid
        ? String(params.p_local_branch_uuid).trim()
        : null;
      if (
        localBranchUuid &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(localBranchUuid)
      ) {
        return {
          data: {
            success: false,
            status_code: 400,
            code: 'QMS_INVALID_LOCAL_BRANCH_UUID',
            error: 'Invalid local_branch_uuid format (expected UUID).',
          },
          error: null,
        };
      }

      const cleanIp = params.p_client_ip ? String(params.p_client_ip).trim().slice(0, 64) : null;
      const rateKey = String(params.p_rate_key ?? `ip:${cleanIp ?? 'unknown'}`).slice(0, 128);

      const rl = this.consumeRateLimit(rateKey, 10, 300, 900);
      if (!rl.allowed) {
        return {
          data: {
            success: false,
            status_code: 429,
            code: 'QMS_RATE_LIMITED',
            error: 'Too many activation attempts. Try again later.',
            retry_after_seconds: rl.retry_after_seconds,
          },
          error: null,
        };
      }

      const normalizedCode = String(params.p_activation_code ?? '')
        .toUpperCase()
        .replace(/\s+/g, '');
      if (!/^ACT-[A-F0-9]{8}-[A-F0-9]{8}$/.test(normalizedCode)) {
        return {
          data: {
            success: false,
            status_code: 401,
            code: 'QMS_ACTIVATION_CODE_REJECTED',
            error: 'Invalid or expired activation code.',
          },
          error: null,
        };
      }

      const codeRow = this.activationCodes.get(sha256Hex(normalizedCode));
      if (!codeRow || codeRow.status !== 'pending' || codeRow.expires_at_ms <= this.nowMs) {
        return {
          data: {
            success: false,
            status_code: 401,
            code: 'QMS_ACTIVATION_CODE_REJECTED',
            error: 'Invalid or expired activation code.',
          },
          error: null,
        };
      }

      const branch = this.branches.get(codeRow.branch_id);
      if (!branch || branch.status !== 'active') {
        return {
          data: {
            success: false,
            status_code: 403,
            code: 'QMS_BRANCH_INACTIVE',
            error: 'Target branch is not active.',
          },
          error: null,
        };
      }

      const baseInstallCode =
        rawInstallCode || `qms-${randomBytes(6).toString('hex')}`;
      const displayNameRaw = String(
        params.p_display_name || params.p_hostname || 'QMS Branch Server',
      )
        .trim()
        .slice(0, 120);
      const displayName = displayNameRaw.length >= 2 ? displayNameRaw : 'QMS Branch Server';

      let provisioned: InstallationRow | null = null;
      let rawKey = '';

      for (let attempt = 1; attempt <= 5; attempt++) {
        if (this.forceApiKeyCollisionRemaining > 0) {
          this.forceApiKeyCollisionRemaining--;
          continue;
        }
        rawKey = `inst_live_${randomBytes(24).toString('hex')}`;
        const keyPrefix = rawKey.slice(0, 16);
        const keyHash = sha256Hex(rawKey);
        const candidateCode =
          attempt === 1
            ? baseInstallCode
            : `${baseInstallCode.slice(0, 55)}-${randomBytes(4).toString('hex')}`;

        const installCodeExists = this.installations.some(
          (i) => i.installation_code === candidateCode,
        );
        const hashExists = this.installations.some((i) => i.api_key_hash === keyHash);
        if (installCodeExists || hashExists) {
          continue;
        }

        provisioned = {
          id: randomUUID(),
          branch_id: branch.id,
          installation_code: candidateCode,
          display_name: displayName,
          status: 'active',
          api_key_prefix: keyPrefix,
          api_key_hash: keyHash,
          last_ip_address: cleanIp,
          metadata: {
            activated_via: 'branch-activate',
            ...(params.p_hostname ? { hostname: params.p_hostname } : {}),
            ...(params.p_app_version ? { app_version: params.p_app_version } : {}),
            ...(localBranchUuid ? { local_branch_uuid: localBranchUuid } : {}),
          },
          registered_at: new Date(this.nowMs).toISOString(),
        };
        this.installations.push(provisioned);
        break;
      }

      if (!provisioned) {
        return {
          data: null,
          error: {
            message: 'Unable to provision unique branch installation credentials after 5 attempts.',
          },
        };
      }

      codeRow.status = 'used';
      codeRow.used_at_ms = this.nowMs;
      codeRow.used_by_installation_id = provisioned.id;

      this.revertRateLimitSuccess(rateKey, 10);

      this.auditLogs.push({
        branch_id: branch.id,
        actor_user_id: null,
        actor_type: 'branch_device',
        action: 'branch_installation.activated_by_code',
        resource_type: 'branch_installation',
        resource_id: provisioned.id,
        outcome: 'success',
        metadata: {
          installation_code: provisioned.installation_code,
          display_name: provisioned.display_name,
          api_key_prefix: provisioned.api_key_prefix,
          code_prefix: codeRow.code_prefix,
          client_ip: cleanIp,
        },
      });

      return {
        data: {
          success: true,
          status_code: 201,
          installation_id: provisioned.id,
          branch_id: branch.id,
          branch_code: branch.code,
          branch_name: branch.name,
          installation_code: provisioned.installation_code,
          display_name: provisioned.display_name,
          api_key: rawKey,
          api_key_prefix: provisioned.api_key_prefix,
          registered_at: provisioned.registered_at,
          server_time: new Date(this.nowMs).toISOString(),
        },
        error: null,
      };
    });
  }
}

function makePostRequest(
  body: unknown,
  headers: Record<string, string> = {},
  rawStringBody?: string,
): Request {
  const payload = rawStringBody !== undefined ? rawStringBody : JSON.stringify(body);
  return new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-activate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: payload,
  });
}

async function main() {
  console.log('\n============================================================');
  console.log('QMS HEAD OFFICE PORTAL — BRANCH ACTIVATION TEST SUITE');
  console.log('============================================================\n');

  const rootDir = resolve(process.cwd());
  const migrationPath = resolve(
    rootDir,
    'supabase/migrations/20261202000200_branch_activation_redemption_and_rate_limiting.sql',
  );
  const discoveryPath = resolve(rootDir, 'public/.well-known/qms-head-office.json');
  const vercelPath = resolve(rootDir, 'vercel.json');
  const configTomlPath = resolve(rootDir, 'supabase/config.toml');

  // ------------------------------------------------------------------
  // 1. Discovery JSON, Vercel SPA exclusion, and Supabase config checks
  // ------------------------------------------------------------------
  await runTest('1. Discovery JSON exposes exact production Supabase gateway & endpoints', () => {
    assert.ok(existsSync(discoveryPath), 'public/.well-known/qms-head-office.json missing');
    const doc = JSON.parse(readFileSync(discoveryPath, 'utf8'));
    assert.equal(doc.project_ref, 'cqihgaxxpyrhuxbdldhw');
    assert.equal(doc.gateway_url, 'https://cqihgaxxpyrhuxbdldhw.supabase.co');
    assert.equal(
      doc.activate_endpoint,
      'https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-activate',
    );
    assert.equal(
      doc.ingest_endpoint,
      'https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest',
    );
    const raw = JSON.stringify(doc);
    assert.ok(!/service_role|eyJ|inst_live_|ACT-/i.test(raw), 'Must not contain secrets');
  });

  await runTest('2. vercel.json excludes /.well-known/ from SPA rewrite and sets JSON headers', () => {
    const vercel = JSON.parse(readFileSync(vercelPath, 'utf8'));
    assert.ok(Array.isArray(vercel.rewrites) && vercel.rewrites.length > 0);
    const spaRewrite = vercel.rewrites.find((r: { destination: string }) => r.destination === '/index.html');
    assert.ok(spaRewrite, 'Expected SPA rewrite to /index.html');
    assert.ok(
      spaRewrite.source.includes('?!') && spaRewrite.source.includes('well-known'),
      `SPA rewrite must exclude .well-known: got ${spaRewrite.source}`,
    );
    const regex = new RegExp(`^${spaRewrite.source}$`);
    assert.equal(
      regex.test('/.well-known/qms-head-office.json'),
      false,
      'SPA rewrite regex must NOT match /.well-known/qms-head-office.json',
    );
    assert.equal(
      regex.test('/branches/123'),
      true,
      'SPA rewrite regex must continue matching client routes',
    );

    const wellKnownHeaders = vercel.headers?.find(
      (h: { source: string }) => h.source === '/.well-known/qms-head-office.json',
    );
    assert.ok(wellKnownHeaders, 'Expected explicit header rule for /.well-known/qms-head-office.json');
    const ctHeader = wellKnownHeaders.headers.find(
      (h: { key: string }) => h.key.toLowerCase() === 'content-type',
    );
    assert.equal(ctHeader?.value, 'application/json; charset=utf-8');
  });

  await runTest('3. supabase/config.toml sets verify_jwt = false for branch-activate', () => {
    const toml = readFileSync(configTomlPath, 'utf8');
    assert.match(toml, /\[functions\.branch-activate\]\r?\nverify_jwt\s*=\s*false/);
  });

  await runTest('4. Migration enforces SECURITY DEFINER, search_path="", ACLs, FOR UPDATE, and inst_live_ key', () => {
    const sql = readFileSync(migrationPath, 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS private\.activation_rate_limits/);
    assert.match(sql, /REVOKE ALL ON TABLE private\.activation_rate_limits FROM PUBLIC, anon, authenticated/);
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.check_activation_rate_limit/);
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.branch_activate_installation/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.branch_activate_installation\([^)]+\) FROM PUBLIC, anon, authenticated/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.branch_activate_installation\([^)]+\) TO service_role/);
    assert.match(sql, /REVOKE ALL ON FUNCTION public\.check_activation_rate_limit\([^)]+\) FROM PUBLIC, anon, authenticated/);
    assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.check_activation_rate_limit\([^)]+\) TO service_role/);
    assert.match(sql, /SECURITY DEFINER[\s\S]*SET search_path = ''/);
    assert.match(sql, /FOR UPDATE OF ac/);
    assert.match(sql, /'inst_live_' \|\| encode\(extensions\.gen_random_bytes\(24\), 'hex'\)/);
    assert.match(sql, /WHEN unique_violation THEN/);
  });

  // ------------------------------------------------------------------
  // 2. Functional, Security & Edge Case Handler + DB RPC Tests
  // ------------------------------------------------------------------
  const db = new LocalActivationDatabaseSimulator();
  const branchA: BranchRow = {
    id: '4a917d54-a1f8-49b9-b770-afc0bf8736b0',
    code: 'IBCC-LHR',
    name: 'Lahore Regional Office',
    status: 'active',
  };
  const branchInactive: BranchRow = {
    id: '22222222-2222-4222-8222-222222222222',
    code: 'IBCC-OLD',
    name: 'Decommissioned Branch',
    status: 'inactive',
  };
  db.seedBranch(branchA);
  db.seedBranch(branchInactive);

  const capturedLogs: string[] = [];
  const handler = createBranchActivateHandler({
    supabaseUrl: 'https://cqihgaxxpyrhuxbdldhw.supabase.co',
    createRpcClient: () => ({
      rpc: (fn, params) => db.callRpc(fn, params, 'service_role'),
    }),
    logger: {
      error: (...args: unknown[]) => capturedLogs.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => capturedLogs.push(args.map(String).join(' ')),
    },
  });

  await runTest('5. CORS OPTIONS and non-POST rejection (HTTP 405)', async () => {
    const optRes = await handler(
      new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-activate', {
        method: 'OPTIONS',
      }),
    );
    assert.equal(optRes.status, 200);
    assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), '*');
    assert.match(optRes.headers.get('Access-Control-Allow-Methods') ?? '', /POST/);

    const getRes = await handler(
      new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-activate', {
        method: 'GET',
      }),
    );
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('Allow'), 'POST, OPTIONS');
  });

  const validCode1 = 'ACT-1A2B3C4D-5E6F7A8B';
  db.seedActivationCode({ rawCode: validCode1, branchId: branchA.id });

  await runTest('6. Successful activation matches exact QMS Universal contract and hashes inst_live_ key', async () => {
    const localBranchUuid = '99999999-8888-4777-8666-555555555555';
    const res = await handler(
      makePostRequest(
        {
          activation_code: '  act-1a2b3c4d-5e6f7a8b ',
          installation_code: 'qms-lhr-main',
          display_name: 'Lahore Main Desk',
          hostname: 'LHR-SERVER-01',
          app_version: '2.4.1',
          local_branch_uuid: localBranchUuid,
        },
        { 'cf-connecting-ip': '203.0.113.10' },
      ),
    );
    assert.equal(res.status, 201);
    assert.match(res.headers.get('Cache-Control') ?? '', /no-store/);
    const data = await res.json();

    assert.equal(data.success, true);
    assert.equal(data.branch_id, branchA.id);
    assert.equal(data.branch_code, branchA.code);
    assert.equal(data.branch_name, branchA.name);
    assert.equal(data.installation_code, 'qms-lhr-main');
    assert.equal(data.display_name, 'Lahore Main Desk');
    assert.equal(data.project_ref, 'cqihgaxxpyrhuxbdldhw');
    assert.equal(
      data.ingest_endpoint,
      'https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest',
    );
    assert.match(data.api_key, /^inst_live_[0-9a-f]{48}$/);
    assert.ok(data.api_key.length >= 32);
    assert.equal(data.api_key_prefix, data.api_key.slice(0, 16));

    const stored = db.installations.find((i) => i.id === data.installation_id);
    assert.ok(stored, 'Installation record must be persisted');
    assert.equal(stored.api_key_hash, sha256Hex(data.api_key));
    assert.ok(
      !JSON.stringify(stored).includes(data.api_key),
      'Raw API key must never be stored in DB',
    );
    assert.ok(
      !JSON.stringify(db.auditLogs).includes(data.api_key) &&
        !JSON.stringify(db.auditLogs).includes(validCode1),
      'Audit logs must not contain raw API key or raw activation code',
    );
  });

  await runTest('7. Duplicate activation request returns generic HTTP 401 without new installation', async () => {
    const countBefore = db.installations.length;
    const res = await handler(
      makePostRequest(
        {
          activation_code: validCode1,
          installation_code: 'qms-lhr-dup',
          display_name: 'Duplicate Attempt',
        },
        { 'cf-connecting-ip': '203.0.113.11' },
      ),
    );
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.equal(data.success, false);
    assert.equal(data.error, 'Invalid or expired activation code.');
    assert.equal(db.installations.length, countBefore);
  });

  await runTest('8. Concurrent redemption (5 parallel POSTs) allows exactly 1 winner and rejects 4', async () => {
    const raceCode = 'ACT-AAAABBBB-CCCCDDDD';
    db.seedActivationCode({ rawCode: raceCode, branchId: branchA.id });
    const countBefore = db.installations.length;

    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((idx) =>
        handler(
          makePostRequest(
            {
              activation_code: raceCode,
              installation_code: `race-node-${idx}`,
              display_name: `Race Node ${idx}`,
              hostname: `HOST-${idx}`,
              app_version: '2.0.0',
              local_branch_uuid: null,
            },
            { 'cf-connecting-ip': `203.0.113.2${idx}` },
          ),
        ),
      ),
    );

    const statuses = responses.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 1);
    assert.equal(statuses.filter((s) => s === 401).length, 4);
    assert.equal(db.installations.length, countBefore + 1);
  });

  await runTest('9. Collision-safe installation_code reuse and unique_violation recovery', async () => {
    const codeReuse = 'ACT-22223333-44445555';
    db.seedActivationCode({ rawCode: codeReuse, branchId: branchA.id });
    db.forceApiKeyCollisionRemaining = 1;

    // Reuses installation_code 'qms-lhr-main' already seeded in test 6
    const res = await handler(
      makePostRequest(
        {
          activation_code: codeReuse,
          installation_code: 'qms-lhr-main',
          display_name: 'Lahore Reinstalled Node',
        },
        { 'cf-connecting-ip': '203.0.113.30' },
      ),
    );
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.notEqual(data.installation_code, 'qms-lhr-main');
    assert.match(data.installation_code, /^qms-lhr-main-[0-9a-f]{8}$/);
  });

  await runTest('10. Invalid, expired, revoked codes all return identical generic 401 (no oracle)', async () => {
    const expiredCode = 'ACT-DEAD0001-BEEF0001';
    const revokedCode = 'ACT-DEAD0002-BEEF0002';
    db.seedActivationCode({
      rawCode: expiredCode,
      branchId: branchA.id,
      expiresInMs: -10_000,
    });
    db.seedActivationCode({
      rawCode: revokedCode,
      branchId: branchA.id,
      status: 'revoked',
    });

    const cases = [
      'ACT-99999999-88888888', // non-existent
      expiredCode,
      revokedCode,
      'NOT-HEX-CODE',
    ];

    for (let i = 0; i < cases.length; i++) {
      const res = await handler(
        makePostRequest(
          { activation_code: cases[i] },
          { 'cf-connecting-ip': `203.0.113.4${i}` },
        ),
      );
      assert.equal(res.status, 401);
      const data = await res.json();
      assert.equal(data.error, 'Invalid or expired activation code.');
      assert.equal(data.branch_id, undefined);
    }
  });

  await runTest('11. Inactive branch rejects with 403 and leaves activation code unconsumed', async () => {
    const inactiveBranchCode = 'ACT-77770001-77770002';
    db.seedActivationCode({ rawCode: inactiveBranchCode, branchId: branchInactive.id });

    const res = await handler(
      makePostRequest(
        { activation_code: inactiveBranchCode },
        { 'cf-connecting-ip': '203.0.113.50' },
      ),
    );
    assert.equal(res.status, 403);
    const codeRow = db.activationCodes.get(sha256Hex(inactiveBranchCode));
    assert.equal(codeRow?.status, 'pending');
  });

  await runTest('12. Durable rate limiting: 10 invalid -> 11th 429, persists past 300s, resets after 900s', async () => {
    const attackerIp = '198.51.100.99';
    const validDuringLockout = 'ACT-55556666-77778888';
    db.seedActivationCode({ rawCode: validDuringLockout, branchId: branchA.id });

    // First send a valid activation from same IP -> must NOT consume invalid budget
    const preValidCode = 'ACT-12121212-34343434';
    db.seedActivationCode({ rawCode: preValidCode, branchId: branchA.id });
    const okRes = await handler(
      makePostRequest({ activation_code: preValidCode }, { 'cf-connecting-ip': attackerIp }),
    );
    assert.equal(okRes.status, 201);

    // 10 invalid attempts within 300s -> all 401
    for (let i = 1; i <= 10; i++) {
      const res = await handler(
        makePostRequest(
          { activation_code: 'ACT-00000000-00000000' },
          { 'cf-connecting-ip': attackerIp },
        ),
      );
      assert.equal(res.status, 401, `Attempt ${i} should return 401`);
    }

    // 11th attempt (even with a VALID code!) must return 429 + Retry-After
    const res11 = await handler(
      makePostRequest({ activation_code: validDuringLockout }, { 'cf-connecting-ip': attackerIp }),
    );
    assert.equal(res11.status, 429);
    const retryHeader = Number(res11.headers.get('Retry-After'));
    assert.ok(retryHeader >= 890 && retryHeader <= 900, `Unexpected Retry-After: ${retryHeader}`);
    const data11 = await res11.json();
    assert.equal(data11.code, 'QMS_RATE_LIMITED');

    // Valid code was NOT consumed during lockout
    assert.equal(db.activationCodes.get(sha256Hex(validDuringLockout))?.status, 'pending');

    // Advance 350 seconds (> 300s window, < 900s lockout): lockout MUST still persist
    db.nowMs += 350_000;
    const stillLockedRes = await handler(
      makePostRequest({ activation_code: validDuringLockout }, { 'cf-connecting-ip': attackerIp }),
    );
    assert.equal(stillLockedRes.status, 429);

    // Advance remaining 560 seconds (total 910s > 900s lockout): resets cleanly and valid code succeeds
    db.nowMs += 560_000;
    // Update code expiry relative to simulated time cleanly
    const row = db.activationCodes.get(sha256Hex(validDuringLockout))!;
    row.expires_at_ms = db.nowMs + 3600_000;

    const afterResetRes = await handler(
      makePostRequest({ activation_code: validDuringLockout }, { 'cf-connecting-ip': attackerIp }),
    );
    assert.equal(afterResetRes.status, 201);
  });

  await runTest('13. Malformed payloads, legacy credential rejection (410), and payload limit (413)', async () => {
    const malformedJson = await handler(makePostRequest(null, {}, '{invalid-json'));
    assert.equal(malformedJson.status, 400);

    const arrayBody = await handler(makePostRequest(['ACT-11111111-22222222']));
    assert.equal(arrayBody.status, 400);

    const missingCode = await handler(makePostRequest({ installation_code: 'valid-node' }));
    assert.equal(missingCode.status, 400);

    const nonStringCode = await handler(makePostRequest({ activation_code: 12345 }));
    assert.equal(nonStringCode.status, 400);

    const badInstallCode = await handler(
      makePostRequest({ activation_code: 'ACT-11111111-22222222', installation_code: 'BAD CODE!' }),
    );
    assert.equal(badInstallCode.status, 400);

    const badUuid = await handler(
      makePostRequest({
        activation_code: 'ACT-11111111-22222222',
        local_branch_uuid: 'not-a-uuid',
      }),
    );
    assert.equal(badUuid.status, 400);

    const legacyCreds = await handler(
      makePostRequest({
        activation_code: 'ACT-11111111-22222222',
        supabaseServiceRoleKey: 'secret-key',
      }),
    );
    assert.equal(legacyCreds.status, 410);

    const oversized = await handler(
      makePostRequest(
        { activation_code: 'ACT-11111111-22222222', display_name: 'a'.repeat(70_000) },
      ),
    );
    assert.equal(oversized.status, 413);
  });

  await runTest('14. Unauthorized DB access & RPC secret-redaction checks', async () => {
    for (const role of ['anon', 'authenticated'] as const) {
      const resActivate = await db.callRpc(
        'branch_activate_installation',
        { p_activation_code: 'ACT-11111111-22222222' },
        role,
      );
      assert.match(resActivate.error?.message ?? '', /Permission denied/);

      const resRateLimit = await db.callRpc(
        'check_activation_rate_limit',
        { p_rate_key: 'ip:127.0.0.1' },
        role,
      );
      assert.match(resRateLimit.error?.message ?? '', /Permission denied/);
    }

    // Verify unexpected RPC error containing sensitive token gets redacted in logs & response
    const leakyHandler = createBranchActivateHandler({
      supabaseUrl: 'https://cqihgaxxpyrhuxbdldhw.supabase.co',
      createRpcClient: () => ({
        rpc: async () => ({
          data: null,
          error: {
            message:
              'DB error with inst_live_secretvalue1234567890abcdef and ACT-DEAD1234-BEEF5678',
          },
        }),
      }),
      logger: {
        error: (...args: unknown[]) => capturedLogs.push(args.map(String).join(' ')),
        warn: (...args: unknown[]) => capturedLogs.push(args.map(String).join(' ')),
      },
    });
    const errRes = await leakyHandler(
      makePostRequest({ activation_code: 'ACT-11111111-22222222' }),
    );
    assert.equal(errRes.status, 500);
    const errJson = await errRes.json();
    assert.equal(errJson.error, 'Activation service temporarily unavailable.');
    const combinedLogs = capturedLogs.join('\n');
    assert.ok(!combinedLogs.includes('inst_live_secretvalue'), 'Logs must redact inst_live_');
    assert.ok(!combinedLogs.includes('ACT-DEAD1234-BEEF5678'), 'Logs must redact ACT- codes');
  });

  console.log('\n------------------------------------------------------------');
  const failed = results.filter((r) => !r.passed);
  console.log(`TOTAL: ${results.length} | PASSED: ${results.length - failed.length} | FAILED: ${failed.length}`);
  console.log('------------------------------------------------------------\n');

  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
