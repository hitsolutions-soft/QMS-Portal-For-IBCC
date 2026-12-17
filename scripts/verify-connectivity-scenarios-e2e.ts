/**
 * End-to-end local verification: branch Server connectivity vs Dispenser UI activity.
 *
 * Strictly local (no hosted project is contacted):
 *   - Ephemeral PostgreSQL with the full Portal migration chain (127.0.0.1).
 *   - The real `branch-sync-ingest` handler on 127.0.0.1, with a switch that
 *     simulates a network outage (connections are dropped).
 *   - The real Universal `HeadOfficeSyncPublisher`, `/api/ui-presence` route and
 *     `uiPresenceTracker` in a child Node process (the "branch backend service").
 *     UI windows are simulated by posting pulses / closing beacons to that route,
 *     exactly as the Universal frontend does.
 *
 * To keep the run short, this test (only) shortens the freshness window in its
 * throwaway database from 45 s to FRESH_S seconds.
 *
 * Scenarios: dispenser open, application (window) closure with the server still
 * running, network disconnection, recovery, backend service shutdown, service
 * restart, and an older branch that does not report UI activity.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { Socket } from 'node:net';
import { join, resolve } from 'node:path';
import {
  EphemeralLocalPostgres,
  REPO_ROOT,
  asAuthenticated,
  bootstrapSupabaseShims,
  getFreePort,
  replayMigrationChain,
  sha256Hex,
} from './lib/localSupabase.ts';
import {
  createBranchSyncIngestHandler,
  sanitizeUiActivity,
} from '../supabase/functions/branch-sync-ingest/handler.ts';
import { makeLocalIngestDbClient, serviceRoleRpc } from './lib/localIngestGateway.ts';
import { deriveDispenserState, type DispenserTelemetryRow } from '../src/lib/dispenserState.ts';

const UNIVERSAL_ROOT = resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version');
const BACKEND = join(UNIVERSAL_ROOT, 'backend');

const BRANCH = '55555555-bbbb-4bbb-8bbb-000000000001';
const INST = '66666666-bbbb-4bbb-8bbb-000000000001';
const LEGACY_BRANCH = '55555555-bbbb-4bbb-8bbb-000000000002';
const LEGACY_INST = '66666666-bbbb-4bbb-8bbb-000000000002';
const ADMIN = '77777777-bbbb-4bbb-8bbb-000000000001';
const API_KEY = `inst_live_${'cnx'.repeat(16)}`;
const LEGACY_KEY = `inst_live_${'old'.repeat(16)}`;
const FRESH_S = 12;

const CHILD_SOURCE = String.raw`
'use strict';
const path = require('path');
const backend = process.env.E2E_BACKEND;
const vault = require(path.join(backend, 'services', 'branchVault.js'));
const { HeadOfficeSyncPublisher } = require(path.join(backend, 'services', 'headOfficeSyncPublisher.js'));
const express = require('express');
vault.getCredentials = () => ({
  endpoint: process.env.E2E_ENDPOINT,
  apiKey: process.env.E2E_API_KEY,
  installationId: process.env.E2E_INST,
  branchId: process.env.E2E_BRANCH,
});
vault.hasCredentials = () => true;

const pub = new HeadOfficeSyncPublisher();
pub.isConfigured = () => true;
pub._getWatermarkReconciliationState = async () => ({ schemaState: 'post_055', reconciled: true });
pub.syncOnce = async () => ({ status: 'up_to_date', delivered: 0 });
pub._scheduleNextSync = () => { pub._syncTimer = pub._syncTimer || setTimeout(() => {}, 1 << 30); };
pub._clearSyncTimer = () => { if (pub._syncTimer) clearTimeout(pub._syncTimer); pub._syncTimer = null; };
pub.reconcileHistoricalDepartments = async () => ({ requeued: 0, enqueued: 0 });

const app = express();
app.use(express.json());
app.use('/api/ui-presence', require(path.join(backend, 'routes', 'uiPresence.js')));
const server = app.listen(0, '127.0.0.1', () => {
  process.stdout.write('E2E_BACKEND_PORT ' + server.address().port + '\n');
  pub.start(5000);
});
`;

interface Card {
  is_connected: boolean;
  last_heartbeat_at: string | null;
}

async function main() {
  console.log('\n=====================================================================');
  console.log(' E2E (LOCAL): Server connectivity vs Dispenser activity scenarios');
  console.log('=====================================================================\n');

  const pg = await EphemeralLocalPostgres.create('qms-cnx-e2e-');
  let gateway: http.Server | null = null;
  const children: ChildProcess[] = [];
  let failures = 0;
  let passes = 0;
  const check = (name: string, fn: () => void) => {
    try {
      fn();
      passes++;
      console.log(`  ✓ PASS: ${name}`);
    } catch (err) {
      failures++;
      console.log(`  ✗ FAIL: ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  try {
    pg.start();
    bootstrapSupabaseShims(pg);
    replayMigrationChain(pg);
    pg.execSql(`
      create or replace function private.branch_heartbeat_fresh_interval()
      returns interval language sql immutable set search_path = '' as $$ select interval '${FRESH_S} seconds' $$;
      insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data)
      values ('${ADMIN}', 'cnx-admin@example.test', now(), '{}'::jsonb) on conflict do nothing;
      insert into public.global_user_roles (user_id, role) values ('${ADMIN}', 'super_admin') on conflict do nothing;
      insert into public.branches (id, code, name, status, timezone) values
        ('${BRANCH}', 'CNX', 'Connectivity Branch', 'active', 'Asia/Karachi'),
        ('${LEGACY_BRANCH}', 'OLD', 'Legacy Branch', 'active', 'Asia/Karachi');
      insert into public.branch_installations (
        id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash, sync_protocol_version
      ) values
        ('${INST}', '${BRANCH}', 'cnx-1', 'CNX Server', 'active', '${API_KEY.slice(0, 16)}', '${sha256Hex(API_KEY)}', 2),
        ('${LEGACY_INST}', '${LEGACY_BRANCH}', 'old-1', 'Legacy Server', 'active', '${LEGACY_KEY.slice(0, 16)}', '${sha256Hex(LEGACY_KEY)}', 1);
    `);

    // ---- Local gateway with a network-outage switch -------------------------------
    const handler = createBranchSyncIngestHandler({
      createDbClient: () => makeLocalIngestDbClient(pg),
      logger: { error: () => {}, warn: () => {} },
    });
    let networkDown = false;
    const sockets = new Set<Socket>();
    const gwPort = await getFreePort();
    gateway = http.createServer((req, res) => {
      if (networkDown) {
        req.socket.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
        const response = await handler(new Request(`http://127.0.0.1:${gwPort}${req.url}`, {
          method: req.method,
          headers,
          body: req.method === 'POST' ? Buffer.concat(chunks).toString('utf8') : undefined,
        }));
        const text = await response.text();
        if (!res.destroyed) {
          res.writeHead(response.status, { 'content-type': 'application/json' });
          res.end(text);
        }
      });
    });
    gateway.on('connection', (s: Socket) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise<void>((r) => gateway!.listen(gwPort, '127.0.0.1', () => r()));
    const endpoint = `http://127.0.0.1:${gwPort}/functions/v1/branch-sync-ingest`;

    // ---- Branch backend service (child process) -----------------------------------
    async function startBackend(): Promise<{ child: ChildProcess; port: number }> {
      const child = spawn(process.execPath, ['-e', CHILD_SOURCE], {
        cwd: BACKEND,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          QMS_ALLOW_HTTP_HEAD_OFFICE: '1',
          E2E_BACKEND: BACKEND,
          E2E_ENDPOINT: endpoint,
          E2E_API_KEY: API_KEY,
          E2E_INST: INST,
          E2E_BRANCH: BRANCH,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let out = '';
      const port = await new Promise<number>((resolvePort, reject) => {
        const timer = setTimeout(() => reject(new Error(`backend did not start:\n${out.slice(-1500)}`)), 30_000);
        const onData = (d: Buffer) => {
          out += d.toString();
          const m = out.match(/E2E_BACKEND_PORT (\d+)/);
          if (m) { clearTimeout(timer); resolvePort(Number(m[1])); }
        };
        child.stdout!.on('data', onData);
        child.stderr!.on('data', (d: Buffer) => { out += d.toString(); });
        child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`backend exited ${code}:\n${out.slice(-1500)}`)); });
      });
      return { child, port };
    }

    async function pulse(port: number, payload: Record<string, unknown>, contentType = 'application/json') {
      const res = await fetch(`http://127.0.0.1:${port}/api/ui-presence`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: JSON.stringify(payload),
      });
      return res.status;
    }

    function readState(inst = INST, branch = BRANCH) {
      const cards = pg.queryJson<Card[]>(asAuthenticated(ADMIN, `
        select coalesce(jsonb_agg(jsonb_build_object('is_connected', is_connected, 'last_heartbeat_at', last_heartbeat_at)), '[]'::jsonb)::text
        from public.get_branch_monitoring_cards() where branch_id = '${branch}';`));
      const rows = pg.queryJson<DispenserTelemetryRow[]>(asAuthenticated(ADMIN, `
        select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text from (
          select installation_id, ui_activity_reported_at, dispenser_active, active_dispensers, dispenser_last_active_at
          from public.branch_installation_telemetry where installation_id = '${inst}') t;`));
      const card = cards[0];
      return {
        server: card?.is_connected ? 'online' : 'offline',
        dispenser: card ? deriveDispenserState(card, rows[0]) : 'unknown',
        activeDispensers: rows[0]?.active_dispensers ?? null,
      };
    }

    async function waitFor(label: string, want: { server: string; dispenser: string }, timeoutMs: number) {
      const t0 = Date.now();
      let last = readState();
      while (Date.now() - t0 < timeoutMs) {
        last = readState();
        if (last.server === want.server && last.dispenser === want.dispenser) {
          const s = ((Date.now() - t0) / 1000).toFixed(1);
          console.log(`    ${label}: server=${last.server} dispenser=${last.dispenser} after ${s}s`);
          return last;
        }
        await sleep(1000);
      }
      throw new Error(`${label}: expected server=${want.server} dispenser=${want.dispenser}, got server=${last.server} dispenser=${last.dispenser} after ${timeoutMs / 1000}s`);
    }

    const DISPENSER = 'dispenserwindow0001';
    const ADMIN_WINDOW = 'adminwindow00000001';
    const offlineBudget = (FRESH_S + 20) * 1000;

    // 1. Service running, Dispenser window open.
    let backend = await startBackend();
    console.log(`  Local gateway: ${endpoint}; branch backend on 127.0.0.1:${backend.port}\n`);
    await pulse(backend.port, { clientId: DISPENSER, surface: 'dispenser' });
    await pulse(backend.port, { clientId: ADMIN_WINDOW, surface: 'admin' });
    await (async () => {
      try {
        const s = await waitFor('Dispenser open', { server: 'online', dispenser: 'active' }, 20_000);
        check('Service running + Dispenser window open => Server Online, Dispenser Active', () => {
          assert.equal(s.activeDispensers, 1);
        });
      } catch (e) { check('Service running + Dispenser window open => Server Online, Dispenser Active', () => { throw e; }); }
    })();

    // 2. Application closure: Dispenser window closes (beacon is text/plain), service keeps running.
    try {
      const status = await pulse(backend.port, { clientId: DISPENSER, closing: true }, 'text/plain');
      assert.equal(status, 200);
      await waitFor('Dispenser window closed', { server: 'online', dispenser: 'inactive' }, 20_000);
      check('Dispenser window closed, server running => Server Online, Dispenser Inactive', () => {});
    } catch (e) { check('Dispenser window closed, server running => Server Online, Dispenser Inactive', () => { throw e; }); }

    // Re-open the Dispenser for the next scenarios (keep pulsing like the frontend).
    await pulse(backend.port, { clientId: DISPENSER, surface: 'dispenser' });
    const keepAlive = setInterval(() => {
      void pulse(backend.port, { clientId: DISPENSER, surface: 'dispenser' }).catch(() => {});
    }, 5_000);
    try {
      await waitFor('Dispenser reopened', { server: 'online', dispenser: 'active' }, 20_000);
      check('Dispenser reopened => Dispenser Active again', () => {});
    } catch (e) { check('Dispenser reopened => Dispenser Active again', () => { throw e; }); }

    // 3. Network disconnection.
    networkDown = true;
    for (const s of sockets) s.destroy();
    try {
      await waitFor('Network down', { server: 'offline', dispenser: 'unknown' }, offlineBudget);
      check(`Network disconnected => Server Offline within ${FRESH_S}s freshness window (Dispenser Unknown)`, () => {
        assert.equal(backend.child.exitCode, null, 'Branch backend must keep running during the outage');
      });
    } catch (e) { check(`Network disconnected => Server Offline within ${FRESH_S}s freshness window (Dispenser Unknown)`, () => { throw e; }); }

    // 4. Recovery.
    networkDown = false;
    try {
      const t0 = Date.now();
      await waitFor('Network restored', { server: 'online', dispenser: 'active' }, 120_000);
      const secs = (Date.now() - t0) / 1000;
      check('Network restored => Server Online and Dispenser Active again', () => {
        assert.ok(secs <= 60, `Recovery took ${secs}s`);
      });
    } catch (e) { check('Network restored => Server Online and Dispenser Active again', () => { throw e; }); }

    // 5. Backend service shutdown (process killed; no goodbye message).
    clearInterval(keepAlive);
    backend.child.kill('SIGKILL');
    try {
      await waitFor('Service stopped', { server: 'offline', dispenser: 'unknown' }, offlineBudget);
      check('Backend service stopped => Server Offline (Dispenser Unknown)', () => {});
    } catch (e) { check('Backend service stopped => Server Offline (Dispenser Unknown)', () => { throw e; }); }

    // 6. Service restart without any window open, then a Dispenser window opens.
    backend = await startBackend();
    try {
      await waitFor('Service restarted, no window', { server: 'online', dispenser: 'inactive' }, 30_000);
      check('Service restarted with no window open => Server Online, Dispenser Inactive', () => {});
    } catch (e) { check('Service restarted with no window open => Server Online, Dispenser Inactive', () => { throw e; }); }
    await pulse(backend.port, { clientId: 'dispenserwindow0002', surface: 'dispenser' });
    try {
      await waitFor('Dispenser opened after restart', { server: 'online', dispenser: 'active' }, 20_000);
      check('Dispenser opened after restart => Dispenser Active', () => {});
    } catch (e) { check('Dispenser opened after restart => Dispenser Active', () => { throw e; }); }

    // 7. Input hardening of the presence route and ingest sanitizer.
    const bad1 = await pulse(backend.port, { clientId: 'x', surface: 'dispenser' });
    const bad2 = await fetch(`http://127.0.0.1:${backend.port}/api/ui-presence`, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'not json',
    }).then((r) => r.status);
    check('Presence route: invalid clientId and non-JSON body are rejected (400)', () => {
      assert.equal(bad1, 400);
      assert.equal(bad2, 400);
    });
    check('Ingest sanitizer keeps only well-typed fields', () => {
      assert.equal(sanitizeUiActivity(null), null);
      assert.equal(sanitizeUiActivity({ dispenser_active: 'yes' }), null);
      assert.deepEqual(sanitizeUiActivity({ dispenser_active: true, active_dispensers: 2, extra: 'x' }), { dispenser_active: true, active_dispensers: 2 });
      assert.deepEqual(sanitizeUiActivity({ dispenser_active: false, active_dispensers: -1 }), { dispenser_active: false });
    });

    // 8. Older branch software (no ui_activity) and malformed snapshots via the RPC.
    const legacyRes = await handler(new Request(endpoint, {
      method: 'POST',
      headers: { 'x-branch-key': LEGACY_KEY, 'content-type': 'application/json' },
      body: '[]',
    }));
    const legacyBody = await legacyRes.json() as Record<string, unknown>;
    const legacyState = readState(LEGACY_INST, LEGACY_BRANCH);
    check('Older branch (bare [] heartbeat) => Server Online, Dispenser Not Reported', () => {
      assert.equal(legacyRes.status, 200);
      assert.equal(legacyBody.heartbeat_recorded, true);
      assert.equal(legacyState.server, 'online');
      assert.equal(legacyState.dispenser, 'not_reported');
    });
    const malformed = serviceRoleRpc(pg, `public.record_branch_heartbeat(p_installation_id => '${LEGACY_INST}'::uuid, p_ui_activity => '{"dispenser_active":"maybe","active_dispensers":99999}'::jsonb)`);
    check('Malformed ui_activity never fails the heartbeat and is ignored', () => {
      assert.equal(malformed.error, null, JSON.stringify(malformed.error));
      assert.equal(malformed.data?.heartbeat_recorded, true);
      assert.equal(malformed.data?.ui_activity_recorded, false);
      assert.equal(readState(LEGACY_INST, LEGACY_BRANCH).dispenser, 'not_reported');
    });
    const threeArg = serviceRoleRpc(pg, `public.record_branch_heartbeat(p_installation_id => '${LEGACY_INST}'::uuid, p_client_ip => NULL, p_protocol_version => 1)`);
    check('Deployed gateway call shape (3 named args) still resolves', () => {
      assert.equal(threeArg.error, null, JSON.stringify(threeArg.error));
      assert.equal(threeArg.data?.heartbeat_recorded, true);
    });
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
    if (gateway) {
      gateway.closeAllConnections?.();
      await new Promise<void>((r) => gateway!.close(() => r()));
    }
    pg.stop();
  }

  console.log(`\nSummary: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
