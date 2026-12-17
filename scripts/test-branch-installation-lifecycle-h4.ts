/**
 * Local PostgreSQL + Edge Function Handler verification suite for
 * Wave 1.2 — Finding H-4: Branch Installation Lifecycle Security Remediation.
 *
 * Strictly local: spins up an ephemeral PostgreSQL 15+ instance in os.tmpdir(),
 * replays the real repository migration chain, reproduces the pre-fix H-4
 * vulnerability, applies `20261215000200_harden_branch_installation_lifecycle.sql`,
 * wires the real `branch-sync-ingest` and `branch-sync-watermarks` handlers,
 * and verifies positive and negative cases for:
 *   - Unauthorized roles (anon, auditor, branch_manager, branch_operator, unassigned)
 *   - Missing/invalid AAL claims while preserving password-only AAL1 auth
 *   - Inactive / unconfirmed / banned / deleted admin accounts
 *   - Suspension (`active -> suspended`) and legitimate reactivation (`suspended -> active`)
 *   - Atomic key rotation during reactivation & standalone rotation
 *   - Permanent revocation (`active|suspended -> revoked`), idempotency, and DB-level immutability
 *   - `admin_activate_branch_installation` & `admin_reactivate_branch_installation` rejection of revoked rows
 *   - Permanent key-reuse prevention across revoked and rotated-out credentials
 *   - RLS & telemetry consistency
 *
 * ZERO remote Supabase calls. ZERO production SQL. ZERO deployments.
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
  type IngestDbClient,
  type IngestInstallationRecord,
} from '../supabase/functions/branch-sync-ingest/handler.ts';
import {
  createBranchSyncWatermarksHandler,
  type WatermarkInstallationRecord,
  type WatermarksDbClient,
} from '../supabase/functions/branch-sync-watermarks/handler.ts';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];
const REPO_ROOT = resolve(import.meta.dirname, '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const H4_MIGRATION = '20261215000200_harden_branch_installation_lifecycle.sql';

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

  expectError(sql: string, expectedPattern: RegExp) {
    let caughtError = '';
    try {
      this.execSql(sql);
    } catch (err: unknown) {
      caughtError =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: unknown }).stderr ?? '')
          : err instanceof Error
          ? err.message
          : String(err);
    }
    assert.ok(caughtError.length > 0, `Expected SQL to fail matching ${expectedPattern}, but it succeeded.`);
    assert.match(
      caughtError,
      expectedPattern,
      `Expected error matching ${expectedPattern}, got:\n${caughtError}`,
    );
  }
}

// Deterministic fixture UUIDs
const BRANCH_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_B = '22222222-2222-4222-8222-222222222222';
const BRANCH_INACTIVE = '33333333-3333-4333-8333-333333333333';

const USER_SUPER_ADMIN = 'aaaa0001-0000-4000-8000-000000000001';
const USER_HO_ADMIN = 'aaaa0002-0000-4000-8000-000000000002';
const USER_AUDITOR = 'aaaa0003-0000-4000-8000-000000000003';
const USER_MANAGER_A = 'aaaa0004-0000-4000-8000-000000000004';
const USER_OPERATOR_A = 'aaaa0005-0000-4000-8000-000000000005';
const USER_UNASSIGNED = 'aaaa0006-0000-4000-8000-000000000006';
const USER_INACTIVE_ADMIN = 'aaaa0007-0000-4000-8000-000000000007';
const USER_UNCONFIRMED_ADMIN = 'aaaa0008-0000-4000-8000-000000000008';
const USER_BANNED_ADMIN = 'aaaa0009-0000-4000-8000-000000000009';
const USER_DELETED_ADMIN = 'aaaa0010-0000-4000-8000-000000000010';

const INST_ACTIVE_A = 'b0000001-0000-4000-8000-000000000001';
const INST_CONNECTED_B = 'b0000002-0000-4000-8000-000000000002';
const INST_LEGACY_REVOKED = 'b0000003-0000-4000-8000-000000000003';
const INST_INACTIVE_BRANCH_SUSP = 'b0000004-0000-4000-8000-000000000004';

const KEY_ACTIVE_A = 'inst_live_h4_alpha_active_0123456789abcdef0123456789abcdef';
const KEY_CONNECTED_B = 'inst_live_h4_beta_connected_fedcba9876543210fedcba9876543210';
const KEY_LEGACY_REVOKED = 'inst_live_h4_legacy_revoked_aaaabbbbccccddddeeeeffff11112222';
const KEY_INACTIVE_BRANCH_SUSP = 'inst_live_h4_inactive_susp_99998888777766665555444433332222';

function asAuthenticated(
  userId: string,
  sql: string,
  opts: { aal?: string | null; roleClaim?: string; commit?: boolean } = {},
): string {
  const claimsObj: Record<string, unknown> = {
    sub: userId,
    role: opts.roleClaim ?? 'authenticated',
  };
  if (opts.aal !== null) {
    claimsObj.aal = opts.aal ?? 'aal1';
  }
  const claims = JSON.stringify(claimsObj);
  return `
    begin;
    set local role authenticated;
    select set_config('request.jwt.claims', ${sqlLiteral(claims)}, true);
    ${sql}
    ${opts.commit ? 'commit;' : 'rollback;'}
  `;
}

function asAnon(sql: string): string {
  return `
    begin;
    set local role anon;
    select set_config('request.jwt.claims', '{"role":"anon"}', true);
    ${sql}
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

function seedFixtures(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    insert into auth.users (id, email, email_confirmed_at, deleted_at, banned_until, raw_user_meta_data) values
      ('${USER_SUPER_ADMIN}', 'super@qms.local', now(), null, null, '{"display_name":"Super Admin"}'),
      ('${USER_HO_ADMIN}', 'hoadmin@qms.local', now(), null, null, '{"display_name":"HO Admin"}'),
      ('${USER_AUDITOR}', 'auditor@qms.local', now(), null, null, '{"display_name":"HO Auditor"}'),
      ('${USER_MANAGER_A}', 'mgr.a@qms.local', now(), null, null, '{"display_name":"Branch A Manager"}'),
      ('${USER_OPERATOR_A}', 'op.a@qms.local', now(), null, null, '{"display_name":"Branch A Operator"}'),
      ('${USER_UNASSIGNED}', 'unassigned@qms.local', now(), null, null, '{"display_name":"Unassigned User"}'),
      ('${USER_INACTIVE_ADMIN}', 'inactive.admin@qms.local', now(), null, null, '{"display_name":"Inactive Admin"}'),
      ('${USER_UNCONFIRMED_ADMIN}', 'unconfirmed.admin@qms.local', null, null, null, '{"display_name":"Unconfirmed Admin"}'),
      ('${USER_BANNED_ADMIN}', 'banned.admin@qms.local', now(), null, now() + interval '1 day', '{"display_name":"Banned Admin"}'),
      ('${USER_DELETED_ADMIN}', 'deleted.admin@qms.local', now(), now() - interval '1 hour', null, '{"display_name":"Deleted Admin"}');

    update public.profiles set is_active = false where id = '${USER_INACTIVE_ADMIN}';

    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_A}', 'BR_A', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_B}', 'BR_B', 'Branch Beta', 'active', 'Asia/Karachi'),
      ('${BRANCH_INACTIVE}', 'BR_OLD', 'Branch Inactive', 'inactive', 'Asia/Karachi');

    insert into public.global_user_roles (user_id, role) values
      ('${USER_SUPER_ADMIN}', 'super_admin'),
      ('${USER_HO_ADMIN}', 'head_office_admin'),
      ('${USER_AUDITOR}', 'head_office_auditor'),
      ('${USER_INACTIVE_ADMIN}', 'super_admin'),
      ('${USER_UNCONFIRMED_ADMIN}', 'super_admin'),
      ('${USER_BANNED_ADMIN}', 'super_admin'),
      ('${USER_DELETED_ADMIN}', 'super_admin');

    insert into public.branch_memberships (user_id, branch_id, role, is_active) values
      ('${USER_MANAGER_A}', '${BRANCH_A}', 'branch_manager', true),
      ('${USER_OPERATOR_A}', '${BRANCH_A}', 'branch_operator', true);

    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash,
      revoked_at, revoked_by, revocation_reason
    ) values
      ('${INST_ACTIVE_A}', '${BRANCH_A}', 'h4-alpha-main', 'Alpha Main Server', 'active',
       '${KEY_ACTIVE_A.slice(0, 16)}', '${sha256Hex(KEY_ACTIVE_A)}', null, null, null),
      ('${INST_CONNECTED_B}', '${BRANCH_B}', 'h4-beta-main', 'Beta Connected Server', 'active',
       '${KEY_CONNECTED_B.slice(0, 16)}', '${sha256Hex(KEY_CONNECTED_B)}', null, null, null),
      ('${INST_LEGACY_REVOKED}', '${BRANCH_A}', 'h4-alpha-legacy-rev', 'Legacy Revoked Server', 'revoked',
       '${KEY_LEGACY_REVOKED.slice(0, 16)}', '${sha256Hex(KEY_LEGACY_REVOKED)}',
       now() - interval '2 days', '${USER_SUPER_ADMIN}', 'Pre-existing revoked device'),
      ('${INST_INACTIVE_BRANCH_SUSP}', '${BRANCH_INACTIVE}', 'h4-old-susp', 'Inactive Branch Server', 'suspended',
       '${KEY_INACTIVE_BRANCH_SUSP.slice(0, 16)}', '${sha256Hex(KEY_INACTIVE_BRANCH_SUSP)}', null, null, null);
  `);
}

function createPgBackedHandlers(pg: EphemeralLocalPostgres) {
  const findInstallation = async (apiKeyHash: string) => {
    return pg.queryJsonWithPgError<WatermarkInstallationRecord | null>(`
      begin;
      set local role service_role;
      select coalesce((
        select row_to_json(t)::text
        from (
          select id, branch_id, installation_code, display_name, status::text as status,
                 revoked_at, sync_protocol_version, sync_protocol_upgraded_at
          from public.branch_installations
          where api_key_hash = ${sqlLiteral(apiKeyHash)}
        ) t
      ), 'null');
      commit;
    `);
  };

  const ingestClient: IngestDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as IngestInstallationRecord | null, error: res.error };
    },
    async rpc(fn, args) {
      assert.ok(fn === 'ingest_branch_event_batch' || fn === 'record_branch_heartbeat', `Unexpected RPC ${fn}`);
      const instId = String(args.p_installation_id);
      const eventsJson = JSON.stringify(args.p_events ?? []);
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
            : `public.ingest_branch_event_batch(${sqlLiteral(instId)}::uuid, ${sqlLiteral(eventsJson)}::jsonb, ${clientIp}, ${proto})`};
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

  const watermarksClient: WatermarksDbClient = {
    findInstallationByKeyHash: findInstallation,
    async getWatermarks(installationId) {
      return pg.queryJsonWithPgError<Record<string, unknown>>(`
        begin;
        set local role service_role;
        do $$
        declare
          v_res jsonb;
        begin
          v_res := public.get_branch_sync_watermarks(${sqlLiteral(installationId)}::uuid);
          perform set_config('app.last_wm_result', v_res::text, true);
        exception when others then
          raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
        end;
        $$;
        select current_setting('app.last_wm_result');
        commit;
      `);
    },
  };

  return {
    ingestHandler: createBranchSyncIngestHandler({ createDbClient: () => ingestClient }),
    watermarksHandler: createBranchSyncWatermarksHandler({ createDbClient: () => watermarksClient }),
  };
}

function makeIngestReq(key: string, body: unknown = []): Request {
  return new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-ingest', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-branch-key': key,
    },
    body: JSON.stringify(body),
  });
}

function makeWatermarksReq(key: string): Request {
  return new Request('https://cqihgaxxpyrhuxbdldhw.supabase.co/functions/v1/branch-sync-watermarks', {
    method: 'GET',
    headers: {
      'x-branch-key': key,
    },
  });
}

async function main() {
  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_h4_lifecycle_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  console.log('\n=============================================================================');
  console.log(' QMS HEAD OFFICE PORTAL — WAVE 1.2 (H-4) INSTALLATION LIFECYCLE TEST SUITE');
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

    // Replay all migrations BEFORE H-4 so we can reproduce the pre-fix vulnerability first
    for (const file of migrationFiles) {
      if (skipEnvSpecific.has(file) || file >= H4_MIGRATION) continue;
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
    const { ingestHandler, watermarksHandler } = createPgBackedHandlers(pg);

    // -------------------------------------------------------------------------
    // TEST 0: Pre-fix H-4 vulnerability reproduction
    // -------------------------------------------------------------------------
    await runTest('0. Pre-fix baseline reproduces H-4: admin_activate_branch_installation resurrected revoked installation & missing suspend/reactivate RPCs', () => {
      const missingRpcCheck = pg.queryJson<{ has_suspend: boolean; has_reactivate: boolean }>(`
        select jsonb_build_object(
          'has_suspend', to_regprocedure('public.admin_suspend_branch_installation(uuid,text)') is not null,
          'has_reactivate', to_regprocedure('public.admin_reactivate_branch_installation(uuid,text,text)') is not null
        )::text;
      `);
      assert.equal(missingRpcCheck.has_suspend, false);
      assert.equal(missingRpcCheck.has_reactivate, false);

      // Inside a rolled-back transaction, prove old admin_activate_branch_installation wiped revoked_at and restored active status
      const resurrected = pg.queryJson<{ status: string; revoked_at: string | null }>(`
        ${asAuthenticated(
          USER_SUPER_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status, revoked_at
             from public.admin_activate_branch_installation('${INST_LEGACY_REVOKED}'::uuid)
           ) t;`,
          { commit: false },
        )}
      `);
      assert.equal(resurrected.status, 'active', 'Pre-fix RPC wrongly reactivated revoked installation');
      assert.equal(resurrected.revoked_at, null, 'Pre-fix RPC wrongly cleared revoked_at');
    });

    // -------------------------------------------------------------------------
    // Apply Wave 1.2 H-4 Migration
    // -------------------------------------------------------------------------
    pg.execFile(join(MIGRATIONS_DIR, H4_MIGRATION));

    // -------------------------------------------------------------------------
    // TEST 1: Catalog, ACLs, backfill, append-only key registry & password-only AAL1
    // -------------------------------------------------------------------------
    await runTest('1. H-4 migration enforces owner=postgres, SECURITY DEFINER, empty search_path, least-privilege ACLs, backfill & AAL1 preservation', async () => {
      const audit = pg.queryJson<{
        funcs: Array<{ name: string; owner: string; secdef: boolean; config: string[]; anon_exec: boolean; auth_exec: boolean }>;
        revoked_table_privs: { anon: boolean; auth: boolean; service: boolean };
        backfilled_legacy_hash: boolean;
        trigger_exec: { anon: boolean; auth: boolean };
      }>(`
        select jsonb_build_object(
          'funcs', (
            select jsonb_agg(jsonb_build_object(
              'name', p.proname,
              'owner', r.rolname,
              'secdef', p.prosecdef,
              'config', coalesce(p.proconfig, array[]::text[]),
              'anon_exec', has_function_privilege('anon', p.oid, 'EXECUTE'),
              'auth_exec', has_function_privilege('authenticated', p.oid, 'EXECUTE')
            ) order by p.proname)
            from pg_catalog.pg_proc p
            join pg_catalog.pg_namespace n on n.oid = p.pronamespace
            join pg_catalog.pg_roles r on r.oid = p.proowner
            where n.nspname = 'public'
              and p.proname in (
                'admin_register_branch_installation',
                'admin_rotate_installation_key',
                'admin_suspend_branch_installation',
                'admin_revoke_branch_installation',
                'admin_reactivate_branch_installation',
                'admin_activate_branch_installation',
                'admin_get_branch_installations'
              )
          ),
          'revoked_table_privs', jsonb_build_object(
            'anon', has_table_privilege('anon', 'private.revoked_branch_api_keys', 'SELECT'),
            'auth', has_table_privilege('authenticated', 'private.revoked_branch_api_keys', 'SELECT'),
            'service', has_table_privilege('service_role', 'private.revoked_branch_api_keys', 'DELETE')
          ),
          'backfilled_legacy_hash', exists (
            select 1 from private.revoked_branch_api_keys
            where api_key_hash = '${sha256Hex(KEY_LEGACY_REVOKED)}'
          ),
          'trigger_exec', jsonb_build_object(
            'anon', has_function_privilege('anon', 'public.sync_branch_installation_telemetry()', 'EXECUTE'),
            'auth', has_function_privilege('authenticated', 'public.sync_branch_installation_telemetry()', 'EXECUTE')
          )
        )::text;
      `);

      assert.equal(audit.funcs.length, 7);
      for (const fn of audit.funcs) {
        assert.equal(fn.owner, 'postgres', `${fn.name} must be owned by postgres`);
        assert.equal(fn.secdef, true, `${fn.name} must be SECURITY DEFINER`);
        assert.ok(
          fn.config.includes('search_path=""') || fn.config.includes('search_path='),
          `${fn.name} must pin empty search_path`,
        );
        assert.equal(fn.anon_exec, false, `${fn.name} must revoke anon EXECUTE`);
        assert.equal(fn.auth_exec, true, `${fn.name} must grant authenticated EXECUTE`);
      }

      assert.equal(audit.revoked_table_privs.anon, false);
      assert.equal(audit.revoked_table_privs.auth, false);
      assert.equal(audit.revoked_table_privs.service, false);
      assert.equal(audit.backfilled_legacy_hash, true, 'Existing revoked installation key must be backfilled');
      assert.equal(audit.trigger_exec.anon, false);
      assert.equal(audit.trigger_exec.auth, false);

      // private.revoked_branch_api_keys must reject UPDATE and DELETE
      pg.expectError(
        `delete from private.revoked_branch_api_keys where api_key_hash = '${sha256Hex(KEY_LEGACY_REVOKED)}';`,
        /strictly append-only/,
      );
      pg.expectError(
        `update private.revoked_branch_api_keys set reason = 'tampered' where api_key_hash = '${sha256Hex(KEY_LEGACY_REVOKED)}';`,
        /strictly append-only/,
      );

      // Existing connected Branch B installation continues working untouched
      const betaIngest = await ingestHandler(makeIngestReq(KEY_CONNECTED_B, []));
      assert.equal(betaIngest.status, 200);
      const betaWm = await watermarksHandler(makeWatermarksReq(KEY_CONNECTED_B));
      assert.equal(betaWm.status, 200);
    });

    // -------------------------------------------------------------------------
    // TEST 2: Unauthorized users (anon, auditor, manager, operator, unassigned, missing AAL)
    // -------------------------------------------------------------------------
    await runTest('2. Unauthorized users & missing/invalid AAL claims are denied across all lifecycle RPCs', () => {
      const dummyKey = 'inst_live_unauth_attempt_key_0123456789abcdef0123456789abcdef';

      // Anon denied at ACL level
      pg.expectError(
        asAnon(`select public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'anon');`),
        /permission denied/i,
      );
      pg.expectError(
        asAnon(`select public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid);`),
        /permission denied/i,
      );
      pg.expectError(
        asAnon(`select public.admin_activate_branch_installation('${INST_ACTIVE_A}'::uuid);`),
        /permission denied/i,
      );
      pg.expectError(
        asAnon(`select public.admin_revoke_branch_installation('${INST_ACTIVE_A}'::uuid, 'anon');`),
        /permission denied/i,
      );

      // Authenticated non-admin roles denied across all mutating lifecycle RPCs
      for (const uid of [USER_AUDITOR, USER_MANAGER_A, USER_OPERATOR_A, USER_UNASSIGNED]) {
        pg.expectError(
          asAuthenticated(uid, `select public.admin_register_branch_installation('${BRANCH_A}'::uuid, 'unauth-node', 'Unauth', '${dummyKey}');`),
          /Permission denied: Super Admin or Head Office Admin role required/,
        );
        pg.expectError(
          asAuthenticated(uid, `select public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'unauth');`),
          /Permission denied: Super Admin or Head Office Admin role required/,
        );
        pg.expectError(
          asAuthenticated(uid, `select public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid);`),
          /Permission denied: Super Admin or Head Office Admin role required/,
        );
        pg.expectError(
          asAuthenticated(uid, `select public.admin_activate_branch_installation('${INST_ACTIVE_A}'::uuid);`),
          /Permission denied: Super Admin or Head Office Admin role required/,
        );
        pg.expectError(
          asAuthenticated(uid, `select public.admin_rotate_installation_key('${INST_ACTIVE_A}'::uuid, '${dummyKey}');`),
          /Permission denied: Super Admin or Head Office Admin role required/,
        );
        pg.expectError(
          asAuthenticated(uid, `select public.admin_revoke_branch_installation('${INST_ACTIVE_A}'::uuid, 'unauth');`),
          /Permission denied: Super Admin or Head Office Admin role required/,
        );
      }

      // Missing or invalid AAL claim fails closed even for Super Admin
      for (const badAal of [null, 'aal0', 'none'] as Array<string | null>) {
        pg.expectError(
          asAuthenticated(
            USER_SUPER_ADMIN,
            `select public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'bad aal');`,
            { aal: badAal },
          ),
          /Authenticated active session is required/,
        );
        pg.expectError(
          asAuthenticated(
            USER_SUPER_ADMIN,
            `select public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid);`,
            { aal: badAal },
          ),
          /Authenticated active session is required/,
        );
      }

      // Direct UPDATE on branch_installations as authenticated (even super_admin) is denied
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `update public.branch_installations set status = 'suspended' where id = '${INST_ACTIVE_A}'::uuid;`,
        ),
        /permission denied/i,
      );
    });

    // -------------------------------------------------------------------------
    // TEST 3: Inactive, unconfirmed, banned, and deleted accounts denied
    // -------------------------------------------------------------------------
    await runTest('3. Inactive, unconfirmed, banned, and deleted admin accounts are rejected across all lifecycle RPCs & RLS', () => {
      const dummyKey = 'inst_live_inactive_admin_key_0123456789abcdef0123456789abcdef';

      for (const badUid of [
        USER_INACTIVE_ADMIN,
        USER_UNCONFIRMED_ADMIN,
        USER_BANNED_ADMIN,
        USER_DELETED_ADMIN,
      ]) {
        pg.expectError(
          asAuthenticated(badUid, `select public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'disabled');`),
          /Authenticated active session is required/,
        );
        pg.expectError(
          asAuthenticated(badUid, `select public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid);`),
          /Authenticated active session is required/,
        );
        pg.expectError(
          asAuthenticated(badUid, `select public.admin_activate_branch_installation('${INST_ACTIVE_A}'::uuid);`),
          /Authenticated active session is required/,
        );
        pg.expectError(
          asAuthenticated(badUid, `select public.admin_revoke_branch_installation('${INST_ACTIVE_A}'::uuid, 'disabled');`),
          /Authenticated active session is required/,
        );
        pg.expectError(
          asAuthenticated(badUid, `select public.admin_rotate_installation_key('${INST_ACTIVE_A}'::uuid, '${dummyKey}');`),
          /Authenticated active session is required/,
        );
        pg.expectError(
          asAuthenticated(badUid, `select public.admin_register_branch_installation('${BRANCH_A}'::uuid, 'dis-node', 'Disabled', '${dummyKey}');`),
          /Authenticated active session is required/,
        );

        // RLS SELECT on branch_installations returns 0 rows
        const visibleCount = pg.queryJson<{ cnt: number }>(
          asAuthenticated(badUid, `select jsonb_build_object('cnt', count(*))::text from public.branch_installations;`),
        );
        assert.equal(visibleCount.cnt, 0, `Blocked user ${badUid} must see 0 rows via RLS`);
      }
    });

    // -------------------------------------------------------------------------
    // TEST 4: Suspension & Legitimate Reactivation + Edge Function Enforcement
    // -------------------------------------------------------------------------
    await runTest('4. Suspension pauses ingestion/watermarks (403) and legitimate reactivation resumes (200) with audit logs & telemetry sync', async () => {
      // Initially active: both ingest and watermarks return 200
      assert.equal((await ingestHandler(makeIngestReq(KEY_ACTIVE_A, []))).status, 200);
      assert.equal((await watermarksHandler(makeWatermarksReq(KEY_ACTIVE_A))).status, 200);

      // Head Office Admin suspends INST_ACTIVE_A (password-only AAL1)
      const suspended = pg.queryJson<{
        status: string;
        suspended_at: string | null;
        suspended_by: string | null;
        suspension_reason: string | null;
      }>(
        asAuthenticated(
          USER_HO_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status, suspended_at, suspended_by, suspension_reason
             from public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'Scheduled maintenance window')
           ) t;`,
          { commit: true },
        ),
      );
      assert.equal(suspended.status, 'suspended');
      assert.ok(suspended.suspended_at, 'suspended_at must be recorded');
      assert.equal(suspended.suspended_by, USER_HO_ADMIN);
      assert.equal(suspended.suspension_reason, 'Scheduled maintenance window');

      // Telemetry table reflects suspended status
      const telemetrySusp = pg.queryJson<{ status: string }>(`
        select jsonb_build_object('status', status::text)::text
        from public.branch_installation_telemetry
        where installation_id = '${INST_ACTIVE_A}'::uuid;
      `);
      assert.equal(telemetrySusp.status, 'suspended');

      // Audit log written without secret exposure
      const suspAudit = pg.queryJson<{ cnt: number; action: string; reason: string; raw_leak: boolean }>(`
        select jsonb_build_object(
          'cnt', count(*),
          'action', max(action),
          'reason', max(metadata ->> 'reason'),
          'raw_leak', bool_or(metadata::text like '%${KEY_ACTIVE_A}%')
        )::text
        from public.audit_logs
        where resource_type = 'branch_installation'
          and resource_id = '${INST_ACTIVE_A}'
          and action = 'branch_installation.suspended';
      `);
      assert.equal(suspAudit.cnt, 1);
      assert.equal(suspAudit.reason, 'Scheduled maintenance window');
      assert.equal(suspAudit.raw_leak, false);

      // Double-suspend rejected
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'Repeat');`,
        ),
        /already suspended/,
      );

      // Edge functions & RPCs reject suspended installation with 403 / INSTALLATION_SUSPENDED
      const ingestSusp = await ingestHandler(makeIngestReq(KEY_ACTIVE_A, []));
      assert.equal(ingestSusp.status, 403);
      assert.equal((await ingestSusp.json()).code, 'INSTALLATION_SUSPENDED');

      const wmSusp = await watermarksHandler(makeWatermarksReq(KEY_ACTIVE_A));
      assert.equal(wmSusp.status, 403);
      assert.equal((await wmSusp.json()).code, 'INSTALLATION_SUSPENDED');

      // Inactive branch suspended installation CANNOT be reactivated
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_reactivate_branch_installation('${INST_INACTIVE_BRANCH_SUSP}'::uuid, 'Try inactive branch');`,
        ),
        /inactive branch/,
      );

      // Legitimate reactivation via admin_reactivate_branch_installation
      const reactivated = pg.queryJson<{
        status: string;
        suspended_at: string | null;
        suspended_by: string | null;
        suspension_reason: string | null;
      }>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status, suspended_at, suspended_by, suspension_reason
             from public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid, 'Maintenance complete')
           ) t;`,
          { commit: true },
        ),
      );
      assert.equal(reactivated.status, 'active');
      assert.equal(reactivated.suspended_at, null);
      assert.equal(reactivated.suspended_by, null);
      assert.equal(reactivated.suspension_reason, null);

      // Reactivating an already-active installation is rejected
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid);`,
        ),
        /Only suspended branch installations can be reactivated/,
      );
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_activate_branch_installation('${INST_ACTIVE_A}'::uuid);`,
        ),
        /Only suspended branch installations can be reactivated/,
      );

      // Telemetry and Edge Functions immediately allow active key again
      assert.equal((await ingestHandler(makeIngestReq(KEY_ACTIVE_A, []))).status, 200);
      assert.equal((await watermarksHandler(makeWatermarksReq(KEY_ACTIVE_A))).status, 200);

      // Also verify admin_activate_branch_installation works legitimately ONLY on suspended installations
      pg.execSql(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'Pause #2');`,
          { commit: true },
        ),
      );
      const viaActivate = pg.queryJson<{ status: string }>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status
             from public.admin_activate_branch_installation('${INST_ACTIVE_A}'::uuid)
           ) t;`,
          { commit: true },
        ),
      );
      assert.equal(viaActivate.status, 'active');

      // Audit logs recorded both reactivations
      const reactAudit = pg.queryJson<{ cnt: number }>(`
        select jsonb_build_object('cnt', count(*))::text
        from public.audit_logs
        where resource_type = 'branch_installation'
          and resource_id = '${INST_ACTIVE_A}'
          and action = 'branch_installation.reactivated';
      `);
      assert.equal(reactAudit.cnt, 2);
    });

    // -------------------------------------------------------------------------
    // TEST 5: Atomic key rotation during reactivation & standalone rotation + old key permanence
    // -------------------------------------------------------------------------
    await runTest('5. Key rotation (standalone & during reactivation) permanently retires old keys and blocks key reuse', async () => {
      const rotatedKey1 = 'inst_live_h4_rotated_key_one_11112222333344445555666677778888';
      const rotatedKey2 = 'inst_live_h4_rotated_key_two_88887777666655554444333322221111';

      // Suspend INST_ACTIVE_A then reactivate with atomic key rotation (KEY_ACTIVE_A -> rotatedKey1)
      pg.execSql(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_suspend_branch_installation('${INST_ACTIVE_A}'::uuid, 'Rotate on resume');`,
          { commit: true },
        ),
      );

      // Rotating to identical current key must fail
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid, 'Same key', '${KEY_ACTIVE_A}');`,
        ),
        /must differ from the current API key/,
      );

      // Reactivate + rotate atomically
      const reactRotated = pg.queryJson<{ status: string; api_key_prefix: string }>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status, api_key_prefix
             from public.admin_reactivate_branch_installation('${INST_ACTIVE_A}'::uuid, 'Rotated resume', '${rotatedKey1}')
           ) t;`,
          { commit: true },
        ),
      );
      assert.equal(reactRotated.status, 'active');
      assert.equal(reactRotated.api_key_prefix, rotatedKey1.slice(0, 16));

      // Old key KEY_ACTIVE_A is immediately rejected (401) and permanently burned
      assert.equal((await ingestHandler(makeIngestReq(KEY_ACTIVE_A, []))).status, 401);
      assert.equal((await watermarksHandler(makeWatermarksReq(KEY_ACTIVE_A))).status, 401);
      // New key rotatedKey1 succeeds (200)
      assert.equal((await ingestHandler(makeIngestReq(rotatedKey1, []))).status, 200);
      assert.equal((await watermarksHandler(makeWatermarksReq(rotatedKey1))).status, 200);

      // Attempting to reuse retired KEY_ACTIVE_A in register or rotate MUST fail
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_register_branch_installation('${BRANCH_A}'::uuid, 'reuse-old-key', 'Reuse Old Key', '${KEY_ACTIVE_A}');`,
        ),
        /previously revoked or retired and cannot be reused/,
      );
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_rotate_installation_key('${INST_ACTIVE_A}'::uuid, '${KEY_ACTIVE_A}');`,
        ),
        /previously revoked or retired and cannot be reused/,
      );

      // Standalone rotation rotatedKey1 -> rotatedKey2 also permanently retires rotatedKey1
      pg.execSql(
        asAuthenticated(
          USER_HO_ADMIN,
          `select public.admin_rotate_installation_key('${INST_ACTIVE_A}'::uuid, '${rotatedKey2}');`,
          { commit: true },
        ),
      );
      assert.equal((await ingestHandler(makeIngestReq(rotatedKey1, []))).status, 401);
      assert.equal((await ingestHandler(makeIngestReq(rotatedKey2, []))).status, 200);

      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_rotate_installation_key('${INST_ACTIVE_A}'::uuid, '${rotatedKey1}');`,
        ),
        /previously revoked or retired and cannot be reused/,
      );
    });

    // -------------------------------------------------------------------------
    // TEST 6: Permanent Revocation, Idempotency & Immutability (No Resurrection)
    // -------------------------------------------------------------------------
    await runTest('6. Revoked installations and credentials remain permanently invalid across RPCs, DB triggers & Edge Functions', async () => {
      const activeKeyBeforeRevoke = 'inst_live_h4_rotated_key_two_88887777666655554444333322221111';
      const freshKey = 'inst_live_h4_fresh_replacement_00112233445566778899aabbccddeeff';

      // Revoke INST_ACTIVE_A
      const rev1 = pg.queryJson<{
        status: string;
        revoked_at: string;
        revoked_by: string;
        revocation_reason: string;
      }>(
        asAuthenticated(
          USER_HO_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status, revoked_at, revoked_by, revocation_reason
             from public.admin_revoke_branch_installation('${INST_ACTIVE_A}'::uuid, 'Suspected key compromise')
           ) t;`,
          { commit: true },
        ),
      );
      assert.equal(rev1.status, 'revoked');
      assert.ok(rev1.revoked_at);
      assert.equal(rev1.revoked_by, USER_HO_ADMIN);
      assert.equal(rev1.revocation_reason, 'Suspected key compromise');

      // Idempotent repeat revocation preserves original metadata & avoids duplicate audit logs
      const rev2 = pg.queryJson<{
        status: string;
        revoked_at: string;
        revoked_by: string;
        revocation_reason: string;
      }>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status, revoked_at, revoked_by, revocation_reason
             from public.admin_revoke_branch_installation('${INST_ACTIVE_A}'::uuid, 'Different second reason')
           ) t;`,
          { commit: true },
        ),
      );
      assert.deepEqual(rev2, rev1, 'Repeat revocation must be idempotent and preserve original metadata');

      const revAuditCount = pg.queryJson<{ cnt: number }>(`
        select jsonb_build_object('cnt', count(*))::text
        from public.audit_logs
        where resource_type = 'branch_installation'
          and resource_id = '${INST_ACTIVE_A}'
          and action = 'branch_installation.revoked';
      `);
      assert.equal(revAuditCount.cnt, 1, 'Idempotent repeat revocation must not spam duplicate audit logs');

      // Edge functions reject revoked key with 403 INSTALLATION_REVOKED
      const revIngest = await ingestHandler(makeIngestReq(activeKeyBeforeRevoke, []));
      assert.equal(revIngest.status, 403);
      assert.equal((await revIngest.json()).code, 'INSTALLATION_REVOKED');

      const revWm = await watermarksHandler(makeWatermarksReq(activeKeyBeforeRevoke));
      assert.equal(revWm.status, 403);
      assert.equal((await revWm.json()).code, 'INSTALLATION_REVOKED');

      // Legacy pre-existing revoked installation is also rejected by all lifecycle RPCs
      for (const revokedId of [INST_ACTIVE_A, INST_LEGACY_REVOKED]) {
        pg.expectError(
          asAuthenticated(USER_SUPER_ADMIN, `select public.admin_activate_branch_installation('${revokedId}'::uuid);`),
          /Revoked branch installations cannot be reactivated/,
        );
        pg.expectError(
          asAuthenticated(USER_SUPER_ADMIN, `select public.admin_reactivate_branch_installation('${revokedId}'::uuid);`),
          /Revoked branch installations cannot be reactivated/,
        );
        pg.expectError(
          asAuthenticated(USER_SUPER_ADMIN, `select public.admin_reactivate_branch_installation('${revokedId}'::uuid, 'Force', '${freshKey}');`),
          /Revoked branch installations cannot be reactivated/,
        );
        pg.expectError(
          asAuthenticated(USER_SUPER_ADMIN, `select public.admin_suspend_branch_installation('${revokedId}'::uuid, 'Try suspend');`),
          /Revoked branch installations cannot be suspended/,
        );
        pg.expectError(
          asAuthenticated(USER_SUPER_ADMIN, `select public.admin_rotate_installation_key('${revokedId}'::uuid, '${freshKey}');`),
          /Revoked branch installations cannot rotate credentials/,
        );

        // Even direct DB updates (bypassing RPCs) are blocked by the table lifecycle trigger
        pg.expectError(
          `update public.branch_installations set status = 'active', revoked_at = null, revoked_by = null, revocation_reason = null where id = '${revokedId}'::uuid;`,
          /Revoked branch installations cannot be reactivated/,
        );
        pg.expectError(
          `update public.branch_installations set status = 'suspended' where id = '${revokedId}'::uuid;`,
          /Revoked branch installations cannot be reactivated or transitioned out of revoked status/,
        );
        pg.expectError(
          `update public.branch_installations set api_key_hash = '${sha256Hex(freshKey)}' where id = '${revokedId}'::uuid;`,
          /Revoked branch installation credentials cannot be modified or rotated/,
        );
        pg.expectError(
          `update public.branch_installations set revocation_reason = 'rewritten' where id = '${revokedId}'::uuid;`,
          /Revocation metadata on a revoked branch installation is immutable/,
        );
      }

      // Revoked keys CANNOT be reused on new registrations or other installations
      for (const burnedKey of [activeKeyBeforeRevoke, KEY_LEGACY_REVOKED]) {
        pg.expectError(
          asAuthenticated(
            USER_SUPER_ADMIN,
            `select public.admin_register_branch_installation('${BRANCH_A}'::uuid, 'reuse-revoked', 'Reuse Revoked', '${burnedKey}');`,
          ),
          /previously revoked or retired and cannot be reused/,
        );
        pg.expectError(
          asAuthenticated(
            USER_SUPER_ADMIN,
            `select public.admin_rotate_installation_key('${INST_CONNECTED_B}'::uuid, '${burnedKey}');`,
          ),
          /previously revoked or retired and cannot be reused/,
        );
      }

      // Safe re-provisioning path: register a NEW installation with a brand-new key on Branch A
      const replacement = pg.queryJson<{ id: string; status: string }>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select row_to_json(t)::text from (
             select id, status::text as status
             from public.admin_register_branch_installation('${BRANCH_A}'::uuid, 'h4-alpha-replacement', 'Alpha Replacement Server', '${freshKey}')
           ) t;`,
          { commit: true },
        ),
      );
      assert.equal(replacement.status, 'active');
      assert.equal((await ingestHandler(makeIngestReq(freshKey, []))).status, 200);
      assert.equal((await watermarksHandler(makeWatermarksReq(freshKey))).status, 200);
      // Old revoked key STILL returns 403
      assert.equal((await ingestHandler(makeIngestReq(activeKeyBeforeRevoke, []))).status, 403);

      // Suspended -> Revoked permanent decommissioning path
      pg.execSql(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_suspend_branch_installation('${replacement.id}'::uuid, 'Preparing decommission');`,
          { commit: true },
        ),
      );
      const revFromSusp = pg.queryJson<{ status: string }>(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select row_to_json(t)::text from (
             select status::text as status
             from public.admin_revoke_branch_installation('${replacement.id}'::uuid, 'Decommissioned after suspension')
           ) t;`,
          { commit: true },
        ),
      );
      assert.equal(revFromSusp.status, 'revoked');
      assert.equal((await ingestHandler(makeIngestReq(freshKey, []))).status, 403);
    });

    // -------------------------------------------------------------------------
    // TEST 7: Edge Function defense-in-depth on revoked_at & RLS tenant scoping
    // -------------------------------------------------------------------------
    await runTest('7. Edge Functions reject non-null revoked_at defensively and RLS enforces branch installation tenant isolation', async () => {
      // Synthetic Edge Function defense-in-depth check (even if status were stale 'active', non-null revoked_at is rejected 403)
      const syntheticKey = 'inst_live_synthetic_defense_key_0123456789abcdef0123456789abcd';
      const syntheticIngest = createBranchSyncIngestHandler({
        createDbClient: () => ({
          async findInstallationByKeyHash() {
            return {
              data: {
                id: randomUUID(),
                branch_id: BRANCH_A,
                installation_code: 'synth-revoked-at',
                status: 'active',
                revoked_at: new Date().toISOString(),
                sync_protocol_version: 1,
              },
              error: null,
            };
          },
          async rpc() {
            throw new Error('RPC must never be called when revoked_at is set');
          },
        }),
      });
      const synthIngestRes = await syntheticIngest(makeIngestReq(syntheticKey, []));
      assert.equal(synthIngestRes.status, 403);
      assert.equal((await synthIngestRes.json()).code, 'INSTALLATION_REVOKED');

      const syntheticWm = createBranchSyncWatermarksHandler({
        createDbClient: () => ({
          async findInstallationByKeyHash() {
            return {
              data: {
                id: randomUUID(),
                branch_id: BRANCH_A,
                installation_code: 'synth-revoked-at',
                status: 'active',
                revoked_at: new Date().toISOString(),
                sync_protocol_version: 1,
              },
              error: null,
            };
          },
          async getWatermarks() {
            throw new Error('getWatermarks must never be called when revoked_at is set');
          },
        }),
      });
      const synthWmRes = await syntheticWm(makeWatermarksReq(syntheticKey));
      assert.equal(synthWmRes.status, 403);
      assert.equal((await synthWmRes.json()).code, 'INSTALLATION_REVOKED');

      // RLS scoping: Branch A Manager sees ONLY Branch A installations (never Branch B)
      const mgrBranches = pg.queryJson<string[]>(
        asAuthenticated(
          USER_MANAGER_A,
          `select coalesce(jsonb_agg(distinct branch_id), '[]'::jsonb)::text from public.admin_get_branch_installations(null);`,
        ),
      );
      assert.deepEqual(mgrBranches, [BRANCH_A]);

      // Branch A Operator sees 0 rows in branch_installations and admin_get_branch_installations
      const opRows = pg.queryJson<{ direct_cnt: number; rpc_cnt: number }>(
        asAuthenticated(
          USER_OPERATOR_A,
          `select jsonb_build_object(
             'direct_cnt', (select count(*) from public.branch_installations),
             'rpc_cnt', (select count(*) from public.admin_get_branch_installations(null))
           )::text;`,
        ),
      );
      assert.equal(opRows.direct_cnt, 0);
      assert.equal(opRows.rpc_cnt, 0);

      // Connected Branch B installation remains healthy throughout the entire test suite
      assert.equal((await ingestHandler(makeIngestReq(KEY_CONNECTED_B, []))).status, 200);
      assert.equal((await watermarksHandler(makeWatermarksReq(KEY_CONNECTED_B))).status, 200);
    });
  } finally {
    pg.stop();
  }

  console.log('\n=============================================================================');
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) {
    console.log(` ALL ${results.length} H-4 INSTALLATION LIFECYCLE SECURITY TESTS PASSED!`);
  } else {
    console.error(` ${failed.length} of ${results.length} H-4 TESTS FAILED!`);
    process.exitCode = 1;
  }
  console.log('=============================================================================\n');
}

await main();
