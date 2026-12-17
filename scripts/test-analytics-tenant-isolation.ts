/**
 * Local PostgreSQL verification suite for Finding C-1:
 * Cross-branch analytics tenant isolation in:
 *   - public.get_analytics_executive_summary()
 *   - public.get_analytics_department_workload()
 *
 * Spins up an ephemeral local PostgreSQL 15 instance in os.tmpdir() on a random
 * loopback port, applies the repository's real SQL migrations, seeds a 3-branch
 * fixture (Active Branch A, Active Branch B, Inactive Branch C), reproduces the
 * pre-fix C-1 leak, applies 20261214000100_fix_analytics_rpc_tenant_isolation.sql,
 * and asserts full positive & negative multi-branch isolation.
 *
 * Strictly local: ZERO remote Supabase calls, ZERO production SQL, ZERO writes
 * to existing PostgreSQL instances.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    const message = err instanceof Error ? err.message : String(err);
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
        .filter((line) => line.length > 0 && (line.startsWith('{') || line.startsWith('[')));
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

// Fixed fixture UUIDs
const BRANCH_A = '11111111-1111-4111-8111-111111111111'; // active
const BRANCH_B = '22222222-2222-4222-8222-222222222222'; // active
const BRANCH_C = '33333333-3333-4333-8333-333333333333'; // inactive

const DEPT_A = 'aaaa1111-1111-4111-8111-111111111111';
const DEPT_B = 'bbbb2222-2222-4222-8222-222222222222';
const DEPT_C = 'cccc3333-3333-4333-8333-333333333333';

const USER_SUPER_ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const USER_MANAGER_A = 'aaaaaaaa-0000-4000-8000-000000000002';
const USER_OPERATOR_A = 'aaaaaaaa-0000-4000-8000-000000000003';
const USER_UNASSIGNED = 'aaaaaaaa-0000-4000-8000-000000000004';

const PERIOD_START = '2026-12-01';
const PERIOD_END = '2026-12-14';
const FRESHNESS_A = '2026-12-10T10:00:00Z';
const FRESHNESS_B = '2026-12-14T08:00:00Z';
const FRESHNESS_C = '2026-12-14T12:00:00Z';

interface ExecutiveSummaryResponse {
  summary: {
    total_issued: number;
    total_called: number;
    total_served: number;
    total_completed: number;
    total_skipped: number;
    total_held: number;
    total_cancelled: number;
    total_transferred: number;
    sla_breach_count: number;
    sla_compliance_rate: number;
    p50_wait_seconds: number;
  };
  daily_trends: Array<{ summary_date: string; issued: number }>;
  generation_time: string;
  data_freshness_time: string;
}

interface DepartmentWorkloadRow {
  branch_id: string;
  branch_name: string;
  department_id: string;
  department_name: string;
  total_issued: number;
  workload_percentage: number;
  active_counters: number;
}

function asAuthenticatedUserSql(userId: string, querySql: string): string {
  const claims = JSON.stringify({ sub: userId, role: 'authenticated', aal: 'aal1' });
  return `
    begin;
    set local role authenticated;
    select set_config('request.jwt.claims', '${claims}', true);
    ${querySql}
    rollback;
  `;
}

function callExecSummary(
  pg: EphemeralLocalPostgres,
  userId: string,
  branchId: string | null,
): ExecutiveSummaryResponse {
  const branchArg = branchId ? `'${branchId}'::uuid` : 'null::uuid';
  return pg.queryJson<ExecutiveSummaryResponse>(
    asAuthenticatedUserSql(
      userId,
      `select public.get_analytics_executive_summary(${branchArg}, '${PERIOD_START}'::date, '${PERIOD_END}'::date)::text;`,
    ),
  );
}

function callDeptWorkload(
  pg: EphemeralLocalPostgres,
  userId: string,
  branchId: string | null,
): DepartmentWorkloadRow[] {
  const branchArg = branchId ? `'${branchId}'::uuid` : 'null::uuid';
  return pg.queryJson<DepartmentWorkloadRow[]>(
    asAuthenticatedUserSql(
      userId,
      `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text
       from public.get_analytics_department_workload(${branchArg}, '${PERIOD_START}'::date, '${PERIOD_END}'::date) t;`,
    ),
  );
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
  `);
}

function seedMultiBranchFixture(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    -- Users
    insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
      ('${USER_SUPER_ADMIN}', 'super@qms.local', now(), '{"display_name":"Super Admin"}'),
      ('${USER_MANAGER_A}', 'mgr.a@qms.local', now(), '{"display_name":"Branch A Manager"}'),
      ('${USER_OPERATOR_A}', 'op.a@qms.local', now(), '{"display_name":"Branch A Operator"}'),
      ('${USER_UNASSIGNED}', 'none@qms.local', now(), '{"display_name":"Unassigned User"}');

    -- Branches (A active, B active, C inactive)
    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_A}', 'BR_A', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_B}', 'BR_B', 'Branch Beta', 'active', 'Asia/Karachi'),
      ('${BRANCH_C}', 'BR_C', 'Branch Gamma Archived', 'inactive', 'Asia/Karachi');

    -- Roles & Memberships
    insert into public.global_user_roles (user_id, role) values
      ('${USER_SUPER_ADMIN}', 'super_admin');

    insert into public.branch_memberships (user_id, branch_id, role, is_active) values
      ('${USER_MANAGER_A}', '${BRANCH_A}', 'branch_manager', true),
      ('${USER_MANAGER_A}', '${BRANCH_B}', 'branch_manager', false), -- inactive membership on B
      ('${USER_MANAGER_A}', '${BRANCH_C}', 'branch_manager', true),  -- membership on inactive branch C
      ('${USER_OPERATOR_A}', '${BRANCH_A}', 'branch_operator', true);

    -- Departments
    insert into public.branch_departments (branch_id, department_id, name, code, prefix, active) values
      ('${BRANCH_A}', '${DEPT_A}', 'Alpha OPD', 'OPDA', 'A', true),
      ('${BRANCH_B}', '${DEPT_B}', 'Beta Lab', 'LABB', 'B', true),
      ('${BRANCH_C}', '${DEPT_C}', 'Gamma Old', 'OLDC', 'C', true);

    -- Daily Summaries (distinct issued/called/freshness per branch)
    insert into public.branch_daily_summaries (
      branch_id, summary_date,
      total_tickets_issued, total_tickets_called, total_tickets_served,
      total_tickets_completed, total_tickets_skipped, total_tickets_held,
      total_wait_duration_seconds, total_service_duration_seconds, last_event_at
    ) values
      ('${BRANCH_A}', '2026-12-10', 10, 10, 8, 8, 1, 0, 800, 1600, '${FRESHNESS_A}'::timestamptz),
      ('${BRANCH_B}', '2026-12-14', 50, 40, 30, 30, 5, 2, 12000, 6000, '${FRESHNESS_B}'::timestamptz),
      ('${BRANCH_C}', '2026-12-14', 100, 80, 60, 60, 10, 5, 24000, 12000, '${FRESHNESS_C}'::timestamptz);

    -- Department Daily Summaries (2 tickets in A, 8 in B, 10 in C)
    insert into public.branch_department_daily_summaries (
      branch_id, department_id, summary_date,
      total_tickets_issued, total_tickets_completed, total_tickets_skipped,
      total_tickets_held, total_tickets_transferred,
      total_wait_duration_seconds, total_service_duration_seconds
    ) values
      ('${BRANCH_A}', '${DEPT_A}', '2026-12-10', 2, 1, 0, 0, 1, 120, 300),
      ('${BRANCH_B}', '${DEPT_B}', '2026-12-14', 8, 5, 0, 0, 5, 4800, 1500),
      ('${BRANCH_C}', '${DEPT_C}', '2026-12-14', 10, 5, 0, 0, 7, 6000, 1800);

    -- Branch A tickets (2 total: 1 within SLA 120s, 1 cancelled, 0 SLA breaches)
    insert into public.branch_current_tickets (
      branch_id, ticket_id, ticket_number, department_id, status,
      issued_at, called_at, completed_at
    ) values
      ('${BRANCH_A}', gen_random_uuid(), 'A-001', '${DEPT_A}', 'completed',
        '2026-12-10T05:00:00Z', '2026-12-10T05:02:00Z', '2026-12-10T05:07:00Z'),
      ('${BRANCH_A}', gen_random_uuid(), 'A-002', '${DEPT_A}', 'cancelled',
        '2026-12-10T06:00:00Z', null, null);

    -- Branch B tickets (8 total: 4 SLA breaches >900s, 3 cancelled, 1 within SLA)
    insert into public.branch_current_tickets (
      branch_id, ticket_id, ticket_number, department_id, status,
      issued_at, called_at, completed_at
    ) values
      ('${BRANCH_B}', gen_random_uuid(), 'B-001', '${DEPT_B}', 'completed', '2026-12-14T05:00:00Z', '2026-12-14T05:20:00Z', '2026-12-14T05:25:00Z'),
      ('${BRANCH_B}', gen_random_uuid(), 'B-002', '${DEPT_B}', 'completed', '2026-12-14T05:00:00Z', '2026-12-14T05:20:00Z', '2026-12-14T05:25:00Z'),
      ('${BRANCH_B}', gen_random_uuid(), 'B-003', '${DEPT_B}', 'completed', '2026-12-14T05:00:00Z', '2026-12-14T05:20:00Z', '2026-12-14T05:25:00Z'),
      ('${BRANCH_B}', gen_random_uuid(), 'B-004', '${DEPT_B}', 'completed', '2026-12-14T05:00:00Z', '2026-12-14T05:20:00Z', '2026-12-14T05:25:00Z'),
      ('${BRANCH_B}', gen_random_uuid(), 'B-005', '${DEPT_B}', 'completed', '2026-12-14T05:00:00Z', '2026-12-14T05:03:00Z', '2026-12-14T05:08:00Z'),
      ('${BRANCH_B}', gen_random_uuid(), 'B-006', '${DEPT_B}', 'cancelled', '2026-12-14T05:10:00Z', null, null),
      ('${BRANCH_B}', gen_random_uuid(), 'B-007', '${DEPT_B}', 'cancelled', '2026-12-14T05:11:00Z', null, null),
      ('${BRANCH_B}', gen_random_uuid(), 'B-008', '${DEPT_B}', 'cancelled', '2026-12-14T05:12:00Z', null, null);

    -- Branch C (inactive) tickets (10 total: 5 SLA breaches >900s, 5 cancelled)
    insert into public.branch_current_tickets (
      branch_id, ticket_id, ticket_number, department_id, status,
      issued_at, called_at, completed_at
    )
    select
      '${BRANCH_C}'::uuid,
      gen_random_uuid(),
      'C-00' || g,
      '${DEPT_C}'::uuid,
      case when g <= 5 then 'completed' else 'cancelled' end,
      '2026-12-14T04:00:00Z'::timestamptz,
      case when g <= 5 then '2026-12-14T04:30:00Z'::timestamptz else null end,
      case when g <= 5 then '2026-12-14T04:35:00Z'::timestamptz else null end
    from generate_series(1, 10) g;

    -- Active counters per branch
    insert into public.branch_current_counters (
      branch_id, counter_id, counter_number, counter_name, department_id, status, last_seen_at
    ) values
      ('${BRANCH_A}', gen_random_uuid(), 1, 'Alpha Counter 1', '${DEPT_A}', 'online', now()),
      ('${BRANCH_B}', gen_random_uuid(), 1, 'Beta Counter 1', '${DEPT_B}', 'online', now()),
      ('${BRANCH_C}', gen_random_uuid(), 1, 'Gamma Counter 1', '${DEPT_C}', 'online', now());

    -- Installations + transfer events (1 in A, 5 in B, 7 in C)
    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash
    ) values
      ('11110000-0000-4000-8000-000000000001', '${BRANCH_A}', 'inst-alpha', 'Alpha Server', 'active', 'inst_live_aa', repeat('a', 64)),
      ('22220000-0000-4000-8000-000000000002', '${BRANCH_B}', 'inst-beta', 'Beta Server', 'active', 'inst_live_bb', repeat('b', 64)),
      ('33330000-0000-4000-8000-000000000003', '${BRANCH_C}', 'inst-gamma', 'Gamma Server', 'active', 'inst_live_cc', repeat('c', 64));

    insert into public.ingested_events (
      branch_id, installation_id, event_id, event_type, aggregate_type,
      aggregate_id, aggregate_sequence, occurred_at, payload
    )
    select '${BRANCH_A}'::uuid, '11110000-0000-4000-8000-000000000001'::uuid,
      gen_random_uuid(), 'ticket.transferred', 'ticket', gen_random_uuid(), 1,
      '2026-12-10T05:30:00Z'::timestamptz, '{}'::jsonb
    union all
    select '${BRANCH_B}'::uuid, '22220000-0000-4000-8000-000000000002'::uuid,
      gen_random_uuid(), 'ticket.transferred', 'ticket', gen_random_uuid(), 1,
      '2026-12-14T05:30:00Z'::timestamptz, '{}'::jsonb
    from generate_series(1, 5)
    union all
    select '${BRANCH_C}'::uuid, '33330000-0000-4000-8000-000000000003'::uuid,
      gen_random_uuid(), 'ticket.transferred', 'ticket', gen_random_uuid(), 1,
      '2026-12-14T06:30:00Z'::timestamptz, '{}'::jsonb
    from generate_series(1, 7);
  `);
}

async function main() {
  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_c1_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  console.log('\n====================================================================');
  console.log('QMS HEAD OFFICE PORTAL — C-1 ANALYTICS TENANT ISOLATION TEST SUITE');
  console.log('====================================================================\n');

  try {
    pg.start();
    bootstrapSupabaseShims(pg);

    // Apply prerequisite migrations leading up to Phase 05 + current auth function
    for (const file of [
      '20261119000100_secure_head_office_foundation.sql',
      '20261119000200_dev_allow_aal1.sql',
      '20261120000100_branch_installations_and_event_ingestion.sql',
    ]) {
      pg.execFile(join(MIGRATIONS_DIR, file));
    }

    // Satisfy historical seed FK in 20261121000100 during clean-room replay, then remove it
    pg.execSql(`
      insert into public.branches (id, code, name, status, timezone)
      values ('4a917d54-a1f8-49b9-b770-afc0bf8736b0', 'LHR_SEED', 'Bootstrap Seed Branch', 'active', 'Asia/Karachi')
      on conflict (id) do nothing;
    `);

    for (const file of [
      '20261121000100_phase04_live_monitoring_and_realtime.sql',
      '20261121000200_phase05_historical_reports_and_analytics.sql',
      '20261202000300_expand_ingested_events_aggregate_types.sql',
      '20261213000100_enable_password_only_auth.sql',
    ]) {
      pg.execFile(join(MIGRATIONS_DIR, file));
    }

    pg.execSql(`
      delete from public.branch_department_daily_summaries where branch_id = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
      delete from public.branch_departments where branch_id = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
      delete from public.branches where id = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
    `);

    seedMultiBranchFixture(pg);

    // -----------------------------------------------------------------------
    // 0. Sanity-check reproduction of pre-fix C-1 vulnerability
    // -----------------------------------------------------------------------
    await runTest('0. Pre-fix baseline reproduces C-1 cross-branch leak before migration', () => {
      const preSummary = callExecSummary(pg, USER_MANAGER_A, null);
      assert.equal(preSummary.summary.total_cancelled, 9, 'Pre-fix leaked cancelled counts across all 3 branches');
      assert.equal(preSummary.summary.total_transferred, 13, 'Pre-fix leaked transferred counts across all 3 branches');
      assert.equal(preSummary.summary.sla_breach_count, 9, 'Pre-fix leaked SLA breaches across all 3 branches');
      assert.equal(
        new Date(preSummary.data_freshness_time).toISOString(),
        new Date(FRESHNESS_C).toISOString(),
        'Pre-fix leaked inactive Branch C freshness timestamp',
      );
      const preWorkload = callDeptWorkload(pg, USER_MANAGER_A, null);
      const alphaRow = preWorkload.find((r) => r.branch_id === BRANCH_A);
      assert.ok(alphaRow, 'Expected Branch A row pre-fix');
      assert.equal(alphaRow.workload_percentage, 10.0, 'Pre-fix denominator diluted Branch A workload to 2/20 = 10.0%');
    });

    // -----------------------------------------------------------------------
    // Apply C-1 remediation migration
    // -----------------------------------------------------------------------
    pg.execFile(join(MIGRATIONS_DIR, '20261214000100_fix_analytics_rpc_tenant_isolation.sql'));

    // -----------------------------------------------------------------------
    // 1. Negative & isolation tests: branch_manager with p_branch_id = NULL
    // -----------------------------------------------------------------------
    await runTest('1. branch_manager with p_branch_id = NULL sees ONLY Branch A executive summary (no B or inactive C leakage)', () => {
      const res = callExecSummary(pg, USER_MANAGER_A, null);
      assert.equal(res.summary.total_issued, 10);
      assert.equal(res.summary.total_called, 10);
      assert.equal(res.summary.total_completed, 8);
      assert.equal(res.summary.total_cancelled, 1, 'Must not include Branch B (3) or Branch C (5) cancelled tickets');
      assert.equal(res.summary.total_transferred, 1, 'Must not include Branch B (5) or Branch C (7) transferred events');
      assert.equal(res.summary.sla_breach_count, 0, 'Must not include Branch B (4) or Branch C (5) SLA breaches');
      assert.equal(res.summary.sla_compliance_rate, 100.0);
      assert.equal(res.summary.p50_wait_seconds, 120.0);
      assert.equal(
        new Date(res.data_freshness_time).toISOString(),
        new Date(FRESHNESS_A).toISOString(),
        'Must return Branch A freshness, not Branch B or inactive Branch C',
      );
      assert.equal(res.daily_trends.length, 1);
      assert.equal(res.daily_trends[0].issued, 10);
    });

    // -----------------------------------------------------------------------
    // 2. Negative & isolation tests: branch_operator with p_branch_id = NULL
    // -----------------------------------------------------------------------
    await runTest('2. branch_operator with p_branch_id = NULL sees ONLY Branch A executive summary', () => {
      const res = callExecSummary(pg, USER_OPERATOR_A, null);
      assert.equal(res.summary.total_issued, 10);
      assert.equal(res.summary.total_cancelled, 1);
      assert.equal(res.summary.total_transferred, 1);
      assert.equal(res.summary.sla_breach_count, 0);
      assert.equal(res.summary.sla_compliance_rate, 100.0);
      assert.equal(
        new Date(res.data_freshness_time).toISOString(),
        new Date(FRESHNESS_A).toISOString(),
      );
      assert.equal(res.daily_trends.length, 1);
    });

    // -----------------------------------------------------------------------
    // 3. Department workload isolation: branch_manager & branch_operator with p_branch_id = NULL
    // -----------------------------------------------------------------------
    await runTest('3. branch_manager & branch_operator with p_branch_id = NULL get isolated department workload (100.0%, no B/C denominator leak)', () => {
      for (const userId of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = callDeptWorkload(pg, userId, null);
        assert.equal(rows.length, 1, 'Must only return Branch A department');
        assert.equal(rows[0].branch_id, BRANCH_A);
        assert.equal(rows[0].department_id, DEPT_A);
        assert.equal(rows[0].total_issued, 2);
        assert.equal(rows[0].workload_percentage, 100.0, 'Denominator must exclude Branch B and inactive Branch C');
        assert.equal(rows[0].active_counters, 1);
      }
    });

    // -----------------------------------------------------------------------
    // 4. Negative tests: explicit unauthorized p_branch_id = Branch B or inactive Branch C
    // -----------------------------------------------------------------------
    await runTest('4. branch_manager & branch_operator targeting unauthorized Branch B or inactive Branch C receive zero data and no freshness leak', () => {
      for (const userId of [USER_MANAGER_A, USER_OPERATOR_A]) {
        for (const forbiddenBranch of [BRANCH_B, BRANCH_C]) {
          const execRes = callExecSummary(pg, userId, forbiddenBranch);
          assert.equal(execRes.summary.total_issued, 0);
          assert.equal(execRes.summary.total_cancelled, 0);
          assert.equal(execRes.summary.total_transferred, 0);
          assert.equal(execRes.summary.sla_breach_count, 0);
          assert.equal(execRes.summary.sla_compliance_rate, 100.0);
          assert.equal(execRes.daily_trends.length, 0);
          assert.equal(
            execRes.data_freshness_time,
            execRes.generation_time,
            'Unauthorized branch must fall back to generation_time without leaking branch last_event_at',
          );

          const deptRows = callDeptWorkload(pg, userId, forbiddenBranch);
          assert.equal(deptRows.length, 0, 'Unauthorized/inactive branch must return zero department workload rows');
        }
      }
    });

    // -----------------------------------------------------------------------
    // 5. Positive tests: authorized assigned-branch explicit p_branch_id = Branch A
    // -----------------------------------------------------------------------
    await runTest('5. branch_manager & branch_operator targeting assigned Branch A retrieve accurate branch analytics', () => {
      for (const userId of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const execRes = callExecSummary(pg, userId, BRANCH_A);
        assert.equal(execRes.summary.total_issued, 10);
        assert.equal(execRes.summary.total_cancelled, 1);
        assert.equal(execRes.summary.total_transferred, 1);
        assert.equal(execRes.summary.sla_breach_count, 0);
        assert.equal(new Date(execRes.data_freshness_time).toISOString(), new Date(FRESHNESS_A).toISOString());

        const deptRows = callDeptWorkload(pg, userId, BRANCH_A);
        assert.equal(deptRows.length, 1);
        assert.equal(deptRows[0].department_name, 'Alpha OPD');
        assert.equal(deptRows[0].workload_percentage, 100.0);
      }
    });

    // -----------------------------------------------------------------------
    // 6. Positive tests: Super Admin organization-wide analytics (excludes inactive Branch C)
    // -----------------------------------------------------------------------
    await runTest('6. super_admin with p_branch_id = NULL gets org-wide active-branch analytics (A + B, excluding inactive C)', () => {
      const execRes = callExecSummary(pg, USER_SUPER_ADMIN, null);
      assert.equal(execRes.summary.total_issued, 60, '10 (A) + 50 (B), excluding 100 (inactive C)');
      assert.equal(execRes.summary.total_called, 50, '10 (A) + 40 (B)');
      assert.equal(execRes.summary.total_completed, 38, '8 (A) + 30 (B)');
      assert.equal(execRes.summary.total_cancelled, 4, '1 (A) + 3 (B), excluding 5 (inactive C)');
      assert.equal(execRes.summary.total_transferred, 6, '1 (A) + 5 (B), excluding 7 (inactive C)');
      assert.equal(execRes.summary.sla_breach_count, 4, '0 (A) + 4 (B), excluding 5 (inactive C)');
      assert.equal(execRes.summary.sla_compliance_rate, 92.0, '(50 - 4) * 100 / 50 = 92.0');
      assert.equal(
        new Date(execRes.data_freshness_time).toISOString(),
        new Date(FRESHNESS_B).toISOString(),
        'Must use newest active branch freshness (B), excluding inactive C',
      );
      assert.equal(execRes.daily_trends.length, 2);

      const deptRows = callDeptWorkload(pg, USER_SUPER_ADMIN, null);
      assert.equal(deptRows.length, 2, 'Must include active Branch A & B departments, excluding inactive C');
      const rowB = deptRows.find((r) => r.branch_id === BRANCH_B);
      const rowA = deptRows.find((r) => r.branch_id === BRANCH_A);
      assert.ok(rowA && rowB);
      assert.equal(rowA.workload_percentage, 20.0, '2 / (2 + 8) = 20.0%');
      assert.equal(rowB.workload_percentage, 80.0, '8 / (2 + 8) = 80.0%');
    });

    // -----------------------------------------------------------------------
    // 7. Positive tests: Super Admin branch-specific analytics
    // -----------------------------------------------------------------------
    await runTest('7. super_admin targeting specific active Branch B gets Branch B-only analytics', () => {
      const execRes = callExecSummary(pg, USER_SUPER_ADMIN, BRANCH_B);
      assert.equal(execRes.summary.total_issued, 50);
      assert.equal(execRes.summary.total_cancelled, 3);
      assert.equal(execRes.summary.total_transferred, 5);
      assert.equal(execRes.summary.sla_breach_count, 4);
      assert.equal(execRes.summary.sla_compliance_rate, 90.0, '(40 - 4) * 100 / 40 = 90.0');

      const deptRows = callDeptWorkload(pg, USER_SUPER_ADMIN, BRANCH_B);
      assert.equal(deptRows.length, 1);
      assert.equal(deptRows[0].branch_id, BRANCH_B);
      assert.equal(deptRows[0].workload_percentage, 100.0);
    });

    // -----------------------------------------------------------------------
    // 8. Negative test: Unassigned authenticated user sees zero data
    // -----------------------------------------------------------------------
    await runTest('8. Unassigned authenticated user with p_branch_id = NULL receives zero data and zero rows', () => {
      const execRes = callExecSummary(pg, USER_UNASSIGNED, null);
      assert.equal(execRes.summary.total_issued, 0);
      assert.equal(execRes.summary.total_cancelled, 0);
      assert.equal(execRes.summary.total_transferred, 0);
      assert.equal(execRes.summary.sla_breach_count, 0);
      assert.equal(execRes.data_freshness_time, execRes.generation_time);
      assert.equal(execRes.daily_trends.length, 0);

      const deptRows = callDeptWorkload(pg, USER_UNASSIGNED, null);
      assert.equal(deptRows.length, 0);
    });

    // -----------------------------------------------------------------------
    // 9. Privilege, ownership, SECURITY DEFINER, search_path="" & service_role checks
    // -----------------------------------------------------------------------
    await runTest('9. Function privileges, ownership, SECURITY DEFINER, pinned search_path="" & service_role guard verified', () => {
      const meta = pg.queryJson<{
        exec_anon: boolean;
        exec_auth: boolean;
        dept_anon: boolean;
        dept_auth: boolean;
        exec_secdef: boolean;
        dept_secdef: boolean;
        exec_owner: string;
        dept_owner: string;
        exec_search_path: string[];
        dept_search_path: string[];
        exec_uses_current_or_session_user: boolean;
        dept_uses_current_or_session_user: boolean;
      }>(`
        select jsonb_build_object(
          'exec_anon', has_function_privilege('anon', 'public.get_analytics_executive_summary(uuid, date, date)', 'EXECUTE'),
          'exec_auth', has_function_privilege('authenticated', 'public.get_analytics_executive_summary(uuid, date, date)', 'EXECUTE'),
          'dept_anon', has_function_privilege('anon', 'public.get_analytics_department_workload(uuid, date, date)', 'EXECUTE'),
          'dept_auth', has_function_privilege('authenticated', 'public.get_analytics_department_workload(uuid, date, date)', 'EXECUTE'),
          'exec_secdef', (select prosecdef from pg_proc where oid = 'public.get_analytics_executive_summary(uuid, date, date)'::regprocedure),
          'dept_secdef', (select prosecdef from pg_proc where oid = 'public.get_analytics_department_workload(uuid, date, date)'::regprocedure),
          'exec_owner', (select pg_get_userbyid(proowner) from pg_proc where oid = 'public.get_analytics_executive_summary(uuid, date, date)'::regprocedure),
          'dept_owner', (select pg_get_userbyid(proowner) from pg_proc where oid = 'public.get_analytics_department_workload(uuid, date, date)'::regprocedure),
          'exec_search_path', (select proconfig from pg_proc where oid = 'public.get_analytics_executive_summary(uuid, date, date)'::regprocedure),
          'dept_search_path', (select proconfig from pg_proc where oid = 'public.get_analytics_department_workload(uuid, date, date)'::regprocedure),
          'exec_uses_current_or_session_user', (select prosrc ~* '\\m(current_user|session_user)\\M' from pg_proc where oid = 'public.get_analytics_executive_summary(uuid, date, date)'::regprocedure),
          'dept_uses_current_or_session_user', (select prosrc ~* '\\m(current_user|session_user)\\M' from pg_proc where oid = 'public.get_analytics_department_workload(uuid, date, date)'::regprocedure)
        )::text;
      `);
      assert.equal(meta.exec_anon, false);
      assert.equal(meta.dept_anon, false);
      assert.equal(meta.exec_auth, true);
      assert.equal(meta.dept_auth, true);
      assert.equal(meta.exec_secdef, true);
      assert.equal(meta.dept_secdef, true);
      assert.equal(meta.exec_owner, 'postgres');
      assert.equal(meta.dept_owner, 'postgres');
      assert.ok(meta.exec_search_path.includes('search_path=""'), `Expected exact search_path="" in ${JSON.stringify(meta.exec_search_path)}`);
      assert.ok(meta.dept_search_path.includes('search_path=""'), `Expected exact search_path="" in ${JSON.stringify(meta.dept_search_path)}`);
      assert.equal(meta.exec_uses_current_or_session_user, false, 'get_analytics_executive_summary must not reference current_user or session_user');
      assert.equal(meta.dept_uses_current_or_session_user, false, 'get_analytics_department_workload must not reference current_user or session_user');

      // Legitimate service_role caller succeeds and sees active branches (A + B), excluding inactive C
      const svcSummary = pg.queryJson<ExecutiveSummaryResponse>(`
        begin;
        set local role service_role;
        select set_config('request.jwt.claims', '{"role":"service_role"}', true);
        select public.get_analytics_executive_summary(null::uuid, '${PERIOD_START}'::date, '${PERIOD_END}'::date)::text;
        rollback;
      `);
      assert.equal(svcSummary.summary.total_issued, 60);

      // Authenticated role spoofing service_role JWT claim must fail closed on both RPCs
      assert.throws(() => {
        pg.queryJson(`
          begin;
          set local role authenticated;
          select set_config('request.jwt.claims', '{"role":"service_role"}', true);
          select public.get_analytics_executive_summary(null::uuid, '${PERIOD_START}'::date, '${PERIOD_END}'::date)::text;
          rollback;
        `);
      }, /Authenticated active session is required/);

      assert.throws(() => {
        pg.queryJson(`
          begin;
          set local role authenticated;
          select set_config('request.jwt.claims', '{"role":"service_role"}', true);
          select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text
          from public.get_analytics_department_workload(null::uuid, '${PERIOD_START}'::date, '${PERIOD_END}'::date) t;
          rollback;
        `);
      }, /Authenticated active session is required/);
    });
  } finally {
    pg.stop();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test harness error:', err);
  process.exit(1);
});
