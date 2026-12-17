/**
 * Local PostgreSQL + Edge Function Handler verification suite for
 * Wave 1.3 — Finding H-5: Branch Ingestion Security Hardening.
 *
 * Spins up an ephemeral local PostgreSQL 15+ instance in os.tmpdir(), replays
 * the full repository migration chain, reproduces pre-fix H-5 SQL gaps, applies
 * `20261215000300_harden_branch_ingestion_security.sql`, wires the real
 * `branch-sync-ingest` handler, and verifies:
 *
 *  1. Request-size enforcement: oversized Content-Length, malformed Content-Length,
 *     oversized chunked ReadableStream (no Content-Length) cancelled mid-stream,
 *     spoofed small Content-Length with oversized stream, multi-byte UTF-8 overflow.
 *  2. Strict payload validation: empty body, malformed JSON, `{}`, `null`, primitives,
 *     `{ events: null / "bad" / {} }`, >100 events — NEVER converted into 200 heartbeats.
 *  3. Safe database error handling: raw SQL errors on batch, heartbeat, and auth lookup
 *     NEVER leak SQL details, table/column/constraint names, or raw `err.message`.
 *  4. SQL-layer PII protection: recursive nested object/array detection across payload,
 *     metadata, and actor in `ingest_branch_event_batch` (42201) + table trigger on
 *     `public.ingested_events`, plus Edge Function actor/payload/metadata parity.
 *  5. Installation identity verification: submitted `installation_id` mismatches (same-branch
 *     sibling, cross-branch, non-UUID, top-level envelope) rejected 403 / SQLSTATE 40304.
 *  6. Positive paths: legitimate heartbeats (`[]`, `{ events: [] }`, v2 envelope),
 *     valid batches (matching or omitted/null `installation_id`), C-2 mixed poison-pill
 *     isolation, H-4 suspended/revoked enforcement, and password-only AAL1 preservation.
 *
 * Strictly local: ZERO remote Supabase calls, ZERO production SQL, ZERO deploys.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createBranchSyncIngestHandler,
  MAX_PAYLOAD_BYTES,
  type IngestDbClient,
  type IngestInstallationRecord,
} from '../supabase/functions/branch-sync-ingest/handler.ts';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];
const REPO_ROOT = resolve(import.meta.dirname, '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const H5_MIGRATION = '20261215000300_harden_branch_ingestion_security.sql';

const CANDIDATE_PG_BINS = [
  process.env.PG_BIN_DIR,
  'C:\\Program Files\\PostgreSQL\\15\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version', 'installer', 'postgresql', 'pgsql', 'bin'),
  '/usr/lib/postgresql/15/bin',
  '/usr/lib/postgresql/16/bin',
].filter((dir): dir is string => Boolean(dir));

/** Point-in-time suites may replay migrations that predate the dedicated heartbeat RPC. */
function heartbeatRpcAvailable(pg: { queryJson<T>(sql: string): T }): boolean {
  return pg.queryJson<{ ok: boolean }>(
    `select jsonb_build_object('ok', exists (select 1 from pg_proc where proname = 'record_branch_heartbeat' and pronamespace = 'public'::regnamespace))::text;`,
  ).ok;
}

function resolvePgBinDir(): string {
  const exe = process.platform === 'win32' ? 'initdb.exe' : 'initdb';
  for (const dir of CANDIDATE_PG_BINS) {
    if (existsSync(join(dir, exe))) return dir;
  }
  throw new Error(
    `Local PostgreSQL binaries (${exe}) not found. Set PG_BIN_DIR or install PostgreSQL locally.`,
  );
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to obtain free TCP port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

async function runTest(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`  PASS: ${name}`);
  } catch (err) {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    results.push({ name, passed: false, error: message });
    console.error(`  FAIL: ${name}\n        ${message}`);
  }
}

class EphemeralLocalPostgres {
  readonly binDir: string;
  readonly dataDir: string;
  readonly logFile: string;
  readonly port: number;
  private started = false;
  private static readonly EXEC_TIMEOUT_MS = 30_000;

  constructor(binDir: string, dataDir: string, port: number) {
    this.binDir = binDir;
    this.dataDir = dataDir;
    this.logFile = join(dataDir, 'postgres.log');
    this.port = port;
  }

  private bin(name: string): string {
    return join(this.binDir, process.platform === 'win32' ? `${name}.exe` : name);
  }

  start() {
    execFileSync(
      this.bin('initdb'),
      ['-D', this.dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-locale'],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS },
    );
    try {
      execFileSync(
        this.bin('pg_ctl'),
        [
          '-D',
          this.dataDir,
          '-l',
          this.logFile,
          '-o',
          `-h 127.0.0.1 -p ${this.port} -k ""`,
          '-w',
          'start',
        ],
        { stdio: 'ignore', timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS },
      );
      this.started = true;
    } catch (err) {
      const logTail = existsSync(this.logFile)
        ? readFileSync(this.logFile, 'utf8').slice(-2000)
        : '(no postgres.log)';
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`pg_ctl start failed: ${message}\npostgres.log:\n${logTail}`);
    }
  }

