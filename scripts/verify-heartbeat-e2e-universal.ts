/**
 * End-to-end local verification: HITZQMS Universal five-second heartbeat
 * against the Head Office Portal `branch-sync-ingest` gateway.
 *
 * Strictly local:
 *   - Ephemeral PostgreSQL with the full Portal migration chain (127.0.0.1).
 *   - The real Portal edge handler (`branch-sync-ingest/handler.ts`) served over
 *     HTTP on 127.0.0.1, backed by that database through service_role RPCs.
 *   - The real Universal `HeadOfficeSyncPublisher` running in a separate Node
 *     process (NODE_ENV=test + QMS_ALLOW_HTTP_HEAD_OFFICE=1, the Universal's own
 *     loopback-only test switch), with vault credentials and the local
 *     watermark/outbox DB stubbed. No cloud endpoint is contacted.
 *
 * Verifies: 5 s cadence, client-side non-overlap (including a slow 3 s and a
 * timed-out 6 s request), x-branch-key authentication, v1 -> v2 ratchet on the
 * first heartbeat, heartbeat telemetry updates without touching events or
 * summaries, server-side connectivity, and revocation detection.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { existsSync } from 'node:fs';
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
import { createBranchSyncIngestHandler } from '../supabase/functions/branch-sync-ingest/handler.ts';
import { makeLocalIngestDbClient } from './lib/localIngestGateway.ts';

const UNIVERSAL_ROOT = resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version');
const PUBLISHER = join(UNIVERSAL_ROOT, 'backend', 'services', 'headOfficeSyncPublisher.js');
const VAULT = join(UNIVERSAL_ROOT, 'backend', 'services', 'branchVault.js');

const BRANCH = '55555555-aaaa-4aaa-8aaa-000000000001';
const INST = '66666666-aaaa-4aaa-8aaa-000000000001';
const ADMIN = '77777777-aaaa-4aaa-8aaa-000000000001';
const API_KEY = `inst_live_${'e2e'.repeat(16)}`;

const RUN_MS = 34_000;
const REVOKE_AT_MS = 35_000;
const STOP_AT_MS = 43_000;
// Server-side injected latency per heartbeat request number (1-based).
const INJECTED_DELAY_MS: Record<number, number> = { 3: 3000, 5: 6000 };

interface ServerHit {
  n: number;
  startedAt: number;
  endedAt: number;
  status: number;
  hasKey: boolean;
  protocol: string | null;
  bodyText: string;
  response: Record<string, unknown>;
}

const CHILD_SOURCE = String.raw`
'use strict';
const publisherPath = process.env.E2E_PUBLISHER;
const vault = require(process.env.E2E_VAULT);
const { HeadOfficeSyncPublisher } = require(publisherPath);
vault.getCredentials = () => ({
  endpoint: process.env.E2E_ENDPOINT,
  apiKey: process.env.E2E_API_KEY,
  installationId: process.env.E2E_INST,
  branchId: process.env.E2E_BRANCH,
});
vault.hasCredentials = () => true;

const pub = new HeadOfficeSyncPublisher();
const log = [];
const t0 = Date.now();
let syncOnceCalls = 0;
pub.isConfigured = () => true;
pub._getWatermarkReconciliationState = async () => ({ schemaState: 'post_055', reconciled: true });
pub.syncOnce = async () => { syncOnceCalls++; return { status: 'up_to_date', delivered: 0 }; };
pub._scheduleNextSync = () => { pub._syncTimer = pub._syncTimer || setTimeout(() => {}, 1 << 30); };
pub._clearSyncTimer = () => { if (pub._syncTimer) clearTimeout(pub._syncTimer); pub._syncTimer = null; };
pub.reconcileHistoricalDepartments = async () => ({ requeued: 0, enqueued: 0 });

const origCheck = pub.checkConnectivity.bind(pub);
let inFlight = 0;
let maxInFlight = 0;
pub.checkConnectivity = async () => {
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  const start = Date.now() - t0;
  let ok = false;
  try { ok = await origCheck(); } finally {
    inFlight--;
    log.push({ start, end: Date.now() - t0, ok, revoked: pub._isRevoked, error: pub._lastError });
  }
  return ok;
};
let revocationEvents = 0;
pub.on('revocation', () => { revocationEvents++; });

pub.start(5000);
setTimeout(() => {
  pub.stop();
  process.stdout.write('E2E_RESULT ' + JSON.stringify({
    log, maxInFlight, syncOnceCalls, revocationEvents,
    lastHeartbeatAt: pub._lastHeartbeatAt, isRevoked: pub._isRevoked,
  }) + '\n');
  setTimeout(() => process.exit(0), 200);
}, Number(process.env.E2E_STOP_AT_MS));
`;

async function main() {
  console.log('\n=====================================================================');
  console.log(' E2E (LOCAL): Universal 5 s heartbeat -> Portal branch-sync-ingest');
  console.log('=====================================================================\n');
  assert.ok(existsSync(PUBLISHER), `Universal publisher not found at ${PUBLISHER}`);

  const pg = await EphemeralLocalPostgres.create('qms-hb-e2e-');
  let server: http.Server | null = null;
  let failures = 0;
  const check = (name: string, fn: () => void) => {
    try {
      fn();
      console.log(`  ✓ PASS: ${name}`);
    } catch (err) {
      failures++;
      console.log(`  ✗ FAIL: ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  try {
    pg.start();
    bootstrapSupabaseShims(pg);
    replayMigrationChain(pg);
    pg.execSql(`
      insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data)
      values ('${ADMIN}', 'e2e-admin@example.test', now(), '{}'::jsonb) on conflict do nothing;
      insert into public.global_user_roles (user_id, role) values ('${ADMIN}', 'super_admin') on conflict do nothing;
      insert into public.branches (id, code, name, status, timezone)
      values ('${BRANCH}', 'E2E', 'E2E Branch', 'active', 'Asia/Karachi');
      insert into public.branch_installations (
        id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash, sync_protocol_version
      ) values ('${INST}', '${BRANCH}', 'e2e-1', 'E2E Server', 'active', '${API_KEY.slice(0, 16)}', '${sha256Hex(API_KEY)}', 1);
    `);

    const handler = createBranchSyncIngestHandler({
      createDbClient: () => makeLocalIngestDbClient(pg),
      logger: { error: () => {}, warn: () => {} },
    });

    const hits: ServerHit[] = [];
    let counter = 0;
    const serverT0 = Date.now();
    const port = await getFreePort();
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const n = ++counter;
        const startedAt = Date.now() - serverT0;
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v);
        }
        if (INJECTED_DELAY_MS[n]) await new Promise((r) => setTimeout(r, INJECTED_DELAY_MS[n]));
        const response = await handler(
          new Request(`http://127.0.0.1:${port}${req.url}`, {
            method: req.method,
            headers,
            body: req.method === 'POST' ? bodyText : undefined,
          }),
        );
        const text = await response.text();
        hits.push({
          n,
          startedAt,
          endedAt: Date.now() - serverT0,
          status: response.status,
          hasKey: Boolean(req.headers['x-branch-key']),
          protocol: (req.headers['x-sync-protocol-version'] as string) ?? null,
          bodyText,
          response: (() => { try { return JSON.parse(text); } catch { return {}; } })(),
        });
        if (!res.destroyed) {
          res.writeHead(response.status, { 'content-type': 'application/json' });
          res.end(text);
        }
      });
    });
    await new Promise<void>((r) => server!.listen(port, '127.0.0.1', () => r()));
    const endpoint = `http://127.0.0.1:${port}/functions/v1/branch-sync-ingest`;
    console.log(`  Local gateway: ${endpoint}`);
    console.log(`  Running Universal publisher for ${STOP_AT_MS / 1000}s (revocation injected at ${REVOKE_AT_MS / 1000}s)…\n`);

    const child = spawn(process.execPath, ['-e', CHILD_SOURCE], {
      cwd: join(UNIVERSAL_ROOT, 'backend'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        QMS_ALLOW_HTTP_HEAD_OFFICE: '1',
        E2E_PUBLISHER: PUBLISHER,
        E2E_VAULT: VAULT,
        E2E_ENDPOINT: endpoint,
        E2E_API_KEY: API_KEY,
        E2E_INST: INST,
        E2E_BRANCH: BRANCH,
        E2E_STOP_AT_MS: String(STOP_AT_MS),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childOut = '';
    child.stdout.on('data', (d) => { childOut += d.toString(); });
    child.stderr.on('data', (d) => { childOut += d.toString(); });

    // Mid-run: connectivity snapshot while heartbeating, then revoke.
    await new Promise((r) => setTimeout(r, RUN_MS));
    const liveCard = pg.queryJson<Array<{ is_connected: boolean; age: number }>>(asAuthenticated(
      ADMIN,
      `select coalesce(jsonb_agg(jsonb_build_object('is_connected', is_connected,
         'age', extract(epoch from now() - last_heartbeat_at))), '[]'::jsonb)::text
       from public.get_branch_monitoring_cards() where branch_id = '${BRANCH}';`,
    ));
    const dbState = pg.queryJson<Record<string, unknown>>(`
      select jsonb_build_object(
        'proto', bi.sync_protocol_version,
        'events', (select count(*) from public.ingested_events where branch_id = '${BRANCH}'),
        'summaries', (select count(*) from public.branch_daily_summaries where branch_id = '${BRANCH}'),
        'telemetry_hb', (select last_heartbeat_at is not null from public.branch_installation_telemetry where installation_id = '${INST}'),
        'ingested_at', bi.last_ingested_at
      )::text from public.branch_installations bi where bi.id = '${INST}';
    `);
    await new Promise((r) => setTimeout(r, REVOKE_AT_MS - RUN_MS));
    pg.execSql(`update public.branch_installations set status = 'revoked', revoked_at = now() where id = '${INST}';`);

    await new Promise<void>((r) => child.on('exit', () => r()));
    const line = childOut.split(/\r?\n/).find((l) => l.startsWith('E2E_RESULT '));
    assert.ok(line, `Universal child produced no result:\n${childOut.slice(-2000)}`);
    const result = JSON.parse(line.slice('E2E_RESULT '.length)) as {
      log: Array<{ start: number; end: number; ok: boolean; revoked: boolean; error: string | null }>;
      maxInFlight: number;
      syncOnceCalls: number;
      revocationEvents: number;
      lastHeartbeatAt: string | null;
      isRevoked: boolean;
    };

    console.log('  Client heartbeat timeline (ms since start):');
    for (const e of result.log) {
      console.log(`    start=${String(e.start).padStart(6)} end=${String(e.end).padStart(6)} ok=${e.ok}${e.revoked ? ' revoked' : ''}${!e.ok && e.error ? ` (${e.error})` : ''}`);
    }
    console.log('  Server hits:');
    for (const h of hits) {
      console.log(`    #${h.n} start=${String(h.startedAt).padStart(6)} end=${String(h.endedAt).padStart(6)} status=${h.status} proto=${h.protocol} ${h.response.code ? 'code=' + String(h.response.code) : 'recorded=' + String(h.response.heartbeat_recorded)}`);
    }
    console.log('');

    const preRevoke = result.log.filter((e) => e.start < REVOKE_AT_MS - 500);
    const starts = result.log.map((e) => e.start);

    check('Heartbeats are never in flight concurrently on the branch (non-overlapping)', () => {
      assert.equal(result.maxInFlight, 1);
      for (let i = 1; i < result.log.length; i++) {
        assert.ok(result.log[i].start >= result.log[i - 1].end, `Heartbeat ${i + 1} started before ${i} settled`);
      }
    });

    check('Five-second cadence: one heartbeat per 5 s (fixed-rate, minus time spent in flight)', () => {
      // 0 s initial probe + every 5 s => ~9 heartbeats in 43 s.
      assert.ok(result.log.length >= 8 && result.log.length <= 10, `Expected ~9 heartbeats, got ${result.log.length}`);
      // Entry 0 is the immediate probe from start(); the fixed-rate loop begins at entry 1.
      // A tick is armed 5 s after the previous tick fired, or 250 ms after it settled
      // when it ran longer than 5 s. Each tick also runs the synchronous fail-closed
      // security check (~0.7-0.9 s locally) before the request, hence the tolerance.
      const normalGaps: number[] = [];
      for (let i = 2; i < starts.length; i++) {
        const prev = result.log[i - 1];
        const gap = starts[i] - prev.start;
        const prevDuration = prev.end - prev.start;
        assert.ok(gap >= 4400, `Gap ${i}: ${gap} ms is shorter than the 5 s cadence`);
        assert.ok(gap <= Math.max(5000, prevDuration + 250) + 1300, `Gap ${i}: ${gap} ms (prev took ${prevDuration} ms)`);
        if (prevDuration < 2000) normalGaps.push(gap);
      }
      const avg = normalGaps.reduce((a, b) => a + b, 0) / normalGaps.length;
      console.log(`    cadence: ${normalGaps.join(', ')} ms (avg ${Math.round(avg)} ms)`);
      assert.ok(Math.abs(avg - 5000) <= 400, `Average period ${avg} ms`);
    });

    check('Slow (3 s) heartbeat completes; timed-out (6 s) heartbeat is abandoned at ~4 s and recovers next tick', () => {
      const slow = result.log[2];
      assert.ok(slow.ok && slow.end - slow.start >= 2800 && slow.end - slow.start < 4000, `slow=${JSON.stringify(slow)}`);
      const timedOut = result.log[4];
      assert.equal(timedOut.ok, false);
      assert.ok(timedOut.end - timedOut.start <= 4800, `Heartbeat timeout not bounded: ${timedOut.end - timedOut.start} ms`);
      assert.equal(result.log[5].ok, true, 'Next heartbeat must recover');
    });

    check('Every request is an authenticated empty batch; v1 -> v2 ratchet on first heartbeat', () => {
      assert.ok(hits.length >= result.log.length);
      for (const h of hits) {
        assert.equal(h.hasKey, true, 'x-branch-key required');
        const parsed = JSON.parse(h.bodyText);
        // A bare `[]`, or the object envelope `{ events: [], ui_activity }` used by
        // Universal 2.0.3+ to report Dispenser UI activity.
        const events = Array.isArray(parsed) ? parsed : parsed.events;
        assert.ok(Array.isArray(events) && events.length === 0, 'Heartbeat must be an empty batch');
      }
      const ok = hits.filter((h) => h.status === 200).sort((a, b) => a.n - b.n);
      assert.ok(ok.every((h) => h.response.heartbeat_recorded === true), 'Every accepted heartbeat is recorded');
      assert.ok(ok.every((h) => h.response.heartbeat_interval_seconds === 5));
      assert.equal(dbState.proto, 2);
    });

    check('Heartbeats update telemetry only (no events, no summaries, no last_ingested_at)', () => {
      assert.equal(dbState.events, 0);
      assert.equal(dbState.summaries, 0);
      assert.equal(dbState.telemetry_hb, true);
      assert.equal(dbState.ingested_at, null);
      assert.equal(result.syncOnceCalls <= 1, true, 'Heartbeats must not trigger event sync while online');
    });

    check('Portal reports the branch connected with a fresh heartbeat (< 10 s old)', () => {
      assert.equal(liveCard.length, 1);
      assert.equal(liveCard[0].is_connected, true);
      assert.ok(Number(liveCard[0].age) < 10, `Heartbeat age ${liveCard[0].age}s`);
    });

    check('Revocation is detected on the next heartbeat (403) without crashing the loop', () => {
      const post = result.log.filter((e) => e.start >= REVOKE_AT_MS);
      assert.ok(post.length >= 1, 'At least one heartbeat after revocation');
      assert.ok(post.every((e) => e.ok === false));
      assert.equal(result.isRevoked, true);
      assert.ok(result.revocationEvents >= 1);
      assert.ok(hits.some((h) => h.status === 403 && h.response.code === 'INSTALLATION_REVOKED'));
      assert.ok(preRevoke.length >= 6);
    });
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    pg.stop();
  }

  console.log(`\nSummary: ${7 - failures} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
