/**
 * Local PostgreSQL verification suite for Finding C-4:
 * Ticket Event Sequencing and Lost Projections in public.ingest_branch_event_batch()
 *
 * Spins up an ephemeral local PostgreSQL 15 instance in os.tmpdir() on a random
 * loopback port, applies the repository's real SQL migrations through
 * `20261214000200_fix_ticket_event_sequencing_and_projections.sql`, and verifies:
 *
 *  1. Called -> Held -> Resumed (both `ticket.resumed` and `ticket.updated` waiting)
 *  2. Served -> Transferred -> Recalled in destination department
 *  3. Multiple rapid transitions within the same second
 *  4. Concurrent transactions / interleaved out-of-order arrivals for same aggregate
 *  5. Clock moving backwards (occurred_at jumping backwards while aggregate_sequence advances)
 *  6. Non-created event arriving before its projection exists (safe UPSERT + late ticket.created metadata healing)
 *  7. Duplicate and out-of-order event replay (deduplication, daily summary non-double-counting, no regression)
 *  8. Restart & recovery without losing transitions + `ticket.updated` status normalization + branch isolation (C-1)
 *
 * Strictly local: ZERO remote Supabase calls, ZERO production SQL, ZERO writes
 * to existing PostgreSQL instances.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];
const REPO_ROOT = resolve(import.meta.dirname, '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');

const CANDIDATE_PG_BINS = [
  process.env.PG_BIN_DIR,
  'C:\\Program Files\\PostgreSQL\\15\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version', 'installer', 'postgresql', 'pgsql', 'bin'),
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

  constructor(binDir: string, dataDir: string, port: number) {
    this.binDir = binDir;
    this.dataDir = dataDir;
    this.logFile = join(dataDir, 'postgres.log');
    this.port = port;
  }

  private bin(name: string): string {
    return join(this.binDir, process.platform === 'win32' ? `${name}.exe` : name);
  }

  private static readonly EXEC_TIMEOUT_MS = 30_000;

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
}

interface IngestResult {
  success: boolean;
  installation_id: string;
  branch_id: string;
  accepted_count: number;
  duplicate_count: number;
  accepted_ids: string[];
  server_time: string;
}

interface ProjectedTicket {
  branch_id: string;
  ticket_id: string;
  ticket_number: string;
  department_id: string;
  counter_id: string | null;
  status: string;
  priority: string;
  call_count: number;
  issued_at: string;
  called_at: string | null;
  served_at: string | null;
  completed_at: string | null;
  aggregate_sequence: number;
  qr_token_hash: string | null;
}

const BRANCH_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_B = '22222222-2222-4222-8222-222222222222';
const INST_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const INST_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const DEPT_A1 = 'd1111111-1111-4111-8111-111111111111';
const DEPT_A2 = 'd2222222-2222-4222-8222-222222222222';
const COUNTER_A1 = 'c1111111-1111-4111-8111-111111111111';
const COUNTER_A2 = 'c2222222-2222-4222-8222-222222222222';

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
  `);
}

function seedBranchesAndInstallations(pg: EphemeralLocalPostgres) {
  const hashA = createHash('sha256').update('branch-a-secret-key-for-c4-testing').digest('hex');
  const hashB = createHash('sha256').update('branch-b-secret-key-for-c4-testing').digest('hex');

  pg.execSql(`
    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_A}', 'BR_A', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_B}', 'BR_B', 'Branch Beta', 'active', 'Asia/Karachi');

    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash
    ) values
      ('${INST_A}', '${BRANCH_A}', 'alpha-main', 'Alpha Main', 'active', 'qms_alpha', '${hashA}'),
      ('${INST_B}', '${BRANCH_B}', 'beta-main', 'Beta Main', 'active', 'qms_beta1', '${hashB}');
  `);
}

function ingestBatch(
  pg: EphemeralLocalPostgres,
  installationId: string,
  events: Record<string, unknown>[],
): IngestResult {
  const escaped = JSON.stringify(events).replace(/'/g, "''");
  return pg.queryJson<IngestResult>(`
    begin;
    set local role service_role;
    select public.ingest_branch_event_batch(
      '${installationId}'::uuid,
      '${escaped}'::jsonb,
      '127.0.0.1'
    )::text;
    commit;
  `);
}

function getProjectedTicket(
  pg: EphemeralLocalPostgres,
  branchId: string,
  ticketId: string,
): ProjectedTicket | null {
  return pg.queryJson<ProjectedTicket | null>(`
    select coalesce((
      select row_to_json(t)::text
      from (
        select branch_id, ticket_id, ticket_number, department_id, counter_id,
               status, priority, call_count, issued_at, called_at, served_at,
               completed_at, aggregate_sequence, trim(qr_token_hash) as qr_token_hash
        from public.branch_current_tickets
        where branch_id = '${branchId}'::uuid and ticket_id = '${ticketId}'::uuid
      ) t
    ), 'null');
  `);
}

function makeEvent(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    event_id: randomUUID(),
    branch_id: BRANCH_A,
    installation_id: INST_A,
    aggregate_type: 'ticket',
    schema_version: '1.0.0',
    occurred_at: '2026-12-14T10:00:00.000Z',
    actor: { type: 'user', username: 'operator1' },
    metadata: { timezone: 'Asia/Karachi' },
    ...overrides,
  };
}

async function main() {
  console.log('\n======================================================================');
  console.log(' HEAD OFFICE PORTAL — C-4 TICKET SEQUENCING & PROJECTIONS PG SUITE');
  console.log('======================================================================\n');

  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms-portal-c4-pg-'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  try {
    pg.start();
    bootstrapSupabaseShims(pg);

    // Apply all real migrations in filename order up to pre-C-4 first
    const migrationFiles = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const c4Migration = '20261214000200_fix_ticket_event_sequencing_and_projections.sql';
    const skipEnvSpecific = new Set([
      c4Migration,
      '20261209000100_temp_super_admin_72h_mfa_exception.sql',
    ]);
    const preC4Migrations = migrationFiles.filter(
      (f) => f < c4Migration && !skipEnvSpecific.has(f),
    );

    for (const file of preC4Migrations) {
      if (file === '20261121000100_phase04_live_monitoring_and_realtime.sql') {
        pg.execSql(`
          insert into public.branches (id, code, name, status, timezone)
          values ('4a917d54-a1f8-49b9-b770-afc0bf8736b0', 'LHR_SEED', 'Bootstrap Seed Branch', 'active', 'Asia/Karachi')
          on conflict (id) do nothing;
        `);
      }
      pg.execFile(join(MIGRATIONS_DIR, file));
    }

    seedBranchesAndInstallations(pg);

    // 0. Reproduce pre-fix C-4 defects (silent loss on missing projection & ticket.updated)
    await runTest('0. Pre-fix baseline reproduces silent loss of orphan non-created event and ticket.updated', () => {
      const preOrphan = randomUUID();
      ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: preOrphan,
          aggregate_sequence: 2,
          event_type: 'ticket.called',
          payload: { ticket_id: preOrphan, ticket_number: 'PRE1', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 },
        }),
      ]);
      assert.equal(getProjectedTicket(pg, BRANCH_A, preOrphan), null, 'Pre-fix silently dropped non-created event when projection absent');

      const preUpd = randomUUID();
      ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: preUpd,
          aggregate_sequence: 1,
          event_type: 'ticket.created',
          payload: { ticket_id: preUpd, ticket_number: 'PRE2', department_id: DEPT_A1 },
        }),
        makeEvent({
          aggregate_id: preUpd,
          aggregate_sequence: 2,
          event_type: 'ticket.held',
          payload: { ticket_id: preUpd, ticket_number: 'PRE2', department_id: DEPT_A1 },
        }),
        makeEvent({
          aggregate_id: preUpd,
          aggregate_sequence: 3,
          event_type: 'ticket.updated',
          payload: { ticket_id: preUpd, ticket_number: 'PRE2', department_id: DEPT_A1, status: 'waiting' },
        }),
      ]);
      assert.equal(getProjectedTicket(pg, BRANCH_A, preUpd)?.status, 'held', 'Pre-fix silently ignored ticket.updated');
    });

    // Apply C-4 fix migration
    pg.execFile(join(MIGRATIONS_DIR, c4Migration));

    // ----------------------------------------------------------------------
    // TEST 1: Called -> Held -> Resumed (both ticket.resumed & ticket.updated)
    // ----------------------------------------------------------------------
    await runTest('1. Called -> Held -> Resumed updates cloud projection accurately (ticket.resumed and ticket.updated)', () => {
      const t1 = randomUUID();
      const res1 = ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: t1,
          aggregate_sequence: 1,
          event_type: 'ticket.created',
          occurred_at: '2026-12-14T10:00:00.000Z',
          payload: { ticket_id: t1, ticket_number: 'A101', department_id: DEPT_A1, priority: 'normal' },
        }),
        makeEvent({
          aggregate_id: t1,
          aggregate_sequence: 2,
          event_type: 'ticket.called',
          occurred_at: '2026-12-14T10:01:00.000Z',
          payload: { ticket_id: t1, ticket_number: 'A101', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 },
        }),
        makeEvent({
          aggregate_id: t1,
          aggregate_sequence: 3,
          event_type: 'ticket.held',
          occurred_at: '2026-12-14T10:02:00.000Z',
          payload: { ticket_id: t1, ticket_number: 'A101', department_id: DEPT_A1, call_count: 1 },
        }),
        makeEvent({
          aggregate_id: t1,
          aggregate_sequence: 4,
          event_type: 'ticket.resumed',
          occurred_at: '2026-12-14T10:03:00.000Z',
          payload: { ticket_id: t1, ticket_number: 'A101', department_id: DEPT_A1, call_count: 1 },
        }),
      ]);
      assert.equal(res1.accepted_count, 4);

      const proj1 = getProjectedTicket(pg, BRANCH_A, t1);
      assert.ok(proj1);
      assert.equal(proj1.status, 'waiting');
      assert.equal(proj1.counter_id, null);
      assert.equal(proj1.aggregate_sequence, 4);

      // Also verify Called -> Held (via ticket.updated status='hold') -> Resumed (via ticket.updated status='waiting')
      const t2 = randomUUID();
      ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: t2,
          aggregate_sequence: 1,
          event_type: 'ticket.created',
          payload: { ticket_id: t2, ticket_number: 'A102', department_id: DEPT_A1, priority: 'normal' },
        }),
        makeEvent({
          aggregate_id: t2,
          aggregate_sequence: 2,
          event_type: 'ticket.called',
          payload: { ticket_id: t2, ticket_number: 'A102', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 },
        }),
        makeEvent({
          aggregate_id: t2,
          aggregate_sequence: 3,
          event_type: 'ticket.updated',
          payload: { ticket_id: t2, ticket_number: 'A102', department_id: DEPT_A1, status: 'hold', call_count: 1 },
        }),
      ]);
      assert.equal(getProjectedTicket(pg, BRANCH_A, t2)?.status, 'held');
      assert.equal(getProjectedTicket(pg, BRANCH_A, t2)?.counter_id, null);

      ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: t2,
          aggregate_sequence: 4,
          event_type: 'ticket.updated',
          payload: { ticket_id: t2, ticket_number: 'A102', department_id: DEPT_A1, status: 'waiting', priority: 'priority', call_count: 1 },
        }),
      ]);
      const proj2 = getProjectedTicket(pg, BRANCH_A, t2);
      assert.ok(proj2);
      assert.equal(proj2.status, 'waiting');
      assert.equal(proj2.priority, 'priority');
      assert.equal(proj2.counter_id, null);
      assert.equal(proj2.aggregate_sequence, 4);
    });

    // ----------------------------------------------------------------------
    // TEST 2: Served -> Transferred -> Recalled in destination department
    // ----------------------------------------------------------------------
    await runTest('2. Served -> Transferred -> Recalled in destination department preserves destination dept & counter', () => {
      const t = randomUUID();
      ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: t,
          aggregate_sequence: 1,
          event_type: 'ticket.created',
          payload: { ticket_id: t, ticket_number: 'B201', department_id: DEPT_A1, priority: 'normal' },
        }),
        makeEvent({
          aggregate_id: t,
          aggregate_sequence: 2,
          event_type: 'ticket.called',
          payload: { ticket_id: t, ticket_number: 'B201', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 },
        }),
        makeEvent({
          aggregate_id: t,
          aggregate_sequence: 3,
          event_type: 'ticket.serving',
          payload: { ticket_id: t, ticket_number: 'B201', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 },
        }),
        makeEvent({
          aggregate_id: t,
          aggregate_sequence: 4,
          event_type: 'ticket.transferred',
          payload: {
            ticket_id: t,
            ticket_number: 'B201',
            from_department_id: DEPT_A1,
            to_department_id: DEPT_A2,
            department_id: DEPT_A2,
            call_count: 1,
          },
        }),
        makeEvent({
          aggregate_id: t,
          aggregate_sequence: 5,
          event_type: 'ticket.recalled',
          payload: {
            ticket_id: t,
            ticket_number: 'B201',
            department_id: DEPT_A2,
            counter_id: COUNTER_A2,
            call_count: 2,
          },
        }),
      ]);

      const proj = getProjectedTicket(pg, BRANCH_A, t);
      assert.ok(proj);
      assert.equal(proj.status, 'called');
      assert.equal(proj.department_id, DEPT_A2);
      assert.equal(proj.counter_id, COUNTER_A2);
      assert.equal(proj.call_count, 2);
      assert.equal(proj.aggregate_sequence, 5);
    });

    // ----------------------------------------------------------------------
    // TEST 3: Multiple rapid transitions within the same second
    // ----------------------------------------------------------------------
    await runTest('3. Multiple rapid transitions within the exact same timestamp advance cleanly', () => {
      const t = randomUUID();
      const sameTs = '2026-12-14T11:22:33.000Z';
      ingestBatch(pg, INST_A, [
        makeEvent({ aggregate_id: t, aggregate_sequence: 1, event_type: 'ticket.created', occurred_at: sameTs, payload: { ticket_id: t, ticket_number: 'R301', department_id: DEPT_A1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 2, event_type: 'ticket.called', occurred_at: sameTs, payload: { ticket_id: t, ticket_number: 'R301', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 3, event_type: 'ticket.held', occurred_at: sameTs, payload: { ticket_id: t, ticket_number: 'R301', department_id: DEPT_A1, call_count: 1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 4, event_type: 'ticket.resumed', occurred_at: sameTs, payload: { ticket_id: t, ticket_number: 'R301', department_id: DEPT_A1, call_count: 1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 5, event_type: 'ticket.recalled', occurred_at: sameTs, payload: { ticket_id: t, ticket_number: 'R301', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 2 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 6, event_type: 'ticket.serving', occurred_at: sameTs, payload: { ticket_id: t, ticket_number: 'R301', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 2 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 7, event_type: 'ticket.completed', occurred_at: sameTs, payload: { ticket_id: t, ticket_number: 'R301', department_id: DEPT_A1, counter_id: COUNTER_A1, wait_duration_seconds: 12, service_duration_seconds: 45 } }),
      ]);

      const proj = getProjectedTicket(pg, BRANCH_A, t);
      assert.ok(proj);
      assert.equal(proj.status, 'completed');
      assert.equal(proj.aggregate_sequence, 7);
    });

    // ----------------------------------------------------------------------
    // TEST 4: Concurrent / interleaved batches modifying the same aggregate
    // ----------------------------------------------------------------------
    await runTest('4. Interleaved concurrent batches for the same ticket converge to highest committed sequence', () => {
      const t = randomUUID();
      // Batch 1 delivers seq 1 and seq 3 (simulating concurrent commit/network reorder)
      ingestBatch(pg, INST_A, [
        makeEvent({ aggregate_id: t, aggregate_sequence: 1, event_type: 'ticket.created', payload: { ticket_id: t, ticket_number: 'C401', department_id: DEPT_A1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 3, event_type: 'ticket.held', payload: { ticket_id: t, ticket_number: 'C401', department_id: DEPT_A1, call_count: 1 } }),
      ]);
      // Batch 2 arrives with seq 2 (late) and seq 4 (newer)
      ingestBatch(pg, INST_A, [
        makeEvent({ aggregate_id: t, aggregate_sequence: 2, event_type: 'ticket.called', payload: { ticket_id: t, ticket_number: 'C401', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 4, event_type: 'ticket.resumed', payload: { ticket_id: t, ticket_number: 'C401', department_id: DEPT_A1, call_count: 1 } }),
      ]);

      const proj = getProjectedTicket(pg, BRANCH_A, t);
      assert.ok(proj);
      assert.equal(proj.status, 'waiting');
      assert.equal(proj.counter_id, null);
      assert.equal(proj.aggregate_sequence, 4);
    });

    // ----------------------------------------------------------------------
    // TEST 5: Clock moving backwards
    // ----------------------------------------------------------------------
    await runTest('5. Clock moving backwards still advances projection strictly by aggregate_sequence', () => {
      const t = randomUUID();
      ingestBatch(pg, INST_A, [
        makeEvent({ aggregate_id: t, aggregate_sequence: 1, event_type: 'ticket.created', occurred_at: '2026-12-14T18:00:00.000Z', payload: { ticket_id: t, ticket_number: 'K501', department_id: DEPT_A1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 2, event_type: 'ticket.called', occurred_at: '2026-12-14T16:00:00.000Z', payload: { ticket_id: t, ticket_number: 'K501', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 3, event_type: 'ticket.held', occurred_at: '2026-12-14T12:00:00.000Z', payload: { ticket_id: t, ticket_number: 'K501', department_id: DEPT_A1, call_count: 1 } }),
        makeEvent({ aggregate_id: t, aggregate_sequence: 4, event_type: 'ticket.resumed', occurred_at: '2026-12-14T08:00:00.000Z', payload: { ticket_id: t, ticket_number: 'K501', department_id: DEPT_A1, call_count: 1 } }),
      ]);

      const proj = getProjectedTicket(pg, BRANCH_A, t);
      assert.ok(proj);
      assert.equal(proj.status, 'waiting');
      assert.equal(proj.aggregate_sequence, 4);
    });

    // ----------------------------------------------------------------------
    // TEST 6: Non-created event arriving BEFORE projection exists (+ late ticket.created healing)
    // ----------------------------------------------------------------------
    await runTest('6. Non-created events safely UPSERT when projection is absent & late ticket.created heals metadata without regressing status', () => {
      const t1 = randomUUID();
      const qrHash = 'b'.repeat(64);

      // ticket.called arrives FIRST with minimal payload (no ticket.created yet!)
      ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: t1,
          aggregate_sequence: 2,
          event_type: 'ticket.called',
          occurred_at: '2026-12-14T12:05:00.000Z',
          payload: { ticket_id: t1, counter_id: COUNTER_A1, call_count: 1 },
        }),
      ]);

      const afterCalled = getProjectedTicket(pg, BRANCH_A, t1);
      assert.ok(afterCalled, 'ticket.called must UPSERT missing projection');
      assert.equal(afterCalled.status, 'called');
      assert.equal(afterCalled.counter_id, COUNTER_A1);
      assert.equal(afterCalled.ticket_number, 'UNKNOWN');
      assert.equal(afterCalled.aggregate_sequence, 2);

      // Now ticket.created (seq 1) arrives LATE -> must NOT regress status/seq, MUST heal ticket_number/dept/qr_token_hash/priority!
      ingestBatch(pg, INST_A, [
        makeEvent({
          aggregate_id: t1,
          aggregate_sequence: 1,
          event_type: 'ticket.created',
          occurred_at: '2026-12-14T12:00:00.000Z',
          payload: {
            ticket_id: t1,
            ticket_number: 'U601',
            department_id: DEPT_A1,
            priority: 'senior',
            qr_token_hash: qrHash,
            issued_at: '2026-12-14T12:00:00.000Z',
          },
        }),
      ]);

      const afterLateCreated = getProjectedTicket(pg, BRANCH_A, t1);
      assert.ok(afterLateCreated);
      assert.equal(afterLateCreated.status, 'called', 'Late ticket.created must not regress status');
      assert.equal(afterLateCreated.aggregate_sequence, 2, 'Late ticket.created must not regress sequence');
      assert.equal(afterLateCreated.counter_id, COUNTER_A1);
      assert.equal(afterLateCreated.ticket_number, 'U601', 'Late ticket.created heals UNKNOWN ticket_number');
      assert.equal(afterLateCreated.department_id, DEPT_A1, 'Late ticket.created heals sentinel department_id');
      assert.equal(afterLateCreated.priority, 'senior', 'Late ticket.created heals default priority');
      assert.equal(afterLateCreated.qr_token_hash, qrHash, 'Late ticket.created heals missing qr_token_hash');

      // Also verify EVERY other non-created ticket event type can UPSERT when projection is absent
      const orphanEventTypes: Array<{ event_type: string; expectedStatus: string; extraPayload?: Record<string, unknown> }> = [
        { event_type: 'ticket.serving', expectedStatus: 'serving', extraPayload: { counter_id: COUNTER_A1 } },
        { event_type: 'ticket.completed', expectedStatus: 'completed', extraPayload: { wait_duration_seconds: 10, service_duration_seconds: 20 } },
        { event_type: 'ticket.skipped', expectedStatus: 'skipped' },
        { event_type: 'ticket.held', expectedStatus: 'held' },
        { event_type: 'ticket.resumed', expectedStatus: 'waiting' },
        { event_type: 'ticket.transferred', expectedStatus: 'waiting', extraPayload: { to_department_id: DEPT_A2 } },
        { event_type: 'ticket.cancelled', expectedStatus: 'cancelled' },
        { event_type: 'ticket.cleared_pending', expectedStatus: 'cleared' },
        { event_type: 'ticket.updated', expectedStatus: 'serving', extraPayload: { status: 'serving', counter_id: COUNTER_A2 } },
      ];

      for (const item of orphanEventTypes) {
        const orphanId = randomUUID();
        ingestBatch(pg, INST_A, [
          makeEvent({
            aggregate_id: orphanId,
            aggregate_sequence: 3,
            event_type: item.event_type,
            payload: {
              ticket_id: orphanId,
              ticket_number: 'O699',
              department_id: DEPT_A1,
              ...(item.extraPayload ?? {}),
            },
          }),
        ]);
        const p = getProjectedTicket(pg, BRANCH_A, orphanId);
        assert.ok(p, `Orphan ${item.event_type} must UPSERT projection`);
        assert.equal(p.status, item.expectedStatus, `Orphan ${item.event_type} status mismatch`);
        assert.equal(p.aggregate_sequence, 3);
      }
    });

    // ----------------------------------------------------------------------
    // TEST 7: Duplicate and out-of-order event replay
    // ----------------------------------------------------------------------
    await runTest('7. Duplicate and out-of-order replay deduplicates events, avoids summary double-count, and never regresses state', () => {
      const t = randomUUID();
      const summaryDate = '2026-12-10';
      const ts = `${summaryDate}T09:00:00.000Z`;

      const ev1 = makeEvent({ aggregate_id: t, aggregate_sequence: 1, event_type: 'ticket.created', occurred_at: ts, payload: { ticket_id: t, ticket_number: 'D701', department_id: DEPT_A1 } });
      const ev2 = makeEvent({ aggregate_id: t, aggregate_sequence: 2, event_type: 'ticket.called', occurred_at: ts, payload: { ticket_id: t, ticket_number: 'D701', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 } });
      const ev3 = makeEvent({ aggregate_id: t, aggregate_sequence: 3, event_type: 'ticket.held', occurred_at: ts, payload: { ticket_id: t, ticket_number: 'D701', department_id: DEPT_A1, call_count: 1 } });
      const ev4 = makeEvent({ aggregate_id: t, aggregate_sequence: 4, event_type: 'ticket.completed', occurred_at: ts, payload: { ticket_id: t, ticket_number: 'D701', department_id: DEPT_A1, counter_id: COUNTER_A1, wait_duration_seconds: 30, service_duration_seconds: 60 } });

      // Out-of-order arrival: [ev4, ev2, ev1, ev3]
      const r1 = ingestBatch(pg, INST_A, [ev4, ev2, ev1, ev3]);
      assert.equal(r1.accepted_count, 4);
      assert.equal(r1.duplicate_count, 0);

      const projAfterOutOfOrder = getProjectedTicket(pg, BRANCH_A, t);
      assert.ok(projAfterOutOfOrder);
      assert.equal(projAfterOutOfOrder.status, 'completed');
      assert.equal(projAfterOutOfOrder.aggregate_sequence, 4);

      // Exact duplicate replay of all 4 events
      const r2 = ingestBatch(pg, INST_A, [ev1, ev2, ev3, ev4]);
      assert.equal(r2.accepted_count, 0);
      assert.equal(r2.duplicate_count, 4);
      assert.equal(r2.accepted_ids.length, 4);

      // Verify daily summary counted each metric strictly once (no double counting!)
      const summary = pg.queryJson<{ issued: number; called: number; completed: number }>(`
        select jsonb_build_object(
          'issued', total_tickets_issued,
          'called', total_tickets_called,
          'completed', total_tickets_completed
        )::text
        from public.branch_daily_summaries
        where branch_id = '${BRANCH_A}'::uuid and summary_date = '${summaryDate}'::date;
      `);
      assert.deepEqual(summary, { issued: 1, called: 1, completed: 1 });
    });

    // ----------------------------------------------------------------------
    // TEST 8: Restart/recovery replay + strict branch isolation (C-1 preserved)
    // ----------------------------------------------------------------------
    await runTest('8. Restart/recovery continuation & strict cross-branch isolation (C-1 preserved)', () => {
      const sharedTicketId = randomUUID();

      // Branch A ingests seq 1 -> 2, then recovers after restart with seq 3 -> 4
      ingestBatch(pg, INST_A, [
        makeEvent({ aggregate_id: sharedTicketId, aggregate_sequence: 1, event_type: 'ticket.created', payload: { ticket_id: sharedTicketId, ticket_number: 'S801', department_id: DEPT_A1 } }),
        makeEvent({ aggregate_id: sharedTicketId, aggregate_sequence: 2, event_type: 'ticket.called', payload: { ticket_id: sharedTicketId, ticket_number: 'S801', department_id: DEPT_A1, counter_id: COUNTER_A1, call_count: 1 } }),
      ]);

      // Branch B ingests the SAME ticket_id UUID with a higher sequence (seq 99) -> MUST NOT touch Branch A!
      ingestBatch(pg, INST_B, [
        makeEvent({
          branch_id: BRANCH_B,
          installation_id: INST_B,
          aggregate_id: sharedTicketId,
          aggregate_sequence: 99,
          event_type: 'ticket.cancelled',
          payload: { ticket_id: sharedTicketId, ticket_number: 'B999', department_id: DEPT_A2 },
        }),
      ]);

      // Verify Branch A was completely isolated from Branch B's seq 99 event
      const branchAProjMid = getProjectedTicket(pg, BRANCH_A, sharedTicketId);
      const branchBProj = getProjectedTicket(pg, BRANCH_B, sharedTicketId);
      assert.equal(branchAProjMid?.status, 'called');
      assert.equal(branchAProjMid?.aggregate_sequence, 2);
      assert.equal(branchBProj?.status, 'cancelled');
      assert.equal(branchBProj?.aggregate_sequence, 99);

      // Branch A continues recovery with seq 3 (held) -> seq 4 (resumed)
      ingestBatch(pg, INST_A, [
        makeEvent({ aggregate_id: sharedTicketId, aggregate_sequence: 3, event_type: 'ticket.held', payload: { ticket_id: sharedTicketId, ticket_number: 'S801', department_id: DEPT_A1, call_count: 1 } }),
        makeEvent({ aggregate_id: sharedTicketId, aggregate_sequence: 4, event_type: 'ticket.resumed', payload: { ticket_id: sharedTicketId, ticket_number: 'S801', department_id: DEPT_A1, call_count: 1 } }),
      ]);
      const branchAProjFinal = getProjectedTicket(pg, BRANCH_A, sharedTicketId);
      assert.equal(branchAProjFinal?.status, 'waiting');
      assert.equal(branchAProjFinal?.aggregate_sequence, 4);

      // Cross-branch spoofing (Branch A installation declaring Branch B) MUST still be rejected (C-1)
      let spoofRejected = false;
      try {
        ingestBatch(pg, INST_A, [
          makeEvent({
            branch_id: BRANCH_B,
            installation_id: INST_A,
            aggregate_id: randomUUID(),
            aggregate_sequence: 1,
            event_type: 'ticket.created',
            payload: { ticket_number: 'SPOOF', department_id: DEPT_A1 },
          }),
        ]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        spoofRejected = msg.includes('Cross-branch spoofing rejected');
      }
      assert.equal(spoofRejected, true, 'Cross-branch spoofing must still be rejected by ingest_branch_event_batch');
    });
  } finally {
    pg.stop();
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.filter((r) => !r.passed).length;
  console.log(`\nSummary: ${passedCount} passed, ${failedCount} failed\n`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in C-4 Head Office Portal test suite:', err);
  process.exit(1);
});