  stop() {
    if (this.started || existsSync(join(this.dataDir, 'postmaster.pid'))) {
      try {
        execFileSync(this.bin('pg_ctl'), ['-D', this.dataDir, '-m', 'fast', '-w', 'stop'], {
          stdio: 'ignore',
          timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS,
        });
      } catch {
        // Best-effort cleanup
      }
      this.started = false;
    }
    try {
      rmSync(this.dataDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  execFile(sqlPath: string) {
    execFileSync(
      this.bin('psql'),
      [
        '-h',
        '127.0.0.1',
        '-p',
        String(this.port),
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-q',
        '-f',
        sqlPath,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS,
      },
    );
  }

  execSql(sql: string) {
    const tmpSql = join(this.dataDir, `e_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
    writeFileSync(tmpSql, sql, 'utf8');
    try {
      this.execFile(tmpSql);
    } finally {
      try {
        rmSync(tmpSql, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  queryJson<T>(sql: string): T {
    const tmpSql = join(this.dataDir, `q_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
    writeFileSync(tmpSql, sql, 'utf8');
    try {
      const stdout = execFileSync(
        this.bin('psql'),
        [
          '-h',
          '127.0.0.1',
          '-p',
          String(this.port),
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
          '-t',
          '-A',
          '-f',
          tmpSql,
        ],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: EphemeralLocalPostgres.EXEC_TIMEOUT_MS,
        },
      );
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && (line.startsWith('{') || line.startsWith('[') || line === 'null'));
      const jsonLine = lines.at(-1);
      if (!jsonLine) {
        throw new Error(`Expected JSON output from psql, got: ${stdout}`);
      }
      return JSON.parse(jsonLine) as T;
    } finally {
      try {
        rmSync(tmpSql, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  queryJsonWithPgError<T>(sql: string): { data: T | null; error: { message: string; code?: string } | null } {
    try {
      const data = this.queryJson<T>(sql);
      return { data, error: null };
    } catch (err: unknown) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: unknown }).stderr ?? '')
          : err instanceof Error
          ? err.message
          : String(err);
      const codeMatch = /SQLSTATE\s+([0-9A-Z]{5})/i.exec(stderr);
      return {
        data: null,
        error: {
          message: stderr.trim(),
          code: codeMatch?.[1],
        },
      };
    }
  }
}

const BRANCH_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_B = '22222222-2222-4222-8222-222222222222';
const DEPT_A = 'dddd1111-1111-4111-8111-111111111111';

const INST_A_PRIMARY = 'a0000001-0000-4000-8000-000000000001';
const INST_A_SIBLING = 'a0000002-0000-4000-8000-000000000002';
const INST_A_SUSPENDED = 'a0000003-0000-4000-8000-000000000003';
const INST_A_REVOKED = 'a0000004-0000-4000-8000-000000000004';
const INST_B_PRIMARY = 'b0000001-0000-4000-8000-000000000001';

const KEY_A_PRIMARY = 'inst_live_h5_alpha_primary_0123456789abcdef0123456789abcdef';
const KEY_A_SIBLING = 'inst_live_h5_alpha_sibling_fedcba9876543210fedcba9876543210';
const KEY_A_SUSPENDED = 'inst_live_h5_alpha_suspend_11112222333344445555666677778888';
const KEY_A_REVOKED = 'inst_live_h5_alpha_revoked_9999aaaabbbbccccddddeeeeffff0000';
const KEY_B_PRIMARY = 'inst_live_h5_beta_primary_abcdef0123456789abcdef0123456789';

function bootstrapSupabaseShims(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create role supabase_read_only_user nologin;

    create schema if not exists auth;
    create schema if not exists extensions;
    create extension if not exists pgcrypto with schema extensions;
    create publication supabase_realtime;

    grant usage on schema public to anon, authenticated, service_role, supabase_read_only_user;
    grant usage on schema auth to authenticated, service_role;

    create table auth.users (
      id uuid primary key,
      email text,
      email_confirmed_at timestamptz default now(),
      deleted_at timestamptz,
      banned_until timestamptz,
      created_at timestamptz default now(),
      raw_user_meta_data jsonb default '{}'::jsonb
    );

    create or replace function auth.jwt()
    returns jsonb
    language sql
    stable
    as $$
      select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
    $$;

    create or replace function auth.uid()
    returns uuid
    language sql
    stable
    as $$
      select nullif(auth.jwt() ->> 'sub', '')::uuid;
    $$;

    create or replace function auth.role()
    returns text
    language sql
    stable
    as $$
      select coalesce(auth.jwt() ->> 'role', '');
    $$;
  `);
}

function seedFixtures(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_A}', 'BR_A', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_B}', 'BR_B', 'Branch Beta', 'active', 'Asia/Karachi');

    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash
    ) values
      ('${INST_A_PRIMARY}', '${BRANCH_A}', 'h5-alpha-1', 'Alpha Server 1', 'active',
       '${KEY_A_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_A_PRIMARY)}'),
      ('${INST_A_SIBLING}', '${BRANCH_A}', 'h5-alpha-2', 'Alpha Server 2', 'active',
       '${KEY_A_SIBLING.slice(0, 16)}', '${sha256Hex(KEY_A_SIBLING)}'),
      ('${INST_A_SUSPENDED}', '${BRANCH_A}', 'h5-alpha-susp', 'Alpha Suspended', 'suspended',
       '${KEY_A_SUSPENDED.slice(0, 16)}', '${sha256Hex(KEY_A_SUSPENDED)}'),
      ('${INST_A_REVOKED}', '${BRANCH_A}', 'h5-alpha-rev', 'Alpha Revoked', 'revoked',
       '${KEY_A_REVOKED.slice(0, 16)}', '${sha256Hex(KEY_A_REVOKED)}'),
      ('${INST_B_PRIMARY}', '${BRANCH_B}', 'h5-beta-1', 'Beta Server 1', 'active',
       '${KEY_B_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_B_PRIMARY)}');
  `);
}

function createPgIngestClient(pg: EphemeralLocalPostgres): {
  client: IngestDbClient;
  getRpcCallCount: () => number;
  resetRpcCallCount: () => void;
} {
  let rpcCallCount = 0;

  const client: IngestDbClient = {
    async findInstallationByKeyHash(apiKeyHash: string) {
      return pg.queryJsonWithPgError<IngestInstallationRecord | null>(`
        begin;
        set local role service_role;
        select coalesce((
          select row_to_json(t)::text
          from (
            select id, branch_id, installation_code, display_name, status::text as status,
                   revoked_at, sync_protocol_version
            from public.branch_installations
            where api_key_hash = ${sqlLiteral(apiKeyHash)}
          ) t
        ), 'null');
        commit;
      `);
    },

    async rpc(fn: string, args: Record<string, unknown>) {
      rpcCallCount++;
      assert.ok(fn === 'ingest_branch_event_batch' || fn === 'record_branch_heartbeat', `Unexpected RPC ${fn}`);
      const instId = String(args.p_installation_id);
      const eventsSql = args.p_events === undefined ? "'[]'::jsonb" : args.p_events === null ? 'NULL::jsonb' : `${sqlLiteral(JSON.stringify(args.p_events))}::jsonb`;
      const clientIp = args.p_client_ip ? sqlLiteral(String(args.p_client_ip)) : 'NULL';
      const proto = args.p_protocol_version === undefined ? '1' : String(Number(args.p_protocol_version));

      return pg.queryJsonWithPgError<Record<string, unknown>>(`
        begin;
        set local role service_role;
        do $$
        declare
          v_res jsonb;
        begin
          v_res := ${fn === 'record_branch_heartbeat' && heartbeatRpcAvailable(pg)
            ? `public.record_branch_heartbeat(${sqlLiteral(instId)}::uuid, ${clientIp}, ${proto})`
            : `public.ingest_branch_event_batch(${sqlLiteral(instId)}::uuid, ${eventsSql}, ${clientIp}, ${proto})`};
          perform set_config('app.last_rpc_result', v_res::text, true);
        exception when others then
          raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
        end;
        $$;
        select current_setting('app.last_rpc_result');
        commit;
      `);
    },
  };

  return {
    client,
    getRpcCallCount: () => rpcCallCount,
    resetRpcCallCount: () => {
      rpcCallCount = 0;
    },
  };
}

function callIngestSqlDirect(
  pg: EphemeralLocalPostgres,
  installationId: string,
  eventsSqlExpr: string,
  protocolVersion = 1,
) {
  return pg.queryJsonWithPgError<Record<string, unknown>>(`
    begin;
    set local role service_role;
    do $$
    declare
      v_res jsonb;
    begin
      v_res := public.ingest_branch_event_batch(
        ${sqlLiteral(installationId)}::uuid,
        ${eventsSqlExpr},
        '127.0.0.1',
        ${protocolVersion}
      );
      perform set_config('app.last_rpc_result', v_res::text, true);
    exception when others then
      raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
    end;
    $$;
    select current_setting('app.last_rpc_result');
    commit;
  `);
}

function makeEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const ticketId = (overrides.aggregate_id as string | undefined) ?? randomUUID();
  return {
    event_id: randomUUID(),
    branch_id: BRANCH_A,
    installation_id: INST_A_PRIMARY,
    aggregate_type: 'ticket',
    aggregate_id: ticketId,
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: '2026-12-15T10:00:00.000Z',
    actor: { type: 'branch_device', id: 'dispenser_01' },
    metadata: { timezone: 'Asia/Karachi' },
    payload: {
      ticket_id: ticketId,
      ticket_number: 'A101',
      department_id: DEPT_A,
      priority: 'normal',
    },
    ...overrides,
  };
}

