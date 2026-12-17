/**
 * Cross-Repository Verification Suite: Wave 2.2 — Counter Heartbeat Normalization
 * & Department Reassignment State Preservation.
 *
 * Uses:
 *   1. QMS Universal's REAL `branchEventMapper.js` loaded from sibling repo.
 *   2. QMS Head Office Portal's REAL `branch-sync-ingest` Edge Function handler.
 *   3. An ephemeral local PostgreSQL 15+ instance in `os.tmpdir()` replaying the
 *      full Portal migration chain, verifying pre-fix defects, and applying
 *      `20261215000500_normalize_counter_status_and_preserve_dept_assign_state.sql`.
 *
 * Strictly local: ZERO remote Supabase calls, ZERO production SQL, ZERO deploys.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createBranchSyncIngestHandler,
  type IngestDbClient,
  type IngestInstallationRecord,
} from '../supabase/functions/branch-sync-ingest/handler.ts';

interface UniversalBranchEventMapper {
  mapOutboxToDomainEvent: (
    outboxRow: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => Record<string, unknown> | null;
}

const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(import.meta.dirname, '..');
const UNIVERSAL_REPO_ROOT = resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version');
const UNIVERSAL_MAPPER_PATH = join(UNIVERSAL_REPO_ROOT, 'backend', 'services', 'branchEventMapper.js');
assert.ok(
  existsSync(UNIVERSAL_MAPPER_PATH),
  `Universal branchEventMapper.js not found at ${UNIVERSAL_MAPPER_PATH}`,
);
const universalMapper = require(UNIVERSAL_MAPPER_PATH) as UniversalBranchEventMapper;

const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const WAVE22_MIGRATION = '20261215000500_normalize_counter_status_and_preserve_dept_assign_state.sql';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

const CANDIDATE_PG_BINS = [
  process.env.PG_BIN_DIR,
  'C:\\Program Files\\PostgreSQL\\15\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  join(UNIVERSAL_REPO_ROOT, 'installer', 'postgresql', 'pgsql', 'bin'),
  '/usr/lib/postgresql/15/bin',
  '/usr/lib/postgresql/16/bin',
].filter((dir): dir is string => Boolean(dir));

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
const DEPT_B = 'dddd2222-2222-4222-8222-222222222222';
const INST_A_PRIMARY = 'a0000001-0000-4000-8000-000000000001';
const INST_A_SIBLING = 'a0000002-0000-4000-8000-000000000002';
const INST_A_SUSPENDED = 'a0000003-0000-4000-8000-000000000003';
const INST_A_REVOKED = 'a0000004-0000-4000-8000-000000000004';

const KEY_A_PRIMARY = 'inst_live_w22_alpha_primary_0123456789abcdef0123456789abcdef';
const KEY_A_SUSPENDED = 'inst_live_w22_alpha_suspend_11112222333344445555666677778888';
const KEY_A_REVOKED = 'inst_live_w22_alpha_revoked_9999aaaabbbbccccddddeeeeffff0000';

const MAPPER_CTX = {
  branchId: BRANCH_A,
  installationId: INST_A_PRIMARY,
  timezone: 'Asia/Karachi',
};

interface CounterRow {
  counter_number: number;
  counter_name: string;
  department_id: string | null;
  operator_username: string | null;
  current_ticket_id: string | null;
  current_ticket_number: string | null;
  status: string;
  last_seen_at: string;
  aggregate_sequence: number;
}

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
      ('${INST_A_PRIMARY}', '${BRANCH_A}', 'w22-alpha-1', 'Alpha Server 1', 'active',
       '${KEY_A_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_A_PRIMARY)}'),
      ('${INST_A_SIBLING}', '${BRANCH_A}', 'w22-alpha-2', 'Alpha Server 2', 'active',
       'inst_live_sib022', '${sha256Hex('inst_live_w22_alpha_sibling_fedcba9876543210fedcba9876543210')}'),
      ('${INST_A_SUSPENDED}', '${BRANCH_A}', 'w22-alpha-susp', 'Alpha Suspended', 'suspended',
       '${KEY_A_SUSPENDED.slice(0, 16)}', '${sha256Hex(KEY_A_SUSPENDED)}'),
      ('${INST_A_REVOKED}', '${BRANCH_A}', 'w22-alpha-rev', 'Alpha Revoked', 'revoked',
       '${KEY_A_REVOKED.slice(0, 16)}', '${sha256Hex(KEY_A_REVOKED)}');
  `);
}

function createPgIngestClient(pg: EphemeralLocalPostgres): IngestDbClient {
  return {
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
      assert.equal(fn, 'ingest_branch_event_batch');
      const instId = String(args.p_installation_id);
      const eventsSql = args.p_events === null ? 'NULL::jsonb' : `${sqlLiteral(JSON.stringify(args.p_events))}::jsonb`;
      const clientIp = args.p_client_ip ? sqlLiteral(String(args.p_client_ip)) : 'NULL';
      const proto = args.p_protocol_version === undefined ? '1' : String(Number(args.p_protocol_version));

      return pg.queryJsonWithPgError<Record<string, unknown>>(`
        begin;
        set local role service_role;
        do $$
        declare
          v_res jsonb;
        begin
          v_res := public.ingest_branch_event_batch(
            ${sqlLiteral(instId)}::uuid,
            ${eventsSql},
            ${clientIp},
            ${proto}
          );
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
}

function callIngestSqlDirect(
  pg: EphemeralLocalPostgres,
  installationId: string,
  events: unknown[],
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
        ${sqlLiteral(JSON.stringify(events))}::jsonb,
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

function getCounterRow(pg: EphemeralLocalPostgres, counterId: string): CounterRow | null {
  return pg.queryJson<CounterRow | null>(`
    select coalesce((
      select row_to_json(t)::text
      from (
        select counter_number, counter_name, department_id, operator_username,
               current_ticket_id, current_ticket_number, status,
               to_char(last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as last_seen_at,
               aggregate_sequence::int as aggregate_sequence
        from public.branch_current_counters
        where branch_id = '${BRANCH_A}'::uuid and counter_id = '${counterId}'::uuid
      ) t
    ), 'null');
  `);
}

function makePostReq(key: string, body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-branch-key': key,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function makeDirectCounterEvent(
  counterId: string,
  eventType: string,
  seq: number,
  payload: Record<string, unknown>,
  occurredAt = '2026-12-15T12:00:00.000Z',
): Record<string, unknown> {
  return {
    event_id: randomUUID(),
    branch_id: BRANCH_A,
    installation_id: INST_A_PRIMARY,
    aggregate_type: 'counter',
    aggregate_id: counterId,
    aggregate_sequence: seq,
    event_type: eventType,
    schema_version: '1.0.0',
    occurred_at: occurredAt,
    actor: { type: 'user', username: 'op_legacy' },
    metadata: { timezone: 'Asia/Karachi' },
    payload,
  };
}

async function main() {
  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_w22_counter_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  console.log('\n=============================================================================');
  console.log(' WAVE 2.2 — CROSS-REPOSITORY COUNTER NORMALIZATION & STATE PRESERVATION');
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
      if (skipEnvSpecific.has(file) || file >= WAVE22_MIGRATION) continue;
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
    // TEST 0: Pre-fix baseline reproduces both Wave 2.2 defects
    // -------------------------------------------------------------------------
    await runTest('0. Pre-fix SQL baseline reproduces both Wave 2.2 defects (legacy heartbeat CHECK crash & department_assigned clobbering active counter state)', () => {
      const preCounter1 = randomUUID();
      // Defect 1 pre-fix: legacy heartbeat status 'active' violates branch_current_counters_status_check (23514)
      const preHb = makeDirectCounterEvent(preCounter1, 'counter.heartbeat', 1, {
        counter_id: preCounter1,
        counter_number: 1,
        counter_name: 'Counter 1',
        status: 'active',
      });
      const preHbRes = callIngestSqlDirect(pg, INST_A_PRIMARY, [preHb]);
      assert.equal(preHbRes.error?.code, '23514', 'Pre-fix SQL crashed with CHECK violation on legacy status "active"');

      // Defect 2 pre-fix: counter.department_assigned clobbered serving status & wiped current_ticket_id/number
      const preCounter2 = randomUUID();
      const preTicket = randomUUID();
      const preServing = makeDirectCounterEvent(preCounter2, 'counter.status_changed', 1, {
        counter_id: preCounter2,
        counter_number: 2,
        counter_name: 'Counter 2',
        department_id: DEPT_A,
        operator_username: 'op_ali',
        current_ticket_id: preTicket,
        current_ticket_number: 'A101',
        status: 'serving',
      });
      const preAssign = makeDirectCounterEvent(preCounter2, 'counter.department_assigned', 2, {
        counter_id: preCounter2,
        counter_number: 2,
        counter_name: 'Counter 2',
        previous_department_id: DEPT_A,
        new_department_id: DEPT_B,
        department_id: DEPT_B,
      });

      const preClobber = pg.queryJson<{ status: string; ticket_id: string | null; ticket_num: string | null }>(`
        begin;
        set local role service_role;
        do $$
        begin
          perform public.ingest_branch_event_batch(
            '${INST_A_PRIMARY}'::uuid,
            ${sqlLiteral(JSON.stringify([preServing, preAssign]))}::jsonb,
            '127.0.0.1',
            1
          );
        end;
        $$;
        select jsonb_build_object(
          'status', status,
          'ticket_id', current_ticket_id,
          'ticket_num', current_ticket_number
        )::text
        from public.branch_current_counters
        where branch_id = '${BRANCH_A}'::uuid and counter_id = '${preCounter2}'::uuid;
        rollback;
      `);
      assert.equal(preClobber.status, 'online', 'Pre-fix department_assigned overwrote serving -> online');
      assert.equal(preClobber.ticket_id, null, 'Pre-fix department_assigned wiped current_ticket_id');
      assert.equal(preClobber.ticket_num, null, 'Pre-fix department_assigned wiped current_ticket_number');
    });

    // -------------------------------------------------------------------------
    // Apply Wave 2.2 Migration
    // -------------------------------------------------------------------------
    pg.execFile(join(MIGRATIONS_DIR, WAVE22_MIGRATION));

    const pgIngestClient = createPgIngestClient(pg);
    const silentLogger = { error: () => {}, warn: () => {} };
    const handler = createBranchSyncIngestHandler({
      createDbClient: () => pgIngestClient,
      logger: silentLogger,
    });

    // -------------------------------------------------------------------------
    // TEST 1: Actual Universal mapper -> Portal Edge Function -> PostgreSQL
    //         for EVERY supported counter status on BOTH counter.heartbeat & counter.status_changed
    // -------------------------------------------------------------------------
    await runTest('1. Universal mapper -> Portal Edge Function -> PostgreSQL normalizes EVERY supported counter status consistently across counter.heartbeat and counter.status_changed', async () => {
      const statusMatrix: Array<{ raw: string; expected: string }> = [
        { raw: 'active', expected: 'online' },
        { raw: 'available', expected: 'online' },
        { raw: 'online', expected: 'online' },
        { raw: 'busy', expected: 'serving' },
        { raw: 'serving', expected: 'serving' },
        { raw: 'break', expected: 'paused' },
        { raw: 'paused', expected: 'paused' },
        { raw: 'disabled', expected: 'offline' },
        { raw: 'offline', expected: 'offline' },
        { raw: 'closed', expected: 'closed' },
      ];

      const counterHb = randomUUID();
      const counterSt = randomUUID();
      let seqHb = 1;
      let seqSt = 1;

      for (const { raw, expected } of statusMatrix) {
        const hbEv = universalMapper.mapOutboxToDomainEvent(
          {
            id: 1000 + seqHb,
            operation_id: randomUUID(),
            entity_type: 'counter_heartbeat',
            entity_id: counterHb,
            operation: 'HEARTBEAT',
            aggregate_sequence: seqHb,
            created_at: `2026-12-15T12:00:${String(seqHb).padStart(2, '0')}.000Z`,
            payload: {
              id: counterHb,
              counter_number: 1,
              name: 'Counter 1',
              department_id: DEPT_A,
              status: raw,
              heartbeat_at: `2026-12-15T12:00:${String(seqHb).padStart(2, '0')}.000Z`,
            },
          },
          MAPPER_CTX,
        )!;
        assert.equal(hbEv.event_type, 'counter.heartbeat');
        assert.equal((hbEv.payload as Record<string, unknown>).status, expected);

        const stEv = universalMapper.mapOutboxToDomainEvent(
          {
            id: 2000 + seqSt,
            operation_id: randomUUID(),
            entity_type: 'counters',
            entity_id: counterSt,
            operation: 'UPDATE',
            aggregate_sequence: seqSt,
            created_at: `2026-12-15T12:00:${String(seqSt).padStart(2, '0')}.000Z`,
            payload: {
              id: counterSt,
              counter_number: 2,
              name: 'Counter 2',
              department_id: DEPT_A,
              username: 'op_status_test',
              status: raw,
            },
          },
          MAPPER_CTX,
        )!;
        assert.equal(stEv.event_type, 'counter.status_changed');
        assert.equal((stEv.payload as Record<string, unknown>).status, expected);

        const res = await handler(makePostReq(KEY_A_PRIMARY, [hbEv, stEv]));
        assert.equal(res.status, 200, `Status '${raw}' must ingest cleanly`);
        const json = await res.json();
        assert.equal(json.accepted_count, 2);

        const rowHb = getCounterRow(pg, counterHb);
        const rowSt = getCounterRow(pg, counterSt);
        assert.equal(rowHb?.status, expected, `Heartbeat DB row for '${raw}' must be '${expected}'`);
        assert.equal(rowSt?.status, expected, `Status-changed DB row for '${raw}' must be '${expected}'`);

        seqHb++;
        seqSt++;
      }

      // Verify enabled=false & is_deleted=true map to offline, and active+current_ticket_id maps to serving
      const ticketId = randomUUID();
      const hbServing = universalMapper.mapOutboxToDomainEvent(
        {
          id: 3001,
          operation_id: randomUUID(),
          entity_type: 'counter_heartbeat',
          entity_id: counterHb,
          operation: 'HEARTBEAT',
          aggregate_sequence: seqHb++,
          created_at: '2026-12-15T12:05:00.000Z',
          payload: {
            id: counterHb,
            counter_number: 1,
            department_id: DEPT_A,
            status: 'active',
            current_ticket_id: ticketId,
            current_ticket_number: 'A555',
            heartbeat_at: '2026-12-15T12:05:00.000Z',
          },
        },
        MAPPER_CTX,
      )!;
      const stDisabledFlag = universalMapper.mapOutboxToDomainEvent(
        {
          id: 3002,
          operation_id: randomUUID(),
          entity_type: 'counters',
          entity_id: counterSt,
          operation: 'UPDATE',
          aggregate_sequence: seqSt++,
          created_at: '2026-12-15T12:05:00.000Z',
          payload: {
            id: counterSt,
            counter_number: 2,
            department_id: DEPT_A,
            status: 'active',
            enabled: false,
          },
        },
        MAPPER_CTX,
      )!;

      const flagRes = await handler(makePostReq(KEY_A_PRIMARY, [hbServing, stDisabledFlag]));
      assert.equal(flagRes.status, 200);
      assert.equal(getCounterRow(pg, counterHb)?.status, 'serving');
      assert.equal(getCounterRow(pg, counterHb)?.current_ticket_id, ticketId);
      assert.equal(getCounterRow(pg, counterSt)?.status, 'offline');
    });

    // -------------------------------------------------------------------------
    // TEST 2: Portal SQL safely normalizes raw legacy/un-normalized statuses sent
    //         directly by older connected installations (bypassing Universal mapper)
    // -------------------------------------------------------------------------
    await runTest('2. Portal SQL safely normalizes legacy & current counter statuses sent directly (active, available, busy, break, disabled, mixed case, unknown fallback)', async () => {
      const legacyCounter = randomUUID();
      const legacyTransitions: Array<{ raw: string | null; expected: string; ticketId?: string }> = [
        { raw: 'active', expected: 'online' },
        { raw: 'AVAILABLE', expected: 'online' },
        { raw: 'busy', expected: 'serving' },
        { raw: '  Break ', expected: 'paused' },
        { raw: 'DISABLED', expected: 'offline' },
        { raw: 'closed', expected: 'closed' },
        { raw: 'serving', expected: 'serving' },
        { raw: 'paused', expected: 'paused' },
        { raw: 'offline', expected: 'offline' },
        { raw: 'online', expected: 'online' },
        // Legacy 'active' with an active ticket promotes to 'serving'
        { raw: 'active', expected: 'serving', ticketId: randomUUID() },
        // Missing or unrecognized legacy status on UPDATE preserves existing status ('serving')
        { raw: 'unknown_future_state', expected: 'serving', ticketId: randomUUID() },
        { raw: null, expected: 'serving' },
      ];

      let seq = 1;
      for (const tc of legacyTransitions) {
        const payload: Record<string, unknown> = {
          counter_id: legacyCounter,
          counter_number: 9,
          counter_name: 'Legacy Counter 9',
          department_id: DEPT_A,
        };
        if (tc.raw !== null) payload.status = tc.raw;
        if (tc.ticketId) {
          payload.current_ticket_id = tc.ticketId;
          payload.current_ticket_number = `L${seq}`;
        }

        const ev = makeDirectCounterEvent(
          legacyCounter,
          seq % 2 === 1 ? 'counter.heartbeat' : 'counter.status_changed',
          seq,
          payload,
          `2026-12-15T12:10:${String(seq).padStart(2, '0')}.000Z`,
        );

        const res = await handler(makePostReq(KEY_A_PRIMARY, [ev]));
        assert.equal(res.status, 200, `Legacy status ${JSON.stringify(tc.raw)} must be accepted`);
        assert.equal((await res.json()).accepted_count, 1);
        const row = getCounterRow(pg, legacyCounter);
        assert.equal(
          row?.status,
          tc.expected,
          `Legacy status ${JSON.stringify(tc.raw)} must project as '${tc.expected}', got '${row?.status}'`,
        );
        seq++;
      }

      // Direct SQL helper verification
      const helperCheck = pg.queryJson<Record<string, string | null>>(`
        select jsonb_build_object(
          'active', private.normalize_counter_status('active'),
          'available', private.normalize_counter_status('available'),
          'busy', private.normalize_counter_status('busy'),
          'break', private.normalize_counter_status('break'),
          'disabled', private.normalize_counter_status('disabled'),
          'closed', private.normalize_counter_status('closed'),
          'unknown_null', private.normalize_counter_status('bogus', null),
          'unknown_default', private.normalize_counter_status('bogus', 'offline')
        )::text;
      `);
      assert.deepEqual(helperCheck, {
        active: 'online',
        available: 'online',
        busy: 'serving',
        break: 'paused',
        disabled: 'offline',
        closed: 'closed',
        unknown_null: null,
        unknown_default: 'offline',
      });
    });

    // -------------------------------------------------------------------------
    // TEST 3: counter.department_assigned updates department WITHOUT overwriting
    //         status, operator, current_ticket_id, current_ticket_number, or unrelated fields
    // -------------------------------------------------------------------------
    await runTest('3. counter.department_assigned updates department_id while preserving active status, operator, current_ticket_id, current_ticket_number, name/number, and last_seen_at', async () => {
      const counterId = randomUUID();
      const activeTicketId = randomUUID();
      const lastSeenBefore = '2026-12-15T13:00:00.000Z';

      // Step 3a: Establish rich active serving state via real Universal mapper
      const servingEv = universalMapper.mapOutboxToDomainEvent(
        {
          id: 4001,
          operation_id: randomUUID(),
          entity_type: 'counters',
          entity_id: counterId,
          operation: 'UPDATE',
          aggregate_sequence: 5,
          created_at: lastSeenBefore,
          payload: {
            id: counterId,
            counter_number: 4,
            name: 'Express Counter 4',
            department_id: DEPT_A,
            username: 'op_sara',
            current_ticket_id: activeTicketId,
            current_ticket_number: 'E105',
            status: 'busy',
          },
        },
        MAPPER_CTX,
      )!;

      const res1 = await handler(makePostReq(KEY_A_PRIMARY, [servingEv]));
      assert.equal(res1.status, 200);
      const before = getCounterRow(pg, counterId)!;
      assert.equal(before.department_id, DEPT_A);
      assert.equal(before.status, 'serving');
      assert.equal(before.operator_username, 'op_sara');
      assert.equal(before.current_ticket_id, activeTicketId);
      assert.equal(before.current_ticket_number, 'E105');
      assert.equal(before.counter_number, 4);
      assert.equal(before.counter_name, 'Express Counter 4');
      assert.equal(before.last_seen_at, lastSeenBefore);

      // Step 3b: Reassign department via real Universal mapper (seq=6)
      const assignEv = universalMapper.mapOutboxToDomainEvent(
        {
          id: 4002,
          operation_id: randomUUID(),
          entity_type: 'counters',
          entity_id: counterId,
          operation: 'ASSIGN_DEPARTMENT',
          aggregate_sequence: 6,
          created_at: '2026-12-15T13:05:00.000Z',
          payload: {
            id: counterId,
            counter_number: 4,
            name: 'Express Counter 4',
            previous_department_id: DEPT_A,
            new_department_id: DEPT_B,
          },
        },
        MAPPER_CTX,
      )!;
      assert.equal(assignEv.event_type, 'counter.department_assigned');

      const res2 = await handler(makePostReq(KEY_A_PRIMARY, [assignEv]));
      assert.equal(res2.status, 200);

      const after = getCounterRow(pg, counterId)!;
      assert.equal(after.department_id, DEPT_B, 'Department MUST update to DEPT_B');
      assert.equal(after.aggregate_sequence, 6, 'aggregate_sequence MUST advance');
      assert.equal(after.status, 'serving', 'Active serving status MUST be preserved');
      assert.equal(after.operator_username, 'op_sara', 'Operator username MUST be preserved');
      assert.equal(after.current_ticket_id, activeTicketId, 'current_ticket_id MUST be preserved');
      assert.equal(after.current_ticket_number, 'E105', 'current_ticket_number MUST be preserved');
      assert.equal(after.counter_number, 4, 'counter_number MUST be preserved');
      assert.equal(after.counter_name, 'Express Counter 4', 'counter_name MUST be preserved');
      assert.equal(after.last_seen_at, lastSeenBefore, 'last_seen_at MUST be preserved');

      // Step 3c: Minimal department reassignment omitting counter_number & counter_name (seq=7)
      // Must NOT clobber counter_number=4 / counter_name='Express Counter 4' with 0 / 'Counter 0'
      const minimalAssign = universalMapper.mapOutboxToDomainEvent(
        {
          id: 4003,
          operation_id: randomUUID(),
          entity_type: 'counters',
          entity_id: counterId,
          operation: 'ASSIGN_DEPARTMENT',
          aggregate_sequence: 7,
          created_at: '2026-12-15T13:06:00.000Z',
          payload: {
            id: counterId,
            previous_department_id: DEPT_B,
            new_department_id: DEPT_A,
          },
        },
        MAPPER_CTX,
      )!;
      const res3 = await handler(makePostReq(KEY_A_PRIMARY, [minimalAssign]));
      assert.equal(res3.status, 200);

      const afterMinimal = getCounterRow(pg, counterId)!;
      assert.equal(afterMinimal.department_id, DEPT_A);
      assert.equal(afterMinimal.counter_number, 4, 'Minimal reassign must NOT overwrite counter_number with 0');
      assert.equal(afterMinimal.counter_name, 'Express Counter 4', 'Minimal reassign must NOT overwrite counter_name with Counter 0');
      assert.equal(afterMinimal.status, 'serving');
      assert.equal(afterMinimal.operator_username, 'op_sara');
      assert.equal(afterMinimal.current_ticket_id, activeTicketId);
      assert.equal(afterMinimal.current_ticket_number, 'E105');

      // Step 3d: Verify paused, offline, and closed states are ALSO preserved across department reassignment
      for (const preserveStatus of ['paused', 'offline', 'closed'] as const) {
        const cid = randomUUID();
        const initEv = makeDirectCounterEvent(cid, 'counter.status_changed', 1, {
          counter_id: cid,
          counter_number: 7,
          counter_name: `Counter ${preserveStatus}`,
          department_id: DEPT_A,
          operator_username: `op_${preserveStatus}`,
          status: preserveStatus,
        });
        const reassignEv = makeDirectCounterEvent(cid, 'counter.department_assigned', 2, {
          counter_id: cid,
          previous_department_id: DEPT_A,
          new_department_id: DEPT_B,
        });
        const r = await handler(makePostReq(KEY_A_PRIMARY, [initEv, reassignEv]));
        assert.equal(r.status, 200);
        const row = getCounterRow(pg, cid)!;
        assert.equal(row.department_id, DEPT_B);
        assert.equal(row.status, preserveStatus, `Status '${preserveStatus}' must be preserved across department_assigned`);
        assert.equal(row.operator_username, `op_${preserveStatus}`);
      }

      // Step 3e: Out-of-order first-ever counter.department_assigned creates safe 'offline' row (not false 'online')
      const brandNewCounter = randomUUID();
      const firstAssign = universalMapper.mapOutboxToDomainEvent(
        {
          id: 4010,
          operation_id: randomUUID(),
          entity_type: 'counters',
          entity_id: brandNewCounter,
          operation: 'ASSIGN_DEPARTMENT',
          aggregate_sequence: 3,
          created_at: '2026-12-15T13:10:00.000Z',
          payload: {
            id: brandNewCounter,
            counter_number: 8,
            name: 'Counter 8',
            new_department_id: DEPT_B,
          },
        },
        MAPPER_CTX,
      )!;
      const rNew = await handler(makePostReq(KEY_A_PRIMARY, [firstAssign]));
      assert.equal(rNew.status, 200);
      const newRow = getCounterRow(pg, brandNewCounter)!;
      assert.equal(newRow.department_id, DEPT_B);
      assert.equal(newRow.status, 'offline', 'Unseen counter created by department_assigned must default to offline');
      assert.equal(newRow.counter_number, 8);

      // Step 3f: Stale lower-sequence counter.department_assigned is ignored (C-4 monotonic sequence guard)
      const staleAssign = makeDirectCounterEvent(counterId, 'counter.department_assigned', 4, {
        counter_id: counterId,
        previous_department_id: DEPT_A,
        new_department_id: DEPT_B,
      });
      const rStale = await handler(makePostReq(KEY_A_PRIMARY, [staleAssign]));
      assert.equal(rStale.status, 200);
      assert.equal(getCounterRow(pg, counterId)?.department_id, DEPT_A, 'Stale sequence department_assigned must not overwrite newer state');
      assert.equal(getCounterRow(pg, counterId)?.aggregate_sequence, 7);
    });

    // -------------------------------------------------------------------------
    // TEST 4: Preservation of C-1, C-2, C-4, H-4, H-5, Wave 2.1 PII/redaction, and AAL1
    // -------------------------------------------------------------------------
    await runTest('4. C-1, C-2, C-4 v2 stale conflict, H-4, H-5, Wave 2.1 47-key PII + pre-persistence feedback redaction, and password-only AAL1 remain intact', async () => {
      // Wave 2.1: 47-key PII rejection + pre-persistence feedback redaction in mixed C-2 batch
      const validFb = {
        event_id: randomUUID(),
        branch_id: BRANCH_A,
        installation_id: INST_A_PRIMARY,
        aggregate_type: 'feedback',
        aggregate_id: randomUUID(),
        aggregate_sequence: 1,
        event_type: 'feedback.submitted',
        schema_version: '1.0.0',
        occurred_at: '2026-12-15T14:00:00.000Z',
        actor: { role: 'citizen_kiosk' },
        metadata: { timezone: 'Asia/Karachi' },
        payload: {
          feedback_id: randomUUID(),
          rating: 5,
          comments: 'Great! CNIC 35202-1234567-1 key inst_live_0123456789abcdef',
          channel: 'dispenser_kiosk',
          idempotency_key: randomUUID(),
        },
      };
      const badSecretEv = makeDirectCounterEvent(randomUUID(), 'counter.heartbeat', 1, {
        counter_number: 1,
        status: 'active',
        client_secret: 'must_quarantine',
      });

      const mixedRes = await handler(makePostReq(KEY_A_PRIMARY, [validFb, badSecretEv]));
      assert.equal(mixedRes.status, 200);
      const mixedBody = await mixedRes.json();
      assert.equal(mixedBody.accepted_count, 1);
      assert.equal(mixedBody.rejected_count, 1);
      assert.equal(mixedBody.rejected_ids[0].code, 'PROHIBITED_PII_OR_SECRET');

      const fbStored = pg.queryJson<{ c: string }>(`
        select jsonb_build_object('c', payload ->> 'comments')::text
        from public.ingested_events where event_id = '${validFb.event_id}'::uuid;
      `);
      assert.ok(!fbStored.c.includes('35202-1234567-1'));
      assert.ok(!fbStored.c.includes('inst_live_0123456789abcdef'));

      // C-1 cross-branch rejection -> 403
      const crossBranch = makeDirectCounterEvent(randomUUID(), 'counter.heartbeat', 1, { status: 'active' });
      crossBranch.branch_id = BRANCH_B;
      assert.equal((await handler(makePostReq(KEY_A_PRIMARY, [crossBranch]))).status, 403);

      // H-5 installation spoofing -> 403
      const instSpoof = makeDirectCounterEvent(randomUUID(), 'counter.heartbeat', 1, { status: 'active' });
      instSpoof.installation_id = INST_A_SIBLING;
      assert.equal((await handler(makePostReq(KEY_A_PRIMARY, [instSpoof]))).status, 403);

      // H-4 suspended & revoked -> 403
      assert.equal((await handler(makePostReq(KEY_A_SUSPENDED, []))).status, 403);
      assert.equal((await handler(makePostReq(KEY_A_REVOKED, []))).status, 403);

      // C-4 protocol v2 stale sequence rejection -> 409
      const c4Counter = randomUUID();
      const v2First = makeDirectCounterEvent(c4Counter, 'counter.heartbeat', 10, { counter_number: 5, status: 'active' });
      const v2FirstRes = await handler(
        makePostReq(KEY_A_PRIMARY, [v2First], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(v2FirstRes.status, 200);
      const v2Stale = makeDirectCounterEvent(c4Counter, 'counter.heartbeat', 9, { counter_number: 5, status: 'busy' });
      const v2StaleRes = await handler(
        makePostReq(KEY_A_PRIMARY, [v2Stale], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(v2StaleRes.status, 409);

      // Password-only AAL1 preserved
      const aalUid = '99990000-0000-4000-8000-000000000022';
      const aalCheck = pg.queryJson<{ aal1: boolean; missing_aal: boolean }>(`
        begin;
        insert into auth.users (id, email, email_confirmed_at) values ('${aalUid}', 'w22-aal@qms.local', now());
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
    console.log(` ALL ${results.length} WAVE 2.2 CROSS-REPO COUNTER TESTS PASSED!`);
  } else {
    console.error(` ${failed.length} of ${results.length} WAVE 2.2 TESTS FAILED!`);
    process.exitCode = 1;
  }
  console.log('=============================================================================\n');
}

await main();
