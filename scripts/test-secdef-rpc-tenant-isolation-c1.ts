/**
 * Local PostgreSQL verification suite for Wave 1.1 — Complete C-1 Remediation:
 * Tenant isolation & verified JWT/AAL1 authorization across ALL 13 remediated
 * SECURITY DEFINER RPCs in `20261215000100_fix_remaining_secdef_rpc_tenant_isolation.sql`:
 *
 *   Phase 05 Analytics & Export (6):
 *     1. public.get_analytics_branch_comparison
 *     2. public.get_analytics_counter_utilization
 *     3. public.get_analytics_ticket_lifecycle
 *     4. public.get_analytics_sequence_reset_activity
 *     5. public.get_analytics_sync_health_history
 *     6. public.admin_audit_report_export
 *   Phase 04 Live Monitoring & Audit Trail (7):
 *     7. public.get_executive_metrics
 *     8. public.get_branch_monitoring_cards
 *     9. public.get_department_monitoring
 *    10. public.get_counter_monitoring
 *    11. public.get_ticket_central_registry
 *    12. public.get_ticket_audit_trail
 *    13. public.get_counter_history
 *
 * Strictly local: spins up an ephemeral PostgreSQL 15 instance in os.tmpdir(),
 * replays real migrations, reproduces the pre-fix `current_user = 'postgres'`
 * bypass across all 13 RPCs, applies 20261215000100, and validates positive &
 * negative multi-branch isolation, AAL1 enforcement, JWT spoofing defense,
 * Super Admin / Head Office Auditor global access, and service_role access.
 *
 * ZERO remote Supabase calls. ZERO production SQL.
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

// Fixed deterministic fixture UUIDs
const BRANCH_A = '11111111-1111-4111-8111-111111111111'; // active
const BRANCH_B = '22222222-2222-4222-8222-222222222222'; // active
const BRANCH_C = '33333333-3333-4333-8333-333333333333'; // inactive

const DEPT_A = 'aaaa1111-1111-4111-8111-111111111111';
const DEPT_B = 'bbbb2222-2222-4222-8222-222222222222';
const DEPT_C = 'cccc3333-3333-4333-8333-333333333333';

const COUNTER_A = 'c0011111-1111-4111-8111-111111111111';
const COUNTER_B = 'c0022222-2222-4222-8222-222222222222';
const COUNTER_C = 'c0033333-3333-4333-8333-333333333333';

const TICKET_A = '71011111-1111-4111-8111-111111111111';
const TICKET_B = '71022222-2222-4222-8222-222222222222';
const TICKET_C = '71033333-3333-4333-8333-333333333333';

const INST_A = '11110000-0000-4000-8000-000000000001';
const INST_B = '22220000-0000-4000-8000-000000000002';
const INST_C = '33330000-0000-4000-8000-000000000003';

const USER_SUPER_ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const USER_AUDITOR = 'aaaaaaaa-0000-4000-8000-000000000011';
const USER_MANAGER_A = 'aaaaaaaa-0000-4000-8000-000000000002';
const USER_OPERATOR_A = 'aaaaaaaa-0000-4000-8000-000000000003';
const USER_UNASSIGNED = 'aaaaaaaa-0000-4000-8000-000000000004';
const USER_DISABLED_PROFILE = 'aaaaaaaa-0000-4000-8000-000000000005';

function asAuthenticated(
  userId: string,
  querySql: string,
  options: { aal?: string | null; roleClaim?: string; commit?: boolean } = {},
): string {
  const claimsObj: Record<string, unknown> = {
    sub: userId,
    role: options.roleClaim ?? 'authenticated',
  };
  if (options.aal !== null) {
    claimsObj.aal = options.aal ?? 'aal1';
  }
  const claims = JSON.stringify(claimsObj);
  return `
    begin;
    set local role authenticated;
    select set_config('request.jwt.claims', '${claims}', true);
    ${querySql}
    ${options.commit ? 'commit;' : 'rollback;'}
  `;
}

function asServiceRole(querySql: string, commit = false): string {
  return `
    begin;
    set local role service_role;
    select set_config('request.jwt.claims', '{"role":"service_role"}', true);
    ${querySql}
    ${commit ? 'commit;' : 'rollback;'}
  `;
}

function asSpoofedServiceRole(querySql: string): string {
  return `
    begin;
    set local role authenticated;
    select set_config('request.jwt.claims', '{"role":"service_role"}', true);
    ${querySql}
    rollback;
  `;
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

function seedThreeBranchFixture(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    -- Users (profiles auto-created by handle_new_user trigger)
    insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
      ('${USER_SUPER_ADMIN}', 'super@qms.local', now(), '{"display_name":"Super Admin"}'),
      ('${USER_AUDITOR}', 'auditor@qms.local', now(), '{"display_name":"HO Auditor"}'),
      ('${USER_MANAGER_A}', 'mgr.a@qms.local', now(), '{"display_name":"Branch A Manager"}'),
      ('${USER_OPERATOR_A}', 'op.a@qms.local', now(), '{"display_name":"Branch A Operator"}'),
      ('${USER_UNASSIGNED}', 'none@qms.local', now(), '{"display_name":"Unassigned User"}'),
      ('${USER_DISABLED_PROFILE}', 'disabled@qms.local', now(), '{"display_name":"Disabled User"}');

    update public.profiles set is_active = false where id = '${USER_DISABLED_PROFILE}';

    -- Branches (A active, B active, C inactive)
    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_A}', 'BR_A', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_B}', 'BR_B', 'Branch Beta', 'active', 'Asia/Karachi'),
      ('${BRANCH_C}', 'BR_C', 'Branch Gamma Archived', 'inactive', 'Asia/Karachi');

    -- Global roles & branch memberships
    insert into public.global_user_roles (user_id, role) values
      ('${USER_SUPER_ADMIN}', 'super_admin'),
      ('${USER_AUDITOR}', 'head_office_auditor');

    insert into public.branch_memberships (user_id, branch_id, role, is_active) values
      ('${USER_MANAGER_A}', '${BRANCH_A}', 'branch_manager', true),
      ('${USER_MANAGER_A}', '${BRANCH_B}', 'branch_manager', false), -- revoked/inactive membership on B
      ('${USER_MANAGER_A}', '${BRANCH_C}', 'branch_manager', true),  -- active membership on INACTIVE branch C
      ('${USER_OPERATOR_A}', '${BRANCH_A}', 'branch_operator', true),
      ('${USER_DISABLED_PROFILE}', '${BRANCH_A}', 'branch_manager', true);

    -- Departments
    insert into public.branch_departments (branch_id, department_id, name, code, prefix, active) values
      ('${BRANCH_A}', '${DEPT_A}', 'Alpha OPD', 'OPDA', 'A', true),
      ('${BRANCH_B}', '${DEPT_B}', 'Beta Lab', 'LABB', 'B', true),
      ('${BRANCH_C}', '${DEPT_C}', 'Gamma Old', 'OLDC', 'C', true);

    -- Installations (trigger syncs branch_installation_telemetry)
    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash,
      last_heartbeat_at, last_ingested_at, last_ip_address
    ) values
      ('${INST_A}', '${BRANCH_A}', 'inst-alpha', 'Alpha Server', 'active', 'inst_live_aa', repeat('a', 64), now(), now(), '10.10.1.1'),
      ('${INST_B}', '${BRANCH_B}', 'inst-beta', 'Beta Server', 'active', 'inst_live_bb', repeat('b', 64), now(), now(), '10.20.2.2'),
      ('${INST_C}', '${BRANCH_C}', 'inst-gamma', 'Gamma Server', 'active', 'inst_live_cc', repeat('c', 64), now(), now(), '10.30.3.3');

    -- Counters
    insert into public.branch_current_counters (
      branch_id, counter_id, counter_number, counter_name, department_id, operator_username, status, last_seen_at
    ) values
      ('${BRANCH_A}', '${COUNTER_A}', 1, 'Alpha Counter 1', '${DEPT_A}', 'alpha_op', 'online', now()),
      ('${BRANCH_B}', '${COUNTER_B}', 1, 'Beta Counter 1', '${DEPT_B}', 'beta_op', 'serving', now()),
      ('${BRANCH_C}', '${COUNTER_C}', 1, 'Gamma Counter 1', '${DEPT_C}', 'gamma_op', 'online', now());

    -- Tickets (issued today in Asia/Karachi so both live & historical RPCs see them)
    insert into public.branch_current_tickets (
      branch_id, ticket_id, ticket_number, department_id, counter_id, status,
      issued_at, called_at, served_at, completed_at
    ) values
      ('${BRANCH_A}', '${TICKET_A}', 'A-101', '${DEPT_A}', '${COUNTER_A}', 'completed',
        now() - interval '10 minutes', now() - interval '8 minutes', now() - interval '7 minutes', now() - interval '2 minutes'),
      ('${BRANCH_A}', gen_random_uuid(), 'A-102', '${DEPT_A}', null, 'waiting',
        now() - interval '3 minutes', null, null, null),
      ('${BRANCH_B}', '${TICKET_B}', 'B-201', '${DEPT_B}', '${COUNTER_B}', 'completed',
        now() - interval '30 minutes', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '4 minutes'),
      ('${BRANCH_B}', gen_random_uuid(), 'B-202', '${DEPT_B}', '${COUNTER_B}', 'serving',
        now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '3 minutes', null),
      ('${BRANCH_B}', gen_random_uuid(), 'B-203', '${DEPT_B}', null, 'waiting',
        now() - interval '2 minutes', null, null, null),
      ('${BRANCH_C}', '${TICKET_C}', 'C-301', '${DEPT_C}', '${COUNTER_C}', 'completed',
        now() - interval '40 minutes', now() - interval '15 minutes', now() - interval '14 minutes', now() - interval '5 minutes');

    -- Daily Summaries (today in Asia/Karachi)
    insert into public.branch_daily_summaries (
      branch_id, summary_date,
      total_tickets_issued, total_tickets_called, total_tickets_served,
      total_tickets_completed, total_tickets_skipped, total_tickets_held,
      total_wait_duration_seconds, total_service_duration_seconds,
      avg_wait_duration_seconds, avg_service_duration_seconds, last_event_at
    ) values
      ('${BRANCH_A}', (now() at time zone 'Asia/Karachi')::date, 10, 8, 6, 5, 1, 0, 600, 1500, 120, 300, now()),
      ('${BRANCH_B}', (now() at time zone 'Asia/Karachi')::date, 50, 40, 35, 30, 5, 2, 9000, 6000, 300, 200, now()),
      ('${BRANCH_C}', (now() at time zone 'Asia/Karachi')::date, 100, 80, 70, 60, 10, 5, 18000, 12000, 300, 200, now());

    -- Ingested Events: ticket audit trails, counter histories, and sequence resets across A, B, C
    insert into public.ingested_events (
      branch_id, installation_id, event_id, event_type, aggregate_type,
      aggregate_id, aggregate_sequence, occurred_at, actor, payload, metadata
    ) values
      -- Ticket audit trail events
      ('${BRANCH_A}', '${INST_A}', gen_random_uuid(), 'ticket.created', 'ticket', '${TICKET_A}', 1,
        now() - interval '10 minutes', '{"username":"kiosk_a","type":"kiosk"}'::jsonb, '{"ticket_number":"A-101"}'::jsonb, '{"client_ip":"10.10.1.1"}'::jsonb),
      ('${BRANCH_B}', '${INST_B}', gen_random_uuid(), 'ticket.created', 'ticket', '${TICKET_B}', 1,
        now() - interval '30 minutes', '{"username":"kiosk_b","type":"kiosk"}'::jsonb, '{"ticket_number":"B-201"}'::jsonb, '{"client_ip":"10.20.2.2"}'::jsonb),
      ('${BRANCH_C}', '${INST_C}', gen_random_uuid(), 'ticket.created', 'ticket', '${TICKET_C}', 1,
        now() - interval '40 minutes', '{"username":"kiosk_c","type":"kiosk"}'::jsonb, '{"ticket_number":"C-301"}'::jsonb, '{"client_ip":"10.30.3.3"}'::jsonb),
      -- Counter history events
      ('${BRANCH_A}', '${INST_A}', gen_random_uuid(), 'counter.status_changed', 'counter', '${COUNTER_A}', 1,
        now() - interval '5 minutes', '{"username":"alpha_op","type":"operator"}'::jsonb, '{"status":"online"}'::jsonb, '{}'::jsonb),
      ('${BRANCH_B}', '${INST_B}', gen_random_uuid(), 'counter.status_changed', 'counter', '${COUNTER_B}', 1,
        now() - interval '5 minutes', '{"username":"beta_op","type":"operator"}'::jsonb, '{"status":"serving"}'::jsonb, '{}'::jsonb),
      ('${BRANCH_C}', '${INST_C}', gen_random_uuid(), 'counter.status_changed', 'counter', '${COUNTER_C}', 1,
        now() - interval '5 minutes', '{"username":"gamma_op","type":"operator"}'::jsonb, '{"status":"online"}'::jsonb, '{}'::jsonb),
      -- Sequence reset events
      ('${BRANCH_A}', '${INST_A}', gen_random_uuid(), 'sequence.reset', 'sequence_reset', gen_random_uuid(), 1,
        now() - interval '1 hour', '{"username":"admin_a","type":"admin"}'::jsonb, '{"reset_reason":"Alpha daily reset","previous_sequence":"10","new_sequence":"0"}'::jsonb, '{"client_ip":"10.10.1.1"}'::jsonb),
      ('${BRANCH_B}', '${INST_B}', gen_random_uuid(), 'sequence.global_reset', 'sequence_reset', gen_random_uuid(), 1,
        now() - interval '1 hour', '{"username":"admin_b","type":"admin"}'::jsonb, '{"reset_reason":"Beta global reset","previous_sequence":"50","new_sequence":"0"}'::jsonb, '{"client_ip":"10.20.2.2"}'::jsonb),
      ('${BRANCH_C}', '${INST_C}', gen_random_uuid(), 'sequence.reset', 'sequence_reset', gen_random_uuid(), 1,
        now() - interval '1 hour', '{"username":"admin_c","type":"admin"}'::jsonb, '{"reset_reason":"Gamma archived reset","previous_sequence":"100","new_sequence":"0"}'::jsonb, '{"client_ip":"10.30.3.3"}'::jsonb);
  `);
}

async function main() {
  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_c1_wave11_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  console.log('\n===========================================================================');
  console.log('QMS HEAD OFFICE PORTAL — WAVE 1.1 COMPLETE C-1 TENANT ISOLATION TEST SUITE');
  console.log('===========================================================================\n');

  try {
    pg.start();
    bootstrapSupabaseShims(pg);

    // Replay real migration chain up to Wave 1.1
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
      '20261208000100_exclude_inactive_branches_from_operational_rpcs.sql',
      '20261213000100_enable_password_only_auth.sql',
      '20261214000100_fix_analytics_rpc_tenant_isolation.sql',
    ]) {
      pg.execFile(join(MIGRATIONS_DIR, file));
    }

    pg.execSql(`
      delete from public.branch_department_daily_summaries where branch_id = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
      delete from public.branch_departments where branch_id = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
      delete from public.branches where id = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
    `);

    seedThreeBranchFixture(pg);

    // -----------------------------------------------------------------------
    // 0. Pre-fix vulnerability reproduction: prove `current_user = 'postgres'`
    //    leaked cross-branch data across the 13 RPCs BEFORE applying 20261215000100
    // -----------------------------------------------------------------------
    await runTest('0. Pre-fix baseline reproduces current_user SECURITY DEFINER bypass across Phase 04 & 05 RPCs', () => {
      const preComp = pg.queryJson<Array<{ branch_id: string }>>(
        asAuthenticated(
          USER_MANAGER_A,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_branch_comparison() t;`,
        ),
      );
      assert.equal(preComp.length, 3, 'Pre-fix leaked Branch B and inactive Branch C to Branch A manager');

      const preCards = pg.queryJson<Array<{ branch_id: string }>>(
        asAuthenticated(
          USER_UNASSIGNED,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_branch_monitoring_cards() t;`,
        ),
      );
      assert.equal(preCards.length, 2, 'Pre-fix leaked active branches to unassigned user');

      const preTrailB = pg.queryJson<Array<{ event_id: string }>>(
        asAuthenticated(
          USER_MANAGER_A,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${TICKET_B}'::uuid) t;`,
        ),
      );
      assert.equal(preTrailB.length, 1, 'Pre-fix leaked Branch B ticket audit trail to Branch A manager');
    });

    // -----------------------------------------------------------------------
    // Apply Wave 1.1 remediation migration
    // -----------------------------------------------------------------------
    pg.execFile(join(MIGRATIONS_DIR, '20261215000100_fix_remaining_secdef_rpc_tenant_isolation.sql'));

    // -----------------------------------------------------------------------
    // 1. get_analytics_branch_comparison
    // -----------------------------------------------------------------------
    await runTest('1. get_analytics_branch_comparison isolates Branch A users, blocks unassigned, preserves super_admin & service_role', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; total_issued: number }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_branch_comparison() t;`,
          ),
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].branch_id, BRANCH_A);
        assert.equal(rows[0].total_issued, 10);
      }

      const unassigned = pg.queryJson<unknown[]>(
        asAuthenticated(
          USER_UNASSIGNED,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_branch_comparison() t;`,
        ),
      );
      assert.equal(unassigned.length, 0);

      for (const querySql of [
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_branch_comparison() t;`,
        ),
        asAuthenticated(
          USER_AUDITOR,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_branch_comparison() t;`,
        ),
        asServiceRole(
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_branch_comparison() t;`,
        ),
      ]) {
        const rows = pg.queryJson<Array<{ branch_id: string }>>(querySql);
        assert.deepEqual(rows.map((r) => r.branch_id).sort(), [BRANCH_A, BRANCH_B]);
      }
    });

    // -----------------------------------------------------------------------
    // 2. get_analytics_counter_utilization
    // -----------------------------------------------------------------------
    await runTest('2. get_analytics_counter_utilization enforces tenant isolation on NULL, unauthorized Branch B, and inactive Branch C', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const nullRows = pg.queryJson<Array<{ branch_id: string; counter_id: string; tickets_served: number }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_counter_utilization(null) t;`,
          ),
        );
        assert.equal(nullRows.length, 1);
        assert.equal(nullRows[0].branch_id, BRANCH_A);
        assert.equal(nullRows[0].counter_id, COUNTER_A);
        assert.equal(nullRows[0].tickets_served, 1);

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const forbiddenRows = pg.queryJson<unknown[]>(
            asAuthenticated(
              uid,
              `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_counter_utilization('${forbidden}'::uuid) t;`,
            ),
          );
          assert.equal(forbiddenRows.length, 0);
        }
      }

      const unassigned = pg.queryJson<unknown[]>(
        asAuthenticated(
          USER_UNASSIGNED,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_counter_utilization(null) t;`,
        ),
      );
      assert.equal(unassigned.length, 0);

      const superRows = pg.queryJson<Array<{ branch_id: string }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_counter_utilization(null) t;`,
        ),
      );
      assert.deepEqual(superRows.map((r) => r.branch_id).sort(), [BRANCH_A, BRANCH_B]);
    });

    // -----------------------------------------------------------------------
    // 3. get_analytics_ticket_lifecycle
    // -----------------------------------------------------------------------
    await runTest('3. get_analytics_ticket_lifecycle scopes rows AND total_records metadata strictly per tenant', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; total_records: number }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_ticket_lifecycle(null) t;`,
          ),
        );
        assert.equal(rows.length, 2);
        assert.ok(rows.every((r) => r.branch_id === BRANCH_A));
        assert.equal(rows[0].total_records, 2, 'total_records must NOT leak Branch B/C ticket counts');

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const forbiddenRows = pg.queryJson<unknown[]>(
            asAuthenticated(
              uid,
              `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_ticket_lifecycle('${forbidden}'::uuid) t;`,
            ),
          );
          assert.equal(forbiddenRows.length, 0);
        }
      }

      const superRows = pg.queryJson<Array<{ branch_id: string; total_records: number }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_ticket_lifecycle(null) t;`,
        ),
      );
      assert.equal(superRows.length, 5, '2 (A) + 3 (B), excluding inactive Branch C');
      assert.equal(superRows[0].total_records, 5);
      assert.ok(superRows.every((r) => r.branch_id !== BRANCH_C));
    });

    // -----------------------------------------------------------------------
    // 4. get_analytics_sequence_reset_activity
    // -----------------------------------------------------------------------
    await runTest('4. get_analytics_sequence_reset_activity scopes reset events, IPs, and total_records strictly per tenant', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; client_ip: string; total_records: number }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sequence_reset_activity(null) t;`,
          ),
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].branch_id, BRANCH_A);
        assert.equal(rows[0].client_ip, '10.10.1.1');
        assert.equal(rows[0].total_records, 1);

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const forbiddenRows = pg.queryJson<unknown[]>(
            asAuthenticated(
              uid,
              `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sequence_reset_activity('${forbidden}'::uuid) t;`,
            ),
          );
          assert.equal(forbiddenRows.length, 0);
        }
      }

      const superRows = pg.queryJson<Array<{ branch_id: string; total_records: number }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sequence_reset_activity(null) t;`,
        ),
      );
      assert.deepEqual(superRows.map((r) => r.branch_id).sort(), [BRANCH_A, BRANCH_B]);
      assert.equal(superRows[0].total_records, 2);
    });

    // -----------------------------------------------------------------------
    // 5. get_analytics_sync_health_history
    // -----------------------------------------------------------------------
    await runTest('5. get_analytics_sync_health_history isolates installation IPs and event counts per tenant', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; last_ip_address: string; events_ingested_period: number }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sync_health_history(null) t;`,
          ),
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].branch_id, BRANCH_A);
        assert.equal(rows[0].last_ip_address, '10.10.1.1');
        assert.equal(rows[0].events_ingested_period, 3);

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const forbiddenRows = pg.queryJson<unknown[]>(
            asAuthenticated(
              uid,
              `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sync_health_history('${forbidden}'::uuid) t;`,
            ),
          );
          assert.equal(forbiddenRows.length, 0);
        }
      }

      const superRows = pg.queryJson<Array<{ branch_id: string }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sync_health_history(null) t;`,
        ),
      );
      assert.deepEqual(superRows.map((r) => r.branch_id).sort(), [BRANCH_A, BRANCH_B]);
    });

    // -----------------------------------------------------------------------
    // 6. admin_audit_report_export
    // -----------------------------------------------------------------------
    await runTest('6. admin_audit_report_export blocks cross-branch & unassigned export spoofing, preserves authorized & service_role exports', () => {
      // Branch A manager CANNOT forge audit logs for Branch B or inactive Branch C
      for (const forbidden of [BRANCH_B, BRANCH_C]) {
        assert.throws(() => {
          pg.queryJson(
            asAuthenticated(
              USER_MANAGER_A,
              `select public.admin_audit_report_export('ticket_lifecycle', 'csv', '${forbidden}'::uuid, '2026-12-01..15', 10)::text;`,
            ),
          );
        }, /Permission denied: Not authorized to audit report export for this branch/);
      }

      // Unassigned user CANNOT audit exports with NULL or any branch_id
      assert.throws(() => {
        pg.queryJson(
          asAuthenticated(
            USER_UNASSIGNED,
            `select public.admin_audit_report_export('executive', 'csv', null::uuid, '2026-12-01..15', 1)::text;`,
          ),
        );
      }, /Permission denied: Not authorized to export reports/);

      assert.throws(() => {
        pg.queryJson(
          asAuthenticated(
            USER_UNASSIGNED,
            `select public.admin_audit_report_export('executive', 'csv', '${BRANCH_A}'::uuid, '2026-12-01..15', 1)::text;`,
          ),
        );
      }, /Permission denied: Not authorized to audit report export for this branch/);

      // Branch A manager CAN audit export for Branch A, AND NULL auto-scopes to single branch A
      const mgrExplicit = pg.queryJson<{ success: boolean; audit_id: string }>(
        asAuthenticated(
          USER_MANAGER_A,
          `select public.admin_audit_report_export('ticket_lifecycle', 'csv', '${BRANCH_A}'::uuid, '2026-12-15', 2)::text;`,
          { commit: true },
        ),
      );
      assert.equal(mgrExplicit.success, true);

      const mgrNull = pg.queryJson<{ success: boolean; audit_id: string }>(
        asAuthenticated(
          USER_MANAGER_A,
          `select public.admin_audit_report_export('executive', 'pdf', null::uuid, '2026-12-15', 1)::text;`,
          { commit: true },
        ),
      );
      assert.equal(mgrNull.success, true);

      // Super Admin CAN export org-wide (null) and specific Branch B
      const superOrg = pg.queryJson<{ success: boolean; audit_id: string }>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_audit_report_export('branch_comparison', 'json', null::uuid, '2026-12-15', 2)::text;`,
          { commit: true },
        ),
      );
      assert.equal(superOrg.success, true);

      // service_role CAN export with actor_type = 'system' and actor_user_id = null
      const svcExport = pg.queryJson<{ success: boolean; audit_id: string }>(
        asServiceRole(
          `select public.admin_audit_report_export('scheduled_digest', 'csv', null::uuid, '2026-12-15', 5)::text;`,
          true,
        ),
      );
      assert.equal(svcExport.success, true);

      const auditRows = pg.queryJson<
        Array<{ id: string; branch_id: string | null; actor_user_id: string | null; actor_type: string }>
      >(`
        select coalesce(jsonb_agg(jsonb_build_object(
          'id', id, 'branch_id', branch_id, 'actor_user_id', actor_user_id, 'actor_type', actor_type
        )), '[]'::jsonb)::text
        from public.audit_logs
        where id in ('${mgrExplicit.audit_id}', '${mgrNull.audit_id}', '${superOrg.audit_id}', '${svcExport.audit_id}');
      `);
      const byId = new Map(auditRows.map((r) => [r.id, r]));
      assert.equal(byId.get(mgrExplicit.audit_id)?.branch_id, BRANCH_A);
      assert.equal(byId.get(mgrExplicit.audit_id)?.actor_user_id, USER_MANAGER_A);
      assert.equal(byId.get(mgrNull.audit_id)?.branch_id, BRANCH_A, 'Single-branch NULL export must stamp branch_id = BRANCH_A');
      assert.equal(byId.get(superOrg.audit_id)?.branch_id, null);
      assert.equal(byId.get(superOrg.audit_id)?.actor_user_id, USER_SUPER_ADMIN);
      assert.equal(byId.get(svcExport.audit_id)?.actor_type, 'system');
      assert.equal(byId.get(svcExport.audit_id)?.actor_user_id, null);
    });

    // -----------------------------------------------------------------------
    // 7. get_executive_metrics
    // -----------------------------------------------------------------------
    await runTest('7. get_executive_metrics isolates live KPIs per tenant and excludes inactive Branch C', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const res = pg.queryJson<{
          total_branches: number;
          connected_branches: number;
          active_tickets: number;
          active_counters: number;
          completed_today: number;
        }>(
          asAuthenticated(uid, `select public.get_executive_metrics(null, null)::text;`),
        );
        assert.equal(res.total_branches, 1);
        assert.equal(res.connected_branches, 1);
        assert.equal(res.active_tickets, 1, 'Only A-102 waiting (not B-202/B-203)');
        assert.equal(res.active_counters, 1);
        assert.equal(res.completed_today, 5, 'Branch A summary only (not B=30 or C=60)');

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const fRes = pg.queryJson<{ total_branches: number; completed_today: number; active_counters: number }>(
            asAuthenticated(uid, `select public.get_executive_metrics('${forbidden}'::uuid, null)::text;`),
          );
          assert.equal(fRes.total_branches, 0);
          assert.equal(fRes.completed_today, 0);
          assert.equal(fRes.active_counters, 0);
        }
      }

      const unassigned = pg.queryJson<{ total_branches: number; completed_today: number }>(
        asAuthenticated(USER_UNASSIGNED, `select public.get_executive_metrics(null, null)::text;`),
      );
      assert.equal(unassigned.total_branches, 0);
      assert.equal(unassigned.completed_today, 0);

      const superRes = pg.queryJson<{ total_branches: number; active_tickets: number; completed_today: number }>(
        asAuthenticated(USER_SUPER_ADMIN, `select public.get_executive_metrics(null, null)::text;`),
      );
      assert.equal(superRes.total_branches, 2, 'Active A + B only, excluding inactive C');
      assert.equal(superRes.active_tickets, 3, 'A-102 + B-202 + B-203');
      assert.equal(superRes.completed_today, 35, '5 (A) + 30 (B)');
    });

    // -----------------------------------------------------------------------
    // 8. get_branch_monitoring_cards
    // -----------------------------------------------------------------------
    await runTest('8. get_branch_monitoring_cards returns ONLY authorized active branches', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; last_ip_address: string }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_branch_monitoring_cards() t;`,
          ),
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].branch_id, BRANCH_A);
        assert.equal(rows[0].last_ip_address, '10.10.1.1');
      }

      const unassigned = pg.queryJson<unknown[]>(
        asAuthenticated(
          USER_UNASSIGNED,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_branch_monitoring_cards() t;`,
        ),
      );
      assert.equal(unassigned.length, 0);

      const superRows = pg.queryJson<Array<{ branch_id: string }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_branch_monitoring_cards() t;`,
        ),
      );
      assert.deepEqual(superRows.map((r) => r.branch_id).sort(), [BRANCH_A, BRANCH_B]);
    });

    // -----------------------------------------------------------------------
    // 9. get_department_monitoring
    // -----------------------------------------------------------------------
    await runTest('9. get_department_monitoring enforces tenant isolation across NULL, Branch B, and inactive Branch C', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; department_id: string }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_department_monitoring(null, null) t;`,
          ),
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].branch_id, BRANCH_A);
        assert.equal(rows[0].department_id, DEPT_A);

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const fRows = pg.queryJson<unknown[]>(
            asAuthenticated(
              uid,
              `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_department_monitoring('${forbidden}'::uuid, null) t;`,
            ),
          );
          assert.equal(fRows.length, 0);
        }
      }

      const superRows = pg.queryJson<Array<{ branch_id: string }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_department_monitoring(null, null) t;`,
        ),
      );
      assert.deepEqual(superRows.map((r) => r.branch_id).sort(), [BRANCH_A, BRANCH_B]);
    });

    // -----------------------------------------------------------------------
    // 10. get_counter_monitoring
    // -----------------------------------------------------------------------
    await runTest('10. get_counter_monitoring enforces tenant isolation across NULL, Branch B, and inactive Branch C', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; operator_username: string }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_monitoring(null) t;`,
          ),
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].branch_id, BRANCH_A);
        assert.equal(rows[0].operator_username, 'alpha_op');

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const fRows = pg.queryJson<unknown[]>(
            asAuthenticated(
              uid,
              `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_monitoring('${forbidden}'::uuid) t;`,
            ),
          );
          assert.equal(fRows.length, 0);
        }
      }

      const superRows = pg.queryJson<Array<{ branch_id: string }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_monitoring(null) t;`,
        ),
      );
      assert.deepEqual(superRows.map((r) => r.branch_id).sort(), [BRANCH_A, BRANCH_B]);
    });

    // -----------------------------------------------------------------------
    // 11. get_ticket_central_registry
    // -----------------------------------------------------------------------
    await runTest('11. get_ticket_central_registry scopes ticket rows AND total_records per tenant', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const rows = pg.queryJson<Array<{ branch_id: string; total_records: number }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_central_registry(null) t;`,
          ),
        );
        assert.equal(rows.length, 2);
        assert.ok(rows.every((r) => r.branch_id === BRANCH_A));
        assert.equal(rows[0].total_records, 2);

        for (const forbidden of [BRANCH_B, BRANCH_C]) {
          const fRows = pg.queryJson<unknown[]>(
            asAuthenticated(
              uid,
              `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_central_registry('${forbidden}'::uuid) t;`,
            ),
          );
          assert.equal(fRows.length, 0);
        }
      }

      const superRows = pg.queryJson<Array<{ branch_id: string; total_records: number }>>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_central_registry(null) t;`,
        ),
      );
      assert.equal(superRows.length, 5);
      assert.equal(superRows[0].total_records, 5);
      assert.ok(superRows.every((r) => r.branch_id !== BRANCH_C));
    });

    // -----------------------------------------------------------------------
    // 12. get_ticket_audit_trail
    // -----------------------------------------------------------------------
    await runTest('12. get_ticket_audit_trail enforces branch authorization, aggregate_type isolation, and rejects cross-branch tickets', () => {
      // Branch A users can read Branch A ticket trail
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const okRows = pg.queryJson<Array<{ event_type: string }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${TICKET_A}'::uuid) t;`,
          ),
        );
        assert.equal(okRows.length, 1);
        assert.equal(okRows[0].event_type, 'ticket.created');

        // Cross-branch Branch B and inactive Branch C tickets MUST throw Permission denied
        for (const forbiddenTicket of [TICKET_B, TICKET_C]) {
          assert.throws(() => {
            pg.queryJson(
              asAuthenticated(
                uid,
                `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${forbiddenTicket}'::uuid) t;`,
              ),
            );
          }, /Permission denied: Not authorized to view audit trail for this branch/);
        }

        // Wrong aggregate_type (counter UUID passed to ticket audit trail) returns empty
        const wrongType = pg.queryJson<unknown[]>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${COUNTER_A}'::uuid) t;`,
          ),
        );
        assert.equal(wrongType.length, 0);
      }

      // Unassigned user denied on Branch A ticket
      assert.throws(() => {
        pg.queryJson(
          asAuthenticated(
            USER_UNASSIGNED,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${TICKET_A}'::uuid) t;`,
          ),
        );
      }, /Permission denied/);

      // Super Admin & service_role can read active Branch B ticket trail
      for (const sql of [
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${TICKET_B}'::uuid) t;`,
        ),
        asServiceRole(
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${TICKET_B}'::uuid) t;`,
        ),
      ]) {
        const rows = pg.queryJson<Array<{ event_type: string }>>(sql);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].event_type, 'ticket.created');
      }
    });

    // -----------------------------------------------------------------------
    // 13. get_counter_history
    // -----------------------------------------------------------------------
    await runTest('13. get_counter_history enforces branch authorization, aggregate_type isolation, and rejects cross-branch counters', () => {
      for (const uid of [USER_MANAGER_A, USER_OPERATOR_A]) {
        const okRows = pg.queryJson<Array<{ event_type: string }>>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_history('${COUNTER_A}'::uuid) t;`,
          ),
        );
        assert.equal(okRows.length, 1);
        assert.equal(okRows[0].event_type, 'counter.status_changed');

        for (const forbiddenCounter of [COUNTER_B, COUNTER_C]) {
          assert.throws(() => {
            pg.queryJson(
              asAuthenticated(
                uid,
                `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_history('${forbiddenCounter}'::uuid) t;`,
              ),
            );
          }, /Permission denied: Not authorized to view counter history for this branch/);
        }

        // Wrong aggregate_type (ticket UUID passed to counter history) returns empty
        const wrongType = pg.queryJson<unknown[]>(
          asAuthenticated(
            uid,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_history('${TICKET_A}'::uuid) t;`,
          ),
        );
        assert.equal(wrongType.length, 0);
      }

      // Unassigned user denied on Branch A counter
      assert.throws(() => {
        pg.queryJson(
          asAuthenticated(
            USER_UNASSIGNED,
            `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_history('${COUNTER_A}'::uuid) t;`,
          ),
        );
      }, /Permission denied/);

      // Super Admin & service_role can read active Branch B counter history
      for (const sql of [
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_history('${COUNTER_B}'::uuid) t;`,
        ),
        asServiceRole(
          `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_history('${COUNTER_B}'::uuid) t;`,
        ),
      ]) {
        const rows = pg.queryJson<Array<{ event_type: string }>>(sql);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].event_type, 'counter.status_changed');
      }
    });

    // -----------------------------------------------------------------------
    // 14. Fail-closed AAL1, inactive profile, and spoofed service_role JWT claim
    //     tests across ALL 13 RPCs
    // -----------------------------------------------------------------------
    await runTest('14. All 13 RPCs reject spoofed service_role JWT, missing AAL claim, and disabled profile accounts', () => {
      const invocations = [
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_branch_comparison() t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_counter_utilization(null) t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_ticket_lifecycle(null) t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sequence_reset_activity(null) t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_analytics_sync_health_history(null) t;`,
        `select public.admin_audit_report_export('executive', 'csv', null::uuid, 'today', 1)::text;`,
        `select public.get_executive_metrics(null, null)::text;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_branch_monitoring_cards() t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_department_monitoring(null, null) t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_monitoring(null) t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_central_registry(null) t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_ticket_audit_trail('${TICKET_A}'::uuid) t;`,
        `select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)::text from public.get_counter_history('${COUNTER_A}'::uuid) t;`,
      ];

      for (const inv of invocations) {
        // 1. Authenticated session spoofing {"role":"service_role"}
        assert.throws(() => pg.queryJson(asSpoofedServiceRole(inv)), /Authenticated active session is required/);

        // 2. Missing AAL claim (fail-closed password-only AAL1/AAL2 guard)
        assert.throws(
          () => pg.queryJson(asAuthenticated(USER_MANAGER_A, inv, { aal: null })),
          /Authenticated active session is required/,
        );

        // 3. Disabled profile account (p.is_active = false)
        assert.throws(
          () => pg.queryJson(asAuthenticated(USER_DISABLED_PROFILE, inv)),
          /Authenticated active session is required/,
        );
      }
    });

    // -----------------------------------------------------------------------
    // 15. Schema-wide catalog regression check: ZERO SECURITY DEFINER functions
    //     in public schema still use unsafe `current_user`
    // -----------------------------------------------------------------------
    await runTest('15. Schema-wide catalog assertion: ZERO public SECURITY DEFINER functions reference current_user', () => {
      const offenders = pg.queryJson<Array<{ proname: string; args: string }>>(`
        select coalesce(jsonb_agg(jsonb_build_object(
          'proname', p.proname,
          'args', pg_get_function_identity_arguments(p.oid)
        )), '[]'::jsonb)::text
        from pg_catalog.pg_proc p
        join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.prosecdef = true
          and p.prosrc ~* '\\mcurrent_user\\M';
      `);
      assert.deepEqual(
        offenders,
        [],
        `Found public SECURITY DEFINER functions still referencing current_user: ${JSON.stringify(offenders)}`,
      );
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