function makePostReq(
  key: string,
  rawBody: string,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-branch-key': key,
      ...extraHeaders,
    },
    body: rawBody,
  });
}

function makeStreamReq(
  key: string,
  stream: ReadableStream<Uint8Array>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-branch-key': key,
      ...extraHeaders,
    },
    body: stream,
    // @ts-expect-error Node fetch RequestInit requires duplex: 'half' for ReadableStream bodies
    duplex: 'half',
  });
}

async function main() {
  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_h5_ingest_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  console.log('\n=============================================================================');
  console.log(' QMS HEAD OFFICE PORTAL — WAVE 1.3 (H-5) INGESTION SECURITY TEST SUITE');
  console.log('=============================================================================\n');

  try {
    pg.start();
    bootstrapSupabaseShims(pg);

    const migrationFiles = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const skipEnvSpecific = new Set([
      '20261209000100_temp_super_admin_72h_mfa_exception.sql',
    ]);

    for (const file of migrationFiles) {
      if (skipEnvSpecific.has(file) || file >= H5_MIGRATION) continue;
      if (file === '20261121000100_phase04_live_monitoring_and_realtime.sql') {
        pg.execSql(`
          insert into public.branches (id, code, name, status, timezone)
          values ('4a917d54-a1f8-49b9-b770-afc0bf8736b0', 'LHR_SEED', 'Bootstrap Seed Branch', 'active', 'Asia/Karachi')
          on conflict (id) do nothing;
        `);
      }
      pg.execFile(join(MIGRATIONS_DIR, file));
    }

    seedFixtures(pg);

    // -------------------------------------------------------------------------
    // TEST 0: Pre-fix SQL baseline reproduction (NULL payload, installation spoofing, SQL PII)
    // -------------------------------------------------------------------------
    await runTest('0. Pre-fix SQL baseline reproduces H-5 gaps (NULL heartbeat coercion, spoofed installation_id, missing SQL PII check)', () => {
      // Pre-fix: NULL p_events coerced to [] and succeeded
      const preNull = pg.queryJson<{ success: boolean; accepted_count: number }>(`
        begin;
        set local role service_role;
        select public.ingest_branch_event_batch('${INST_A_PRIMARY}'::uuid, null::jsonb, '127.0.0.1', 1)::text;
        rollback;
      `);
      assert.equal(preNull.success, true);

      // Pre-fix: spoofed installation_id + PII event accepted straight into ingested_events
      const spoofedPii = makeEvent({
        installation_id: INST_A_SIBLING,
        payload: { ticket_number: 'P1', patient_name: 'Leaked Citizen', cnic: '35202-1234567-1' },
      });
      const preSpoofPii = pg.queryJson<{ accepted_count: number }>(`
        begin;
        set local role service_role;
        select public.ingest_branch_event_batch(
          '${INST_A_PRIMARY}'::uuid,
          ${sqlLiteral(JSON.stringify([spoofedPii]))}::jsonb,
          '127.0.0.1',
          1
        )::text;
        rollback;
      `);
      assert.equal(preSpoofPii.accepted_count, 1, 'Pre-fix SQL accepted spoofed installation_id and PII');
    });

    // -------------------------------------------------------------------------
    // Apply Wave 1.3 H-5 Migration
    // -------------------------------------------------------------------------
    pg.execFile(join(MIGRATIONS_DIR, H5_MIGRATION));

    const { client: pgIngestClient, getRpcCallCount, resetRpcCallCount } = createPgIngestClient(pg);
    const silentLogger = { error: () => {}, warn: () => {} };
    const handler = createBranchSyncIngestHandler({
      createDbClient: () => pgIngestClient,
      logger: silentLogger,
    });

    // -------------------------------------------------------------------------
    // TEST 1: Request-size enforcement (Content-Length + Chunked Streaming + Multi-byte UTF-8)
    // -------------------------------------------------------------------------
    await runTest('1. Request-size enforcement blocks oversized Content-Length, malformed Content-Length, oversized chunked streams, spoofed headers, and multi-byte UTF-8', async () => {
      resetRpcCallCount();

      // 1a. Oversized Content-Length header rejected immediately with 413 (even before auth/RPC)
      const overHeaderRes = await handler(
        makePostReq(KEY_A_PRIMARY, '[]', { 'content-length': String(MAX_PAYLOAD_BYTES + 1) }),
      );
      assert.equal(overHeaderRes.status, 413);
      assert.equal((await overHeaderRes.json()).code, 'PAYLOAD_TOO_LARGE');

      // 1b. Malformed/negative Content-Length rejected with 400
      for (const badLen of ['-10', 'abc', '12.34']) {
        const badLenRes = await handler(
          makePostReq(KEY_A_PRIMARY, '[]', { 'content-length': badLen }),
        );
        assert.equal(badLenRes.status, 400, `Content-Length '${badLen}' must return 400`);
        assert.equal((await badLenRes.json()).code, 'INVALID_CONTENT_LENGTH');
      }

      // 1c. Chunked ReadableStream with NO Content-Length exceeding 2 MB is cancelled mid-stream
      let chunksPulled = 0;
      let streamCancelled = false;
      const chunkSize = 256 * 1024; // 256 KB per chunk; 9 chunks = 2.25 MB > 2 MB; stream offers 100 chunks (25 MB)
      const chunkBytes = new Uint8Array(chunkSize).fill(0x20); // ASCII spaces
      const oversizedChunkedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled++;
          if (chunksPulled > 100) {
            controller.close();
            return;
          }
          controller.enqueue(chunkBytes);
        },
        cancel() {
          streamCancelled = true;
        },
      });
      const chunkedRes = await handler(makeStreamReq(KEY_A_PRIMARY, oversizedChunkedStream));
      assert.equal(chunkedRes.status, 413);
      assert.equal((await chunkedRes.json()).code, 'PAYLOAD_TOO_LARGE');
      assert.equal(streamCancelled, true, 'Oversized chunked stream MUST be cancelled immediately');
      assert.ok(
        chunksPulled <= 12,
        `Streaming reader must stop shortly after exceeding 2 MB (pulled ${chunksPulled} chunks of 256 KB)`,
      );

      // 1d. Spoofed small Content-Length: 16 with oversized chunked body is still blocked at 413
      let spoofStreamCancelled = false;
      let spoofPulled = 0;
      const spoofedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          spoofPulled++;
          if (spoofPulled > 50) {
            controller.close();
            return;
          }
          controller.enqueue(chunkBytes);
        },
        cancel() {
          spoofStreamCancelled = true;
        },
      });
      const spoofLenRes = await handler(
        makeStreamReq(KEY_A_PRIMARY, spoofedStream, { 'content-length': '16' }),
      );
      assert.equal(spoofLenRes.status, 413);
      assert.equal((await spoofLenRes.json()).code, 'PAYLOAD_TOO_LARGE');
      assert.equal(spoofStreamCancelled, true);

      // 1e. Multi-byte UTF-8 body (JS string length < 2M chars, wire bytes > 2 MB) rejected 413
      // 'پ' is 2 bytes in UTF-8; '✓' is 3 bytes in UTF-8: 750,000 * 3 = 2,250,000 bytes > 2,097,152
      const utf8Chunk = new TextEncoder().encode('✓'.repeat(50_000)); // 150,000 bytes per chunk
      let utf8Pulled = 0;
      let utf8Cancelled = false;
      const utf8Stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          utf8Pulled++;
          if (utf8Pulled > 30) {
            controller.close();
            return;
          }
          controller.enqueue(utf8Chunk);
        },
        cancel() {
          utf8Cancelled = true;
        },
      });
      const utf8Res = await handler(makeStreamReq(KEY_A_PRIMARY, utf8Stream));
      assert.equal(utf8Res.status, 413);
      assert.equal((await utf8Res.json()).code, 'PAYLOAD_TOO_LARGE');
      assert.equal(utf8Cancelled, true);

      assert.equal(getRpcCallCount(), 0, 'No RPC calls may occur for rejected oversized requests');
    });

    // -------------------------------------------------------------------------
    // TEST 2: Strict payload validation (never convert malformed bodies into 200 heartbeats)
    // -------------------------------------------------------------------------
    await runTest('2. Strict payload validation rejects malformed JSON, empty bodies, invalid top-level shapes, and >100 events without false heartbeats', async () => {
      resetRpcCallCount();

      const hbBefore = pg.queryJson<{ last_heartbeat_at: string | null }>(`
        select jsonb_build_object('last_heartbeat_at', last_heartbeat_at)::text
        from public.branch_installations where id = '${INST_A_PRIMARY}';
      `);

      // Malformed / empty JSON -> 400 MALFORMED_JSON
      for (const raw of ['', '   ', '{invalid', '[{', 'undefined']) {
        const res = await handler(makePostReq(KEY_A_PRIMARY, raw));
        assert.equal(res.status, 400, `Expected 400 for malformed body ${JSON.stringify(raw)}`);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.code, 'MALFORMED_JSON');
      }

      // Valid JSON but invalid top-level structure -> 400 INVALID_PAYLOAD_STRUCTURE (NEVER 200 heartbeat!)
      const invalidStructures = [
        '{}',
        '{"foo":"bar"}',
        '{"events":null}',
        '{"events":"not-an-array"}',
        '{"events":{}}',
        '{"events":123}',
        '{"protocol_version":2}',
        'null',
        '123',
        '"hello"',
        'true',
        'false',
      ];
      for (const raw of invalidStructures) {
        const res = await handler(makePostReq(KEY_A_PRIMARY, raw));
        assert.equal(res.status, 400, `Expected 400 for invalid structure ${raw}, got ${res.status}`);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.code, 'INVALID_PAYLOAD_STRUCTURE');
      }

      // >100 events -> 400 BATCH_LIMIT_EXCEEDED
      const tooMany = Array.from({ length: 101 }, () => makeEvent());
      const tooManyRes = await handler(makePostReq(KEY_A_PRIMARY, JSON.stringify(tooMany)));
      assert.equal(tooManyRes.status, 400);
      assert.equal((await tooManyRes.json()).code, 'BATCH_LIMIT_EXCEEDED');

      assert.equal(getRpcCallCount(), 0, 'Malformed payloads must never reach DB RPC');

      const hbAfter = pg.queryJson<{ last_heartbeat_at: string | null }>(`
        select jsonb_build_object('last_heartbeat_at', last_heartbeat_at)::text
        from public.branch_installations where id = '${INST_A_PRIMARY}';
      `);
      assert.deepEqual(hbAfter, hbBefore, 'Malformed requests must not update last_heartbeat_at');

      // Direct SQL strict validation: NULL, non-array, non-object item, and >100 events rejected with 22023
      const sqlNull = callIngestSqlDirect(pg, INST_A_PRIMARY, 'NULL::jsonb');
      assert.equal(sqlNull.error?.code, '22023');
      const sqlObj = callIngestSqlDirect(pg, INST_A_PRIMARY, `'{}'::jsonb`);
      assert.equal(sqlObj.error?.code, '22023');
      const sqlNonObjElem = callIngestSqlDirect(pg, INST_A_PRIMARY, `'["bad"]'::jsonb`);
      assert.equal(sqlNonObjElem.error?.code, '22023');
      const sqlOver100 = callIngestSqlDirect(pg, INST_A_PRIMARY, `${sqlLiteral(JSON.stringify(tooMany))}::jsonb`);
      assert.equal(sqlOver100.error?.code, '22023');
    });

    // -------------------------------------------------------------------------
    // TEST 3: Safe database error handling (zero SQL / internal error leakage)
    // -------------------------------------------------------------------------
    await runTest('3. Database errors return safe structured codes and never leak raw SQL, schema, table, or constraint details', async () => {
      const sensitiveDbMsg =
        'ERROR: duplicate key value violates unique constraint "secret_internal_pkey" on relation "private.revoked_branch_api_keys" DETAIL: Key (api_key_hash)=(deadbeef) already exists.';

      const fakeInst: IngestInstallationRecord = {
        id: INST_A_PRIMARY,
        branch_id: BRANCH_A,
        installation_code: 'h5-alpha-1',
        status: 'active',
        sync_protocol_version: 1,
      };

      // 3a. Raw DB error during batch RPC -> 500 INGESTION_INTERNAL_ERROR, zero raw SQL text
      const failingBatchHandler = createBranchSyncIngestHandler({
        logger: silentLogger,
        createDbClient: () => ({
          async findInstallationByKeyHash() {
            return { data: fakeInst, error: null };
          },
          async rpc() {
            return { data: null, error: { code: '23505', message: sensitiveDbMsg } };
          },
        }),
      });
      const batchErrRes = await failingBatchHandler(
        makePostReq(KEY_A_PRIMARY, JSON.stringify([makeEvent()])),
      );
      assert.equal(batchErrRes.status, 500);
      const batchErrText = await batchErrRes.text();
      const batchErrJson = JSON.parse(batchErrText);
      assert.equal(batchErrJson.success, false);
      assert.equal(batchErrJson.code, 'INGESTION_INTERNAL_ERROR');
      assert.ok(!batchErrText.includes('secret_internal_pkey'));
      assert.ok(!batchErrText.includes('revoked_branch_api_keys'));
      assert.ok(!batchErrText.includes('deadbeef'));
      assert.ok(!batchErrText.includes('DETAIL:'));

      // 3b. Raw DB error during heartbeat RPC -> 500 HEARTBEAT_INTERNAL_ERROR, zero raw SQL text
      const hbErrRes = await failingBatchHandler(makePostReq(KEY_A_PRIMARY, '[]'));
      assert.equal(hbErrRes.status, 500);
      const hbErrText = await hbErrRes.text();
      const hbErrJson = JSON.parse(hbErrText);
      assert.equal(hbErrJson.success, false);
      assert.equal(hbErrJson.code, 'HEARTBEAT_INTERNAL_ERROR');
      assert.ok(!hbErrText.includes('secret_internal_pkey'));
      assert.ok(!hbErrText.includes('revoked_branch_api_keys'));

      // 3c. Raw DB error during auth lookup -> 500 AUTH_LOOKUP_FAILED, zero raw SQL text
      const failingAuthHandler = createBranchSyncIngestHandler({
        logger: silentLogger,
        createDbClient: () => ({
          async findInstallationByKeyHash() {
            return { data: null, error: { code: '08006', message: 'FATAL: password authentication failed for user "postgres" on host 10.0.0.5' } };
          },
          async rpc() {
            throw new Error('RPC must not be called');
          },
        }),
      });
      const authErrRes = await failingAuthHandler(makePostReq(KEY_A_PRIMARY, '[]'));
      assert.equal(authErrRes.status, 500);
      const authErrText = await authErrRes.text();
      assert.equal(JSON.parse(authErrText).code, 'AUTH_LOOKUP_FAILED');
      assert.ok(!authErrText.includes('10.0.0.5'));
      assert.ok(!authErrText.includes('postgres'));

      // 3d. Mapped SQLSTATE codes (40300, 40301, 40302, 40304, 42201, 22023) return safe static messages
      const sqlStateCases: Array<[string, number, string]> = [
        ['40300', 403, 'INSTALLATION_REVOKED'],
        ['40301', 403, 'INSTALLATION_SUSPENDED'],
        ['40302', 403, 'CROSS_BRANCH_ACCESS_REJECTED'],
        ['40304', 403, 'INSTALLATION_MISMATCH'],
        ['42201', 422, 'PROHIBITED_PII_OR_SECRET'],
        ['22023', 400, 'INVALID_INGESTION_PAYLOAD'],
      ];
      for (const [sqlState, expectedStatus, expectedCode] of sqlStateCases) {
        const mappedHandler = createBranchSyncIngestHandler({
          logger: silentLogger,
          createDbClient: () => ({
            async findInstallationByKeyHash() {
              return { data: fakeInst, error: null };
            },
            async rpc() {
              return {
                data: null,
                error: { code: sqlState, message: 'INTERNAL_MARKER_MUST_NOT_LEAK' },
              };
            },
          }),
        });
        const r = await mappedHandler(makePostReq(KEY_A_PRIMARY, JSON.stringify([makeEvent()])));
        assert.equal(r.status, expectedStatus, `SQLSTATE ${sqlState} must map to HTTP ${expectedStatus}`);
        const raw = await r.text();
        assert.equal(JSON.parse(raw).code, expectedCode);
        assert.ok(!raw.includes('INTERNAL_MARKER_MUST_NOT_LEAK'), `SQLSTATE ${sqlState} leaked raw SQL message`);
      }
    });

    // -------------------------------------------------------------------------
    // TEST 4: SQL-layer PII protection (direct RPC + table trigger + Edge Function actor/payload/metadata)
    // -------------------------------------------------------------------------
    await runTest('4. SQL-layer PII protection blocks top-level, nested, array, metadata, and actor PII atomically and enforces table trigger', async () => {
      const piiDirectCases: Array<{ label: string; event: Record<string, unknown> }> = [
        {
          label: 'payload.patient_name',
          event: makeEvent({ payload: { ticket_number: 'P1', patient_name: 'Ali Khan', department_id: DEPT_A } }),
        },
        {
          label: 'nested payload.details.applicant_name',
          event: makeEvent({
            payload: { ticket_number: 'P2', department_id: DEPT_A, details: { applicant_name: 'Sara' } },
          }),
        },
        {
          label: 'nested array payload.items[0].cnic',
          event: makeEvent({
            payload: { ticket_number: 'P3', department_id: DEPT_A, items: [{ cnic: '35202-1234567-1' }] },
          }),
        },
        {
          label: 'metadata.session_token',
          event: makeEvent({ metadata: { timezone: 'Asia/Karachi', session_token: 'tok_live_secret' } }),
        },
        {
          label: 'actor.email_address',
          event: makeEvent({ actor: { type: 'user', username: 'op1', email_address: 'op1@example.com' } }),
        },
        {
          label: 'payload.api_key',
          event: makeEvent({ payload: { ticket_number: 'P4', department_id: DEPT_A, api_key: 'inst_live_xxx' } }),
        },
      ];

      for (const tc of piiDirectCases) {
        // Mix 1 valid event + 1 PII event directly in SQL -> ENTIRE SQL batch must roll back with 42201
        const validEv = makeEvent();
        const res = callIngestSqlDirect(
          pg,
          INST_A_PRIMARY,
          `${sqlLiteral(JSON.stringify([validEv, tc.event]))}::jsonb`,
        );
        assert.equal(res.error?.code, '42201', `Direct SQL PII case '${tc.label}' must raise SQLSTATE 42201`);
        assert.ok(
          !res.error?.message.includes('Ali Khan') && !res.error?.message.includes('35202-1234567-1'),
          'SQL PII error must never echo PII values',
        );

        // Verify zero partial commit (neither validEv nor tc.event was inserted)
        const cnt = pg.queryJson<{ cnt: number }>(`
          select jsonb_build_object('cnt', count(*))::text
          from public.ingested_events
          where event_id in ('${validEv.event_id}'::uuid, '${tc.event.event_id}'::uuid);
        `);
        assert.equal(cnt.cnt, 0, `SQL PII violation '${tc.label}' must roll back entire direct batch`);
      }

      // Direct INSERT into public.ingested_events bypassing RPC is ALSO blocked by table trigger (42201)
      const directInsert = pg.queryJsonWithPgError(`
        begin;
        do $$
        begin
          insert into public.ingested_events (
            event_id, branch_id, installation_id, aggregate_type, aggregate_id,
            aggregate_sequence, event_type, occurred_at, actor, payload, metadata
          ) values (
            gen_random_uuid(), '${BRANCH_A}'::uuid, '${INST_A_PRIMARY}'::uuid,
            'ticket', gen_random_uuid(), 1, 'ticket.created', now(),
            '{"phone_number":"03001234567"}'::jsonb, '{"ticket_number":"X1"}'::jsonb, '{}'::jsonb
          );
        exception when others then
          raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
        end;
        $$;
        rollback;
      `);
      assert.equal(directInsert.error?.code, '42201', 'ingested_events table trigger must reject PII with 42201');

      // Edge Function actor PII single-event rejection -> HTTP 422
      const actorPiiEv = makeEvent({ actor: { type: 'user', email: 'secret@example.com' } });
      const edgePiiRes = await handler(makePostReq(KEY_A_PRIMARY, JSON.stringify([actorPiiEv])));
      assert.equal(edgePiiRes.status, 422);
      const edgePiiBody = await edgePiiRes.json();
      assert.equal(edgePiiBody.success, false);
      assert.equal(edgePiiBody.rejected_ids[0].code, 'PROHIBITED_PII_OR_SECRET');
      assert.ok(!JSON.stringify(edgePiiBody).includes('secret@example.com'));
    });

    // -------------------------------------------------------------------------
    // TEST 5: Installation identity verification (Edge Function + SQL)
    // -------------------------------------------------------------------------
    await runTest('5. Installation spoofing (same-branch sibling, cross-branch, malformed, top-level envelope, direct SQL) is rejected with 403 / 40304', async () => {
      resetRpcCallCount();

      // 5a. Same-branch sibling installation_id in mixed batch -> entire batch rejected 403, 0 events ingested
      const validEv = makeEvent({ installation_id: INST_A_PRIMARY });
      const siblingSpoof = makeEvent({ installation_id: INST_A_SIBLING });
      const resSibling = await handler(
        makePostReq(KEY_A_PRIMARY, JSON.stringify([validEv, siblingSpoof])),
      );
      assert.equal(resSibling.status, 403);
      assert.equal((await resSibling.json()).code, 'INSTALLATION_MISMATCH');

      // 5b. Cross-branch installation_id (even with matching branch_id) -> 403 INSTALLATION_MISMATCH
      const crossInstSpoof = makeEvent({ branch_id: BRANCH_A, installation_id: INST_B_PRIMARY });
      const resCrossInst = await handler(
        makePostReq(KEY_A_PRIMARY, JSON.stringify([crossInstSpoof])),
      );
      assert.equal(resCrossInst.status, 403);
      assert.equal((await resCrossInst.json()).code, 'INSTALLATION_MISMATCH');

      // 5c. Non-UUID / empty string / numeric installation_id -> 403 INSTALLATION_MISMATCH
      for (const badInst of ['', 'not-a-uuid', 12345, {}]) {
        const resBad = await handler(
          makePostReq(KEY_A_PRIMARY, JSON.stringify([makeEvent({ installation_id: badInst })])),
        );
        assert.equal(resBad.status, 403, `Bad installation_id ${JSON.stringify(badInst)} must return 403`);
        assert.equal((await resBad.json()).code, 'INSTALLATION_MISMATCH');
      }

      // 5d. Top-level envelope spoofing even on empty heartbeat { installation_id: sibling, events: [] }
      const envInstSpoof = await handler(
        makePostReq(KEY_A_PRIMARY, JSON.stringify({ installation_id: INST_A_SIBLING, events: [] })),
      );
      assert.equal(envInstSpoof.status, 403);
      assert.equal((await envInstSpoof.json()).code, 'INSTALLATION_MISMATCH');

      const envBranchSpoof = await handler(
        makePostReq(KEY_A_PRIMARY, JSON.stringify({ branch_id: BRANCH_B, events: [] })),
      );
      assert.equal(envBranchSpoof.status, 403);
      assert.equal((await envBranchSpoof.json()).code, 'CROSS_BRANCH_ACCESS_REJECTED');

      assert.equal(getRpcCallCount(), 0, 'Spoofed batches must be blocked before RPC');

      // 5e. Direct SQL installation_id spoofing -> SQLSTATE 40304 and zero rows persisted
      const sqlSpoofSibling = callIngestSqlDirect(
        pg,
        INST_A_PRIMARY,
        `${sqlLiteral(JSON.stringify([validEv, siblingSpoof]))}::jsonb`,
      );
      assert.equal(sqlSpoofSibling.error?.code, '40304');

      const sqlSpoofMalformed = callIngestSqlDirect(
        pg,
        INST_A_PRIMARY,
        `${sqlLiteral(JSON.stringify([makeEvent({ installation_id: 'invalid-uuid' })]))}::jsonb`,
      );
      assert.equal(sqlSpoofMalformed.error?.code, '40304');

      const persisted = pg.queryJson<{ cnt: number }>(`
        select jsonb_build_object('cnt', count(*))::text
        from public.ingested_events
        where event_id in ('${validEv.event_id}'::uuid, '${siblingSpoof.event_id}'::uuid);
      `);
      assert.equal(persisted.cnt, 0);
    });

    // -------------------------------------------------------------------------
    // TEST 6: Positive paths (legitimate heartbeats, valid batches, C-2 mixed, H-4, AAL1)
    // -------------------------------------------------------------------------
    await runTest('6. Legitimate heartbeats, valid batches (matching or omitted installation_id), C-2 poison-pill isolation, H-4 status checks, and AAL1 remain intact', async () => {
      // 6a. Legitimate heartbeats: bare [], { events: [] }, and matching envelope { branch_id, installation_id, events: [] }
      for (const hbPayload of [
        '[]',
        '{"events":[]}',
        JSON.stringify({ branch_id: BRANCH_A, installation_id: INST_A_PRIMARY, events: [] }),
      ]) {
        const res = await handler(makePostReq(KEY_A_PRIMARY, hbPayload));
        assert.equal(res.status, 200, `Valid heartbeat ${hbPayload} must return 200 (got ${res.status}: ${await res.clone().text()})`);
        const data = await res.json();
        assert.equal(data.success, true);
        assert.equal(data.accepted_count, 0);
        assert.equal(data.installation_id, INST_A_PRIMARY);
      }

      // Verify heartbeat updated last_heartbeat_at
      const hbRow = pg.queryJson<{ has_hb: boolean }>(`
        select jsonb_build_object('has_hb', last_heartbeat_at is not null)::text
        from public.branch_installations where id = '${INST_A_PRIMARY}';
      `);
      assert.equal(hbRow.has_hb, true);

      // 6b. Valid batch with matching installation_id + legacy omitted installation_id + null installation_id
      const evMatching = makeEvent({ installation_id: INST_A_PRIMARY });
      const evOmitted = makeEvent();
      delete evOmitted.installation_id;
      const evNullInst = makeEvent({ installation_id: null });

      const validRes = await handler(
        makePostReq(KEY_A_PRIMARY, JSON.stringify([evMatching, evOmitted, evNullInst])),
      );
      assert.equal(validRes.status, 200);
      const validData = await validRes.json();
      assert.equal(validData.success, true);
      assert.equal(validData.accepted_count, 3);
      assert.deepEqual(validData.accepted_ids, [evMatching.event_id, evOmitted.event_id, evNullInst.event_id]);

      // All 3 rows stamped with authoritative INST_A_PRIMARY
      const stamped = pg.queryJson<{ cnt: number; distinct_inst: number }>(`
        select jsonb_build_object(
          'cnt', count(*),
          'distinct_inst', count(distinct installation_id)
        )::text
        from public.ingested_events
        where event_id in (
          '${evMatching.event_id}'::uuid,
          '${evOmitted.event_id}'::uuid,
          '${evNullInst.event_id}'::uuid
        ) and installation_id = '${INST_A_PRIMARY}'::uuid;
      `);
      assert.equal(stamped.cnt, 3);
      assert.equal(stamped.distinct_inst, 1);

      // 6c. C-2 mixed batch: 1 valid event + 1 PII event -> HTTP 200, valid accepted, PII quarantined
      const goodMixed = makeEvent({ installation_id: INST_A_PRIMARY });
      const badMixed = makeEvent({
        installation_id: INST_A_PRIMARY,
        payload: { ticket_number: 'M1', department_id: DEPT_A, patient_phone: '03001112222' },
      });
      const mixedRes = await handler(
        makePostReq(KEY_A_PRIMARY, JSON.stringify({ events: [goodMixed, badMixed] })),
      );
      assert.equal(mixedRes.status, 200);
      const mixedData = await mixedRes.json();
      assert.equal(mixedData.accepted_count, 1);
      assert.equal(mixedData.rejected_count, 1);
      assert.deepEqual(mixedData.accepted_ids, [goodMixed.event_id]);
      assert.equal(mixedData.rejected_ids[0].code, 'PROHIBITED_PII_OR_SECRET');

      // 6d. H-4 suspended & revoked installations remain blocked (403)
      const suspRes = await handler(makePostReq(KEY_A_SUSPENDED, '[]'));
      assert.equal(suspRes.status, 403);
      assert.equal((await suspRes.json()).code, 'INSTALLATION_SUSPENDED');

      const revRes = await handler(makePostReq(KEY_A_REVOKED, '[]'));
      assert.equal(revRes.status, 403);
      assert.equal((await revRes.json()).code, 'INSTALLATION_REVOKED');

      // 6e. Password-only AAL1 authentication preserved
      const aalUid = '99990000-0000-4000-8000-000000000001';
      const aalCheck = pg.queryJson<{ aal1: boolean; missing_aal: boolean }>(`
        begin;
        insert into auth.users (id, email, email_confirmed_at) values ('${aalUid}', 'h5-aal@qms.local', now());
        select jsonb_build_object(
          'aal1', (
            select private.is_aal_sufficient()
            from (select set_config('request.jwt.claims', json_build_object('sub', '${aalUid}', 'role', 'authenticated', 'aal', 'aal1')::text, true)) s
          ),
          'missing_aal', (
            select private.is_aal_sufficient()
            from (select set_config('request.jwt.claims', json_build_object('sub', '${aalUid}', 'role', 'authenticated')::text, true)) s
          )
        )::text;
        rollback;
      `);
      assert.equal(aalCheck.aal1, true);
      assert.equal(aalCheck.missing_aal, false);
    });
  } finally {
    pg.stop();
  }

  console.log('\n=============================================================================');
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) {
    console.log(` ALL ${results.length} H-5 BRANCH INGESTION SECURITY TESTS PASSED!`);
  } else {
    console.error(` ${failed.length} of ${results.length} H-5 TESTS FAILED!`);
    process.exitCode = 1;
  }
  console.log('=============================================================================\n');
}

await main();
