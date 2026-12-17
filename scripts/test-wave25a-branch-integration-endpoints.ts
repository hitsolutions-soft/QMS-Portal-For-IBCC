/**
 * Local PostgreSQL + Edge Function + Cross-Repository Integration Verification Suite
 * Wave 2.5A: Complete Missing Branch Integration Endpoints
 *   1. `POST /functions/v1/branch-revoke`
 *   2. `POST /functions/v1/branch-rotate-key`
 *   3. `GET  /functions/v1/branch-feedback-sync`
 *
 * Strictly local:
 *   - Spins up an ephemeral PostgreSQL 15+ instance in os.tmpdir() on a random loopback port.
 *   - Replays the entire Portal SQL migration chain including
 *     `20261216000100_wave25a_branch_integration_endpoints.sql`.
 *   - Wires the REAL Edge Function handlers (`branch-revoke`, `branch-rotate-key`,
 *     `branch-feedback-sync`, `branch-sync-ingest`, `branch-sync-watermarks`,
 *     `branch-activate`) directly to that local PostgreSQL instance.
 *   - Loads QMS Universal's REAL modules read-only (`branchRegistrationService.js`,
 *     `headOfficeFeedbackSyncWorker.js`, `branchEventMapper.js`, `feedbackService.js`)
 *     and executes `reconcileCloudFeedbackPull` against a real ephemeral Universal
 *     branch database initialized with `048_universal_feedback_module.sql` and
 *     `049_feedback_seed_and_legacy_backfill.sql`.
 *
 * ZERO remote Supabase calls. ZERO production SQL. ZERO deployments. Universal read-only.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createBranchActivateHandler } from '../supabase/functions/branch-activate/handler.ts';
import {
  createBranchFeedbackSyncHandler,
  type FeedbackSyncDbClient,
  type FeedbackSyncInstallationRecord,
} from '../supabase/functions/branch-feedback-sync/handler.ts';
import {
  createBranchRevokeHandler,
  type RevokeDbClient,
  type RevokeInstallationRecord,
} from '../supabase/functions/branch-revoke/handler.ts';
import {
  createBranchRotateKeyHandler,
  type RotateDbClient,
  type RotateInstallationRecord,
} from '../supabase/functions/branch-rotate-key/handler.ts';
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
const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(import.meta.dirname, '..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'supabase', 'migrations');
const CONFIG_TOML_PATH = join(REPO_ROOT, 'supabase', 'config.toml');
const DISCOVERY_JSON_PATH = join(REPO_ROOT, 'public', '.well-known', 'qms-head-office.json');

const UNIVERSAL_ROOT = resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version');
const UNIVERSAL_MAPPER_PATH = join(UNIVERSAL_ROOT, 'backend', 'services', 'branchEventMapper.js');
const UNIVERSAL_REG_PATH = join(UNIVERSAL_ROOT, 'backend', 'services', 'branchRegistrationService.js');
const UNIVERSAL_FB_WORKER_PATH = join(
  UNIVERSAL_ROOT,
  'backend',
  'services',
  'headOfficeFeedbackSyncWorker.js',
);
const UNIVERSAL_FB_SERVICE_PATH = join(UNIVERSAL_ROOT, 'backend', 'services', 'feedbackService.js');
const UNIVERSAL_PG_PATH = join(UNIVERSAL_ROOT, 'backend', 'node_modules', 'pg');
const UNIVERSAL_MIG_048 = join(
  UNIVERSAL_ROOT,
  'backend',
  'db',
  'migrations',
  '048_universal_feedback_module.sql',
);
const UNIVERSAL_MIG_049 = join(
  UNIVERSAL_ROOT,
  'backend',
  'db',
  'migrations',
  '049_feedback_seed_and_legacy_backfill.sql',
);

const CANDIDATE_PG_BINS = [
  process.env.PG_BIN_DIR,
  'C:\\Program Files\\PostgreSQL\\15\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
  'C:\\Program Files\\PostgreSQL\\17\\bin',
  join(UNIVERSAL_ROOT, 'installer', 'postgresql', 'pgsql', 'bin'),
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

  execFile(sqlPath: string, dbName = 'postgres') {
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
        dbName,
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

  execSql(sql: string, dbName = 'postgres') {
    const tmpSql = join(this.dataDir, `e_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
    writeFileSync(tmpSql, sql, 'utf8');
    try {
      this.execFile(tmpSql, dbName);
    } finally {
      try {
        rmSync(tmpSql, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  queryJson<T>(sql: string, dbName = 'postgres'): T {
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
          dbName,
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
        .filter(
          (line) =>
            line.length > 0 && (line.startsWith('{') || line.startsWith('[') || line === 'null'),
        );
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

  queryJsonWithPgError<T>(
    sql: string,
    dbName = 'postgres',
  ): { data: T | null; error: { message: string; code?: string } | null } {
    try {
      const data = this.queryJson<T>(sql, dbName);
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

  expectError(sql: string, expectedPattern: RegExp, dbName = 'postgres') {
    let caughtError = '';
    try {
      this.execSql(sql, dbName);
    } catch (err: unknown) {
      caughtError =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: unknown }).stderr ?? '')
          : err instanceof Error
          ? err.message
          : String(err);
    }
    assert.ok(
      caughtError.length > 0,
      `Expected SQL to fail matching ${expectedPattern}, but it succeeded.`,
    );
    assert.match(
      caughtError,
      expectedPattern,
      `Expected error matching ${expectedPattern}, got:\n${caughtError}`,
    );
  }
}

// Deterministic fixture identities
const GATEWAY_URL = 'https://cqihgaxxpyrhuxbdldhw.supabase.co';
const BRANCH_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_B = '22222222-2222-4222-8222-222222222222';
const BRANCH_INACTIVE = '33333333-3333-4333-8333-333333333333';

const DEPT_A = 'dddd1111-1111-4111-8111-111111111111';
const DEPT_B = 'dddd2222-2222-4222-8222-222222222222';

const USER_SUPER_ADMIN = 'aaaa0001-0000-4000-8000-000000000001';
const USER_MANAGER_A = 'aaaa0004-0000-4000-8000-000000000004';
const USER_UNASSIGNED = 'aaaa0006-0000-4000-8000-000000000006';

const INST_A_PRIMARY = 'b0000001-0000-4000-8000-000000000001';
const INST_A_SECONDARY = 'b0000002-0000-4000-8000-000000000002';
const INST_A_SUSPENDED = 'b0000003-0000-4000-8000-000000000003';
const INST_A_REVOKED = 'b0000004-0000-4000-8000-000000000004';
const INST_B_PRIMARY = 'b0000005-0000-4000-8000-000000000005';
const INST_INACTIVE_ACTIVE = 'b0000006-0000-4000-8000-000000000006';

const KEY_A_PRIMARY = 'inst_live_w25a_alpha_primary_0123456789abcdef0123456789abcdef';
const KEY_A_SECONDARY = 'inst_live_w25a_alpha_second_fedcba9876543210fedcba9876543210';
const KEY_A_SUSPENDED = 'inst_live_w25a_alpha_suspnd_11112222333344445555666677778888';
const KEY_A_REVOKED = 'inst_live_w25a_alpha_revokd_aaaabbbbccccddddeeeeffff11112222';
const KEY_B_PRIMARY = 'inst_live_w25a_beta_primary_99998888777766665555444433332222';
const KEY_INACTIVE_ACTIVE = 'inst_live_w25a_inact_branch_12341234123412341234123412341234';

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

function seedPortalFixtures(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
      ('${USER_SUPER_ADMIN}', 'super@qms.local', now(), '{"display_name":"Super Admin"}'),
      ('${USER_MANAGER_A}', 'mgr.a@qms.local', now(), '{"display_name":"Branch A Manager"}'),
      ('${USER_UNASSIGNED}', 'unassigned@qms.local', now(), '{"display_name":"Unassigned User"}');

    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_A}', 'BR_A', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_B}', 'BR_B', 'Branch Beta', 'active', 'Asia/Karachi'),
      ('${BRANCH_INACTIVE}', 'BR_OLD', 'Branch Inactive', 'inactive', 'Asia/Karachi');

    insert into public.global_user_roles (user_id, role) values
      ('${USER_SUPER_ADMIN}', 'super_admin');

    insert into public.branch_memberships (user_id, branch_id, role, is_active) values
      ('${USER_MANAGER_A}', '${BRANCH_A}', 'branch_manager', true);

    insert into public.branch_departments (branch_id, department_id, name, code, prefix, active, aggregate_sequence) values
      ('${BRANCH_A}', '${DEPT_A}', 'Attestation Alpha', 'ATT_A', 'A', true, 1),
      ('${BRANCH_B}', '${DEPT_B}', 'Verification Beta', 'VER_B', 'B', true, 1);

    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash,
      suspended_at, suspension_reason, revoked_at, revoked_by, revocation_reason
    ) values
      ('${INST_A_PRIMARY}', '${BRANCH_A}', 'w25a-alpha-main', 'Alpha Main Server', 'active',
       '${KEY_A_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_A_PRIMARY)}', null, null, null, null, null),
      ('${INST_A_SECONDARY}', '${BRANCH_A}', 'w25a-alpha-sec', 'Alpha Secondary Server', 'active',
       '${KEY_A_SECONDARY.slice(0, 16)}', '${sha256Hex(KEY_A_SECONDARY)}', null, null, null, null, null),
      ('${INST_A_SUSPENDED}', '${BRANCH_A}', 'w25a-alpha-susp', 'Alpha Suspended Server', 'suspended',
       '${KEY_A_SUSPENDED.slice(0, 16)}', '${sha256Hex(KEY_A_SUSPENDED)}',
       now() - interval '1 hour', 'Temporary maintenance', null, null, null),
      ('${INST_A_REVOKED}', '${BRANCH_A}', 'w25a-alpha-rev', 'Alpha Revoked Server', 'revoked',
       '${KEY_A_REVOKED.slice(0, 16)}', '${sha256Hex(KEY_A_REVOKED)}',
       null, null, now() - interval '1 day', '${USER_SUPER_ADMIN}', 'Pre-revoked fixture'),
      ('${INST_B_PRIMARY}', '${BRANCH_B}', 'w25a-beta-main', 'Beta Main Server', 'active',
       '${KEY_B_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_B_PRIMARY)}', null, null, null, null, null),
      ('${INST_INACTIVE_ACTIVE}', '${BRANCH_INACTIVE}', 'w25a-inact-main', 'Inactive Branch Server', 'active',
       '${KEY_INACTIVE_ACTIVE.slice(0, 16)}', '${sha256Hex(KEY_INACTIVE_ACTIVE)}', null, null, null, null, null);
  `);
}

function createPgBackedEdgeHandlers(pg: EphemeralLocalPostgres) {
  const findInstallation = async (apiKeyHash: string) => {
    return pg.queryJsonWithPgError<WatermarkInstallationRecord | null>(`
      begin;
      set local role service_role;
      select set_config('request.jwt.claims', '{"role":"service_role"}', true);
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

  const runServiceRoleRpc = <T>(callSql: string) => {
    return pg.queryJsonWithPgError<T>(`
      begin;
      set local role service_role;
      select set_config('request.jwt.claims', '{"role":"service_role"}', true);
      do $$
      declare
        v_res jsonb;
      begin
        v_res := ${callSql};
        perform set_config('app.last_rpc_json', v_res::text, true);
      exception when others then
        raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
      end;
      $$;
      select current_setting('app.last_rpc_json');
      commit;
    `);
  };

  const revokeClient: RevokeDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as RevokeInstallationRecord | null, error: res.error };
    },
    revokeInstallationByKeyHash: async (params) => {
      const expectedBranch = params.p_expected_branch_id
        ? `${sqlLiteral(params.p_expected_branch_id)}::uuid`
        : 'NULL';
      const expectedInst = params.p_expected_installation_id
        ? `${sqlLiteral(params.p_expected_installation_id)}::uuid`
        : 'NULL';
      const reason = params.p_reason ? sqlLiteral(params.p_reason) : 'NULL';
      const clientIp = params.p_client_ip ? sqlLiteral(params.p_client_ip) : 'NULL';
      return runServiceRoleRpc<Record<string, unknown>>(`
        public.branch_revoke_installation_by_key_hash(
          ${sqlLiteral(params.p_api_key_hash)},
          ${expectedBranch},
          ${expectedInst},
          ${reason},
          ${clientIp}
        )
      `);
    },
  };

  const rotateClient: RotateDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as RotateInstallationRecord | null, error: res.error };
    },
    rotateInstallationKeyByHash: async (params) => {
      const expectedBranch = params.p_expected_branch_id
        ? `${sqlLiteral(params.p_expected_branch_id)}::uuid`
        : 'NULL';
      const expectedInst = params.p_expected_installation_id
        ? `${sqlLiteral(params.p_expected_installation_id)}::uuid`
        : 'NULL';
      const reason = params.p_reason ? sqlLiteral(params.p_reason) : 'NULL';
      const clientIp = params.p_client_ip ? sqlLiteral(params.p_client_ip) : 'NULL';
      return runServiceRoleRpc<Record<string, unknown>>(`
        public.branch_rotate_installation_key_by_hash(
          ${sqlLiteral(params.p_api_key_hash)},
          ${expectedBranch},
          ${expectedInst},
          ${reason},
          ${clientIp}
        )
      `);
    },
  };

  const feedbackSyncClient: FeedbackSyncDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as FeedbackSyncInstallationRecord | null, error: res.error };
    },
    getFeedbackSyncPayload: async (params) => {
      const tplSince = params.p_templates_since
        ? `${sqlLiteral(params.p_templates_since)}::timestamptz`
        : 'NULL';
      const qrSince = params.p_qr_since ? `${sqlLiteral(params.p_qr_since)}::timestamptz` : 'NULL';
      return runServiceRoleRpc<Record<string, unknown>>(`
        public.get_branch_feedback_sync_payload(
          ${sqlLiteral(params.p_installation_id)}::uuid,
          ${tplSince},
          ${qrSince},
          ${Math.trunc(params.p_limit)}
        )
      `);
    },
  };

  const ingestClient: IngestDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as IngestInstallationRecord | null, error: res.error };
    },
    rpc: async (fn, args) => {
      assert.ok(
        fn === 'ingest_branch_event_batch' || fn === 'record_branch_heartbeat',
        `Unexpected RPC ${fn}`,
      );
      const instId = String(args.p_installation_id);
      const eventsJson = JSON.stringify(args.p_events ?? []);
      const clientIp = args.p_client_ip ? sqlLiteral(String(args.p_client_ip)) : 'NULL';
      const proto =
        args.p_protocol_version === undefined ? '1' : String(Number(args.p_protocol_version));
      if (fn === 'record_branch_heartbeat') {
        return runServiceRoleRpc<Record<string, unknown>>(
          `public.record_branch_heartbeat(${sqlLiteral(instId)}::uuid, ${clientIp}, ${proto})`,
        );
      }
      return runServiceRoleRpc<Record<string, unknown>>(`
        public.ingest_branch_event_batch(
          ${sqlLiteral(instId)}::uuid,
          ${sqlLiteral(eventsJson)}::jsonb,
          ${clientIp},
          ${proto}
        )
      `);
    },
  };

  const watermarksClient: WatermarksDbClient = {
    findInstallationByKeyHash: findInstallation,
    getWatermarks: async (installationId) => {
      return runServiceRoleRpc<Record<string, unknown>>(
        `public.get_branch_sync_watermarks(${sqlLiteral(installationId)}::uuid)`,
      );
    },
  };

  const activateHandler = createBranchActivateHandler({
    supabaseUrl: GATEWAY_URL,
    createRpcClient: () => ({
      rpc: async (fn, params) => {
        assert.equal(fn, 'branch_activate_installation');
        const strOrNull = (v: unknown) =>
          typeof v === 'string' && v.length > 0 ? sqlLiteral(v) : 'NULL';
        return runServiceRoleRpc<Record<string, unknown>>(`
          public.branch_activate_installation(
            ${strOrNull(params.p_activation_code)},
            ${strOrNull(params.p_installation_code)},
            ${strOrNull(params.p_display_name)},
            ${strOrNull(params.p_hostname)},
            ${strOrNull(params.p_app_version)},
            ${strOrNull(params.p_local_branch_uuid)},
            ${strOrNull(params.p_client_ip)},
            ${strOrNull(params.p_rate_key)}
          )
        `);
      },
    }),
  });

  return {
    revokeHandler: createBranchRevokeHandler({ createDbClient: () => revokeClient }),
    rotateHandler: createBranchRotateKeyHandler({
      supabaseUrl: GATEWAY_URL,
      createDbClient: () => rotateClient,
    }),
    feedbackSyncHandler: createBranchFeedbackSyncHandler({
      createDbClient: () => feedbackSyncClient,
    }),
    ingestHandler: createBranchSyncIngestHandler({ createDbClient: () => ingestClient }),
    watermarksHandler: createBranchSyncWatermarksHandler({
      createDbClient: () => watermarksClient,
    }),
    activateHandler,
  };
}

function bootstrapUniversalBranchDb(pg: EphemeralLocalPostgres, dbName: string) {
  pg.execSql(`CREATE DATABASE ${dbName};`);
  pg.execSql(
    `
    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE OR REPLACE FUNCTION trigger_set_updated_at()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = NOW();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE TABLE hospitals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL DEFAULT 'Branch Alpha'
    );

    CREATE TABLE users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      username TEXT NOT NULL UNIQUE
    );

    CREATE TABLE departments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      code TEXT NOT NULL,
      prefix TEXT NOT NULL DEFAULT 'A',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE dispensers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL DEFAULT 'Dispenser 1'
    );

    CREATE TABLE tickets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      ticket_number VARCHAR(30) NOT NULL,
      department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      qr_token_hash CHAR(64),
      qr_token_created_at TIMESTAMPTZ,
      qr_token_revoked_at TIMESTAMPTZ,
      generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    );

    CREATE TABLE system_settings (
      id INT PRIMARY KEY DEFAULT 1,
      branch_uuid UUID,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO system_settings (id, branch_uuid) VALUES (1, '${BRANCH_A}'::uuid);

    CREATE TABLE head_office_config (
      id INT PRIMARY KEY DEFAULT 1,
      branch_uuid UUID,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO head_office_config (id, branch_uuid) VALUES (1, '${BRANCH_A}'::uuid);

    CREATE TABLE sync_outbox (
      id BIGSERIAL PRIMARY KEY,
      operation_id UUID NOT NULL DEFAULT gen_random_uuid(),
      entity_type TEXT NOT NULL,
      entity_id UUID NOT NULL,
      operation TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    INSERT INTO departments (id, name, code, prefix, active)
    VALUES ('${DEPT_A}'::uuid, 'Attestation Alpha', 'ATT_A', 'A', true);
    `,
    dbName,
  );

  pg.execFile(UNIVERSAL_MIG_048, dbName);
  pg.execFile(UNIVERSAL_MIG_049, dbName);
}

async function main() {
  console.log('\n=============================================================================');
  console.log(' QMS PORTAL — WAVE 2.5A MISSING BRANCH INTEGRATION ENDPOINTS TEST SUITE');
  console.log('=============================================================================\n');

  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_wave25a_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  let universalPool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; end: () => Promise<void> } | null = null;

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
      if (skipEnvSpecific.has(file)) continue;
      if (file === '20261121000100_phase04_live_monitoring_and_realtime.sql') {
        pg.execSql(`
          insert into public.branches (id, code, name, status, timezone)
          values ('4a917d54-a1f8-49b9-b770-afc0bf8736b0', 'LHR_SEED', 'Bootstrap Seed Branch', 'active', 'Asia/Karachi')
          on conflict (id) do nothing;
        `);
      }
      pg.execFile(join(MIGRATIONS_DIR, file));
    }

    seedPortalFixtures(pg);
    const {
      revokeHandler,
      rotateHandler,
      feedbackSyncHandler,
      ingestHandler,
      watermarksHandler,
      activateHandler,
    } = createPgBackedEdgeHandlers(pg);

    // -------------------------------------------------------------------------
    // TEST 1: Discovery JSON, config.toml & Universal endpoint derivation parity
    // -------------------------------------------------------------------------
    await runTest('1. Discovery JSON and supabase/config.toml match Universal endpoint discovery & verify_jwt contracts', () => {
      const toml = readFileSync(CONFIG_TOML_PATH, 'utf8');
      for (const fn of ['branch-revoke', 'branch-rotate-key', 'branch-feedback-sync']) {
        assert.match(
          toml,
          new RegExp(`\\[functions\\.${fn}\\]\\r?\\nverify_jwt\\s*=\\s*false`),
          `${fn} must configure verify_jwt = false`,
        );
      }

      const discoveryDoc = JSON.parse(readFileSync(DISCOVERY_JSON_PATH, 'utf8'));
      assert.equal(discoveryDoc.revoke_endpoint, `${GATEWAY_URL}/functions/v1/branch-revoke`);
      assert.equal(discoveryDoc.rotate_endpoint, `${GATEWAY_URL}/functions/v1/branch-rotate-key`);
      assert.equal(
        discoveryDoc.feedback_sync_endpoint,
        `${GATEWAY_URL}/functions/v1/branch-feedback-sync`,
      );
      assert.equal(
        discoveryDoc.watermarks_endpoint,
        `${GATEWAY_URL}/functions/v1/branch-sync-watermarks`,
      );

      assert.ok(existsSync(UNIVERSAL_REG_PATH), 'Universal branchRegistrationService.js must exist');
      assert.ok(existsSync(UNIVERSAL_FB_WORKER_PATH), 'Universal headOfficeFeedbackSyncWorker.js must exist');
      const universalReg = require(UNIVERSAL_REG_PATH);
      const universalFbWorker = require(UNIVERSAL_FB_WORKER_PATH);

      const fallback = universalReg.deriveHeadOfficeEndpoints('https://qms-office-portal.vercel.app');
      const parsedDiscovery = universalReg.parseAndValidateDiscoveryDocument(discoveryDoc, fallback);
      assert.ok(parsedDiscovery, 'Universal parseAndValidateDiscoveryDocument must accept Portal discovery JSON');
      assert.equal(parsedDiscovery.revokeEndpoint, `${GATEWAY_URL}/functions/v1/branch-revoke`);
      assert.equal(parsedDiscovery.rotateEndpoint, `${GATEWAY_URL}/functions/v1/branch-rotate-key`);
      assert.equal(
        parsedDiscovery.feedbackSyncEndpoint,
        `${GATEWAY_URL}/functions/v1/branch-feedback-sync`,
      );
      assert.equal(
        universalFbWorker.deriveFeedbackPullEndpoint(`${GATEWAY_URL}/functions/v1/branch-sync-ingest`),
        `${GATEWAY_URL}/functions/v1/branch-feedback-sync`,
      );
    });

    // -------------------------------------------------------------------------
    // TEST 2: Catalog Security, RLS, RBAC, AAL1 Preservation & RPC ACLs
    // -------------------------------------------------------------------------
    await runTest('2. Database catalog enforces postgres owner, SECURITY DEFINER, empty search_path, zero current_user, forced RLS, AAL1 & service_role-only RPC ACLs', () => {
      const audit = pg.queryJson<{
        rpcs: Array<{
          name: string;
          owner: string;
          secdef: boolean;
          config: string[];
          anon_exec: boolean;
          auth_exec: boolean;
          service_exec: boolean;
          volatile: string;
        }>;
        current_user_offenders: Array<{ proname: string }>;
        tpl_rls: { enabled: boolean; forced: boolean; anon_sel: boolean; auth_ins: boolean };
        ver_rls: { enabled: boolean; forced: boolean; anon_sel: boolean; auth_ins: boolean };
        aal1_ok: boolean;
        missing_aal_ok: boolean;
      }>(`
        select jsonb_build_object(
          'rpcs', (
            select jsonb_agg(jsonb_build_object(
              'name', p.proname,
              'owner', r.rolname,
              'secdef', p.prosecdef,
              'config', coalesce(p.proconfig, array[]::text[]),
              'anon_exec', has_function_privilege('anon', p.oid, 'EXECUTE'),
              'auth_exec', has_function_privilege('authenticated', p.oid, 'EXECUTE'),
              'service_exec', has_function_privilege('service_role', p.oid, 'EXECUTE'),
              'volatile', p.provolatile::text
            ) order by p.proname)
            from pg_catalog.pg_proc p
            join pg_catalog.pg_namespace n on n.oid = p.pronamespace
            join pg_catalog.pg_roles r on r.oid = p.proowner
            where n.nspname = 'public'
              and p.proname in (
                'branch_revoke_installation_by_key_hash',
                'branch_rotate_installation_key_by_hash',
                'get_branch_feedback_sync_payload'
              )
          ),
          'current_user_offenders', (
            select coalesce(jsonb_agg(jsonb_build_object('proname', p.proname)), '[]'::jsonb)
            from pg_catalog.pg_proc p
            join pg_catalog.pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.prosecdef = true
              and p.prosrc ~* '\\mcurrent_user\\M'
          ),
          'tpl_rls', jsonb_build_object(
            'enabled', (select relrowsecurity from pg_class where oid = 'public.global_feedback_templates'::regclass),
            'forced', (select relforcerowsecurity from pg_class where oid = 'public.global_feedback_templates'::regclass),
            'anon_sel', has_table_privilege('anon', 'public.global_feedback_templates', 'SELECT'),
            'auth_ins', has_table_privilege('authenticated', 'public.global_feedback_templates', 'INSERT')
          ),
          'ver_rls', jsonb_build_object(
            'enabled', (select relrowsecurity from pg_class where oid = 'public.global_feedback_template_versions'::regclass),
            'forced', (select relforcerowsecurity from pg_class where oid = 'public.global_feedback_template_versions'::regclass),
            'anon_sel', has_table_privilege('anon', 'public.global_feedback_template_versions', 'SELECT'),
            'auth_ins', has_table_privilege('authenticated', 'public.global_feedback_template_versions', 'INSERT')
          ),
          'aal1_ok', (
            select private.is_aal_sufficient()
            from (select set_config('request.jwt.claims', json_build_object('sub', '${USER_SUPER_ADMIN}', 'role', 'authenticated', 'aal', 'aal1')::text, true)) s
          ),
          'missing_aal_ok', (
            select private.is_aal_sufficient()
            from (select set_config('request.jwt.claims', json_build_object('sub', '${USER_SUPER_ADMIN}', 'role', 'authenticated')::text, true)) s
          )
        )::text;
      `);

      assert.equal(audit.rpcs.length, 3);
      for (const rpc of audit.rpcs) {
        assert.equal(rpc.owner, 'postgres', `${rpc.name} must be owned by postgres`);
        assert.equal(rpc.secdef, true, `${rpc.name} must be SECURITY DEFINER`);
        assert.ok(
          rpc.config.includes('search_path=""') || rpc.config.includes('search_path='),
          `${rpc.name} must pin empty search_path`,
        );
        assert.equal(rpc.anon_exec, false, `${rpc.name} must revoke anon EXECUTE`);
        assert.equal(rpc.auth_exec, false, `${rpc.name} must revoke authenticated EXECUTE`);
        assert.equal(rpc.service_exec, true, `${rpc.name} must grant service_role EXECUTE`);
      }

      const syncRpc = audit.rpcs.find((r) => r.name === 'get_branch_feedback_sync_payload');
      assert.equal(syncRpc?.volatile, 's', 'get_branch_feedback_sync_payload must be STABLE');
      assert.deepEqual(audit.current_user_offenders, []);

      assert.deepEqual(audit.tpl_rls, { enabled: true, forced: true, anon_sel: false, auth_ins: false });
      assert.deepEqual(audit.ver_rls, { enabled: true, forced: true, anon_sel: false, auth_ins: false });
      assert.equal(audit.aal1_ok, true, 'Password-only AAL1 session must remain accepted');
      assert.equal(audit.missing_aal_ok, false, 'Missing AAL claim must fail closed');

      // Direct calls as anon or authenticated (even Super Admin) to service_role-only branch RPCs must fail
      pg.expectError(
        asAnon(`select public.branch_revoke_installation_by_key_hash('${sha256Hex(KEY_A_PRIMARY)}');`),
        /permission denied/i,
      );
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.branch_rotate_installation_key_by_hash('${sha256Hex(KEY_A_PRIMARY)}');`,
        ),
        /permission denied/i,
      );
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.get_branch_feedback_sync_payload('${INST_A_PRIMARY}'::uuid);`,
        ),
        /permission denied/i,
      );

      // Verify RLS on global_feedback_templates: Super Admin & Branch A Manager at AAL1 can read; unassigned & missing AAL see 0 rows
      const rlsVisibility = pg.queryJson<{
        super_count: number;
        mgr_count: number;
        unassigned_count: number;
        missing_aal_count: number;
      }>(`
        begin;
        set local role authenticated;
        select set_config('request.jwt.claims', '{"sub":"${USER_SUPER_ADMIN}","role":"authenticated","aal":"aal1"}', true);
        select set_config('app.super_c', (select count(*)::text from public.global_feedback_templates), true);
        select set_config('request.jwt.claims', '{"sub":"${USER_MANAGER_A}","role":"authenticated","aal":"aal1"}', true);
        select set_config('app.mgr_c', (select count(*)::text from public.global_feedback_templates), true);
        select set_config('request.jwt.claims', '{"sub":"${USER_UNASSIGNED}","role":"authenticated","aal":"aal1"}', true);
        select set_config('app.unassigned_c', (select count(*)::text from public.global_feedback_templates), true);
        select set_config('request.jwt.claims', '{"sub":"${USER_SUPER_ADMIN}","role":"authenticated"}', true);
        select set_config('app.no_aal_c', (select count(*)::text from public.global_feedback_templates), true);
        select jsonb_build_object(
          'super_count', current_setting('app.super_c')::int,
          'mgr_count', current_setting('app.mgr_c')::int,
          'unassigned_count', current_setting('app.unassigned_c')::int,
          'missing_aal_count', current_setting('app.no_aal_c')::int
        )::text;
        rollback;
      `);
      assert.equal(rlsVisibility.super_count, 1);
      assert.equal(rlsVisibility.mgr_count, 1);
      assert.equal(rlsVisibility.unassigned_count, 0);
      assert.equal(rlsVisibility.missing_aal_count, 0);
    });

    // -------------------------------------------------------------------------
    // TEST 3: Authentication, Verb, Payload & Rejected Credential Guards
    // -------------------------------------------------------------------------
    await runTest('3. All three endpoints enforce HTTP verbs, CORS, x-branch-key-only auth, Mode C retirement, and lifecycle rejections', async () => {
      // CORS OPTIONS
      for (const [handler, path, expectedVerb] of [
        [revokeHandler, 'branch-revoke', 'POST'],
        [rotateHandler, 'branch-rotate-key', 'POST'],
        [feedbackSyncHandler, 'branch-feedback-sync', 'GET'],
      ] as const) {
        const optRes = await handler(
          new Request(`${GATEWAY_URL}/functions/v1/${path}`, { method: 'OPTIONS' }),
        );
        assert.equal(optRes.status, 200);
        assert.match(optRes.headers.get('access-control-allow-methods') ?? '', new RegExp(expectedVerb));

        const wrongVerb = expectedVerb === 'POST' ? 'GET' : 'POST';
        const wrongRes = await handler(
          new Request(`${GATEWAY_URL}/functions/v1/${path}`, {
            method: wrongVerb,
            headers: { 'x-branch-key': KEY_A_PRIMARY },
          }),
        );
        assert.equal(wrongRes.status, 405, `${path} must reject ${wrongVerb} with 405`);
      }

      // Missing key, short key, Authorization Bearer WITHOUT x-branch-key, and unknown key -> 401
      const badHeadersList: Array<Record<string, string>> = [
        {},
        { 'x-branch-key': 'inst_live_short' },
        { authorization: `Bearer ${KEY_A_PRIMARY}` },
        { 'x-branch-key': 'inst_live_unknown_key_00000000000000000000000000000000' },
      ];

      for (const headers of badHeadersList) {
        const rev = await revokeHandler(
          new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({ reason: 'test' }),
          }),
        );
        assert.equal(rev.status, 401);

        const rot = await rotateHandler(
          new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({}),
          }),
        );
        assert.equal(rot.status, 401);

        const fb = await feedbackSyncHandler(
          new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`, {
            method: 'GET',
            headers,
          }),
        );
        assert.equal(fb.status, 401);
      }

      // Malformed JSON, array body, oversized body, Mode C legacy key, and client-supplied key
      const badJsonRot = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: '{invalid-json',
        }),
      );
      assert.equal(badJsonRot.status, 400);

      const modeCRev = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({ supabaseServiceRoleKey: 'sb_secret_forbidden' }),
        }),
      );
      assert.equal(modeCRev.status, 410);

      const clientChosenKeyRot = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({
            new_api_key: 'inst_live_attacker_chosen_key_0123456789abcdef0123456789abcdef',
          }),
        }),
      );
      assert.equal(clientChosenKeyRot.status, 400);
      assert.equal((await clientChosenKeyRot.json()).code, 'CLIENT_SUPPLIED_KEY_FORBIDDEN');

      const oversizedRev = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'x'.repeat(20_000) }),
        }),
      );
      assert.equal(oversizedRev.status, 413);

      // Suspended installation rejected on rotate & feedback-sync with 403 + 'suspended'
      const suspRot = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_SUSPENDED, 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      assert.equal(suspRot.status, 403);
      const suspRotBody = await suspRot.json();
      assert.equal(suspRotBody.code, 'INSTALLATION_SUSPENDED');
      assert.match(String(suspRotBody.error), /suspended/i);

      const suspFb = await feedbackSyncHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`, {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_SUSPENDED },
        }),
      );
      assert.equal(suspFb.status, 403);
      const suspFbBody = await suspFb.json();
      assert.equal(suspFbBody.code, 'INSTALLATION_SUSPENDED');
      assert.match(String(suspFbBody.error), /suspended/i);

      // Revoked installation rejected on rotate & feedback-sync with 403 + 'revoked'
      const revRot = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_REVOKED, 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      assert.equal(revRot.status, 403);
      assert.equal((await revRot.json()).code, 'INSTALLATION_REVOKED');

      const revFb = await feedbackSyncHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`, {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_REVOKED },
        }),
      );
      assert.equal(revFb.status, 403);
      const revFbBody = await revFb.json();
      assert.equal(revFbBody.code, 'INSTALLATION_REVOKED');
      assert.match(String(revFbBody.error), /revoked/i);

      // Inactive parent branch rejected on rotate & feedback-sync with 403 BRANCH_INACTIVE
      const inactRot = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_INACTIVE_ACTIVE, 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      assert.equal(inactRot.status, 403);
      assert.equal((await inactRot.json()).code, 'BRANCH_INACTIVE');

      const inactFb = await feedbackSyncHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`, {
          method: 'GET',
          headers: { 'x-branch-key': KEY_INACTIVE_ACTIVE },
        }),
      );
      assert.equal(inactFb.status, 403);
      assert.equal((await inactFb.json()).code, 'BRANCH_INACTIVE');
    });

    // -------------------------------------------------------------------------
    // TEST 4: Exact Installation & Branch Identity Enforcement (Anti-Spoofing)
    // -------------------------------------------------------------------------
    await runTest('4. Spoofed cross-branch branch_id or cross-installation installation_id is rejected with HTTP 403 across all three endpoints', async () => {
      // 4a. branch-revoke rejects Branch B's branch_id and secondary's installation_id without mutating either row
      const crossBranchRevoke = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({
            installation_id: INST_A_PRIMARY,
            branch_id: BRANCH_B,
            reason: 'spoof_attempt',
          }),
        }),
      );
      assert.equal(crossBranchRevoke.status, 403);
      assert.equal((await crossBranchRevoke.json()).code, 'CROSS_BRANCH_ACCESS_REJECTED');

      const crossInstRevoke = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({
            installation_id: INST_A_SECONDARY,
            branch_id: BRANCH_A,
            reason: 'spoof_other_workstation',
          }),
        }),
      );
      assert.equal(crossInstRevoke.status, 403);
      assert.equal((await crossInstRevoke.json()).code, 'INSTALLATION_MISMATCH');

      // 4b. branch-rotate-key rejects cross-branch and cross-installation spoofing
      const crossBranchRotate = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({ branch_id: BRANCH_B, installation_id: INST_A_PRIMARY }),
        }),
      );
      assert.equal(crossBranchRotate.status, 403);
      assert.equal((await crossBranchRotate.json()).code, 'CROSS_BRANCH_ACCESS_REJECTED');

      const crossInstRotate = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({ branch_id: BRANCH_A, installation_id: INST_B_PRIMARY }),
        }),
      );
      assert.equal(crossInstRotate.status, 403);
      assert.equal((await crossInstRotate.json()).code, 'INSTALLATION_MISMATCH');

      // 4c. branch-feedback-sync rejects spoofed ?branch_id and ?installation_id query params
      const crossBranchFb = await feedbackSyncHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync?branch_id=${BRANCH_B}`, {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(crossBranchFb.status, 403);
      assert.equal((await crossBranchFb.json()).code, 'CROSS_BRANCH_ACCESS_REJECTED');

      const crossInstFb = await feedbackSyncHandler(
        new Request(
          `${GATEWAY_URL}/functions/v1/branch-feedback-sync?installation_id=${INST_A_SECONDARY}`,
          {
            method: 'GET',
            headers: { 'x-branch-key': KEY_A_PRIMARY },
          },
        ),
      );
      assert.equal(crossInstFb.status, 403);
      assert.equal((await crossInstFb.json()).code, 'INSTALLATION_MISMATCH');

      // Verify both installations remain active and unmodified
      const statuses = pg.queryJson<Record<string, string>>(`
        select jsonb_object_agg(id::text, status::text)::text
        from public.branch_installations
        where id in ('${INST_A_PRIMARY}', '${INST_A_SECONDARY}', '${INST_B_PRIMARY}');
      `);
      assert.equal(statuses[INST_A_PRIMARY], 'active');
      assert.equal(statuses[INST_A_SECONDARY], 'active');
      assert.equal(statuses[INST_B_PRIMARY], 'active');
    });

    // -------------------------------------------------------------------------
    // TEST 5: Atomic Key Rotation (`branch-rotate-key`) & Retired-Key Protection
    // -------------------------------------------------------------------------
    let rotatedKeyA1 = '';
    let rotatedKeyA2 = '';

    await runTest('5. branch-rotate-key atomically rotates credentials, permanently retires old keys, logs audit record, and preserves active branch operations', async () => {
      // First rotation with explicit installation_id & branch_id
      const rotRes1 = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: {
            'x-branch-key': KEY_A_PRIMARY,
            'content-type': 'application/json',
            'cf-connecting-ip': '203.0.113.77',
          },
          body: JSON.stringify({
            installation_id: INST_A_PRIMARY,
            branch_id: BRANCH_A,
            reason: 'scheduled_90d_rotation',
          }),
        }),
      );
      assert.equal(rotRes1.status, 200);
      const rotData1 = (await rotRes1.json()) as Record<string, unknown>;
      assert.equal(rotData1.success, true);
      assert.equal(rotData1.rotated, true);
      assert.equal(rotData1.installation_id, INST_A_PRIMARY);
      assert.equal(rotData1.branch_id, BRANCH_A);
      assert.equal(rotData1.branch_code, 'BR_A');
      assert.equal(rotData1.branch_name, 'Branch Alpha');
      assert.equal(rotData1.previous_api_key_prefix, KEY_A_PRIMARY.slice(0, 16));
      assert.equal(rotData1.ingest_endpoint, `${GATEWAY_URL}/functions/v1/branch-sync-ingest`);
      assert.equal(rotData1.rotate_endpoint, `${GATEWAY_URL}/functions/v1/branch-rotate-key`);
      assert.equal(typeof rotData1.api_key, 'string');
      rotatedKeyA1 = String(rotData1.api_key);
      assert.match(rotatedKeyA1, /^inst_live_[0-9a-f]{64}$/);
      assert.notEqual(rotatedKeyA1, KEY_A_PRIMARY);

      // Retired key KEY_A_PRIMARY must immediately fail with 401 across ALL 5 branch endpoints (including branch-revoke!)
      const oldIngest = await ingestHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-sync-ingest`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: '[]',
        }),
      );
      assert.equal(oldIngest.status, 401);

      const oldWm = await watermarksHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-sync-watermarks`, {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(oldWm.status, 401);

      const oldFb = await feedbackSyncHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`, {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(oldFb.status, 401);

      const oldRot = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      assert.equal(oldRot.status, 401);

      const oldRevoke = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY, 'content-type': 'application/json' },
          body: JSON.stringify({ installation_id: INST_A_PRIMARY, branch_id: BRANCH_A }),
        }),
      );
      assert.equal(
        oldRevoke.status,
        401,
        'Retired old key must NOT be able to revoke the active rotated installation',
      );

      // Second rotation with empty body (zero-arg POST) using rotatedKeyA1 -> rotatedKeyA2
      const rotRes2 = await rotateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
          method: 'POST',
          headers: { 'x-branch-key': rotatedKeyA1 },
        }),
      );
      assert.equal(rotRes2.status, 200);
      const rotData2 = (await rotRes2.json()) as Record<string, unknown>;
      rotatedKeyA2 = String(rotData2.api_key);
      assert.match(rotatedKeyA2, /^inst_live_[0-9a-f]{64}$/);
      assert.notEqual(rotatedKeyA2, rotatedKeyA1);

      // Verify new rotatedKeyA2 works across ingest, watermarks, and feedback-sync
      const newIngest = await ingestHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-sync-ingest`, {
          method: 'POST',
          headers: { 'x-branch-key': rotatedKeyA2, 'content-type': 'application/json' },
          body: '[]',
        }),
      );
      assert.equal(newIngest.status, 200);

      const newWm = await watermarksHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-sync-watermarks`, {
          method: 'GET',
          headers: { 'x-branch-key': rotatedKeyA2 },
        }),
      );
      assert.equal(newWm.status, 200);

      // Verify both retired hashes exist in private.revoked_branch_api_keys, audit_logs recorded zero secrets,
      // and even Super Admin cannot reuse a retired key via admin_rotate_installation_key
      const dbAudit = pg.queryJson<{
        retired_k0: boolean;
        retired_k1: boolean;
        audit_count: number;
        leaked_secret: boolean;
      }>(`
        select jsonb_build_object(
          'retired_k0', exists (select 1 from private.revoked_branch_api_keys where api_key_hash = '${sha256Hex(KEY_A_PRIMARY)}'),
          'retired_k1', exists (select 1 from private.revoked_branch_api_keys where api_key_hash = '${sha256Hex(rotatedKeyA1)}'),
          'audit_count', (
            select count(*)::int from public.audit_logs
            where resource_id = '${INST_A_PRIMARY}'
              and action = 'branch_installation.key_rotated_by_device'
              and actor_type = 'branch_device'
          ),
          'leaked_secret', exists (
            select 1 from public.audit_logs
            where metadata::text like '%${rotatedKeyA1}%'
               or metadata::text like '%${rotatedKeyA2}%'
               or metadata::text like '%${KEY_A_PRIMARY}%'
          )
        )::text;
      `);
      assert.equal(dbAudit.retired_k0, true);
      assert.equal(dbAudit.retired_k1, true);
      assert.equal(dbAudit.audit_count, 2);
      assert.equal(dbAudit.leaked_secret, false, 'Audit logs must never store raw API keys');

      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_rotate_installation_key('${INST_A_PRIMARY}'::uuid, '${KEY_A_PRIMARY}');`,
        ),
        /previously revoked or retired/i,
      );
    });

    // -------------------------------------------------------------------------
    // TEST 6: Permanent Self-Revocation (`branch-revoke`), Idempotency & Lifecycle Finality
    // -------------------------------------------------------------------------
    await runTest('6. branch-revoke permanently revokes active & suspended installations, is idempotent on retry, blocks all sync endpoints, and prevents admin reactivation', async () => {
      // Activate a brand-new installation via real `branch-activate` handshake first, then self-revoke it!
      const rawActCode = 'ACT-25A00001-CAFEBEEF';
      pg.execSql(`
        insert into public.branch_activation_codes (branch_id, code_prefix, code_hash, status, expires_at, created_by)
        values (
          '${BRANCH_A}',
          'ACT-25A0',
          '${sha256Hex(rawActCode)}',
          'pending',
          now() + interval '1 day',
          '${USER_SUPER_ADMIN}'
        );
      `);

      const actRes = await activateHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-activate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.88' },
          body: JSON.stringify({
            activation_code: rawActCode,
            installation_code: 'w25a-activated-node',
            display_name: 'Activated Workstation',
          }),
        }),
      );
      assert.equal(actRes.status, 201);
      const actBody = (await actRes.json()) as Record<string, unknown>;
      const liveKey = String(actBody.api_key);
      const liveInstId = String(actBody.installation_id);

      // Call branch-revoke using Universal's exact revokeRemoteInstallation request contract
      const revRes1 = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: {
            'x-branch-key': liveKey,
            'content-type': 'application/json',
            'cf-connecting-ip': '203.0.113.88',
          },
          body: JSON.stringify({
            installation_id: liveInstId,
            branch_id: BRANCH_A,
            reason: 'branch_administrator_disconnected',
          }),
        }),
      );
      assert.equal(revRes1.status, 200);
      const revBody1 = (await revRes1.json()) as Record<string, unknown>;
      assert.equal(revBody1.success, true);
      assert.equal(revBody1.revoked, true);
      assert.equal(revBody1.already_revoked, false);
      assert.equal(revBody1.installation_id, liveInstId);
      assert.equal(revBody1.branch_id, BRANCH_A);

      // Repeat call (retry safety) -> idempotent 200 with already_revoked: true, zero duplicate audit rows
      const revRes2 = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': liveKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            installation_id: liveInstId,
            branch_id: BRANCH_A,
            reason: 'retry_after_timeout',
          }),
        }),
      );
      assert.equal(revRes2.status, 200);
      const revBody2 = (await revRes2.json()) as Record<string, unknown>;
      assert.equal(revBody2.success, true);
      assert.equal(revBody2.revoked, true);
      assert.equal(revBody2.already_revoked, true);
      assert.equal(revBody2.revoked_at, revBody1.revoked_at);

      // Spoofed branch_id even on already-revoked key still rejected with 403!
      const spoofedRepeat = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': liveKey, 'content-type': 'application/json' },
          body: JSON.stringify({ installation_id: liveInstId, branch_id: BRANCH_B }),
        }),
      );
      assert.equal(spoofedRepeat.status, 403);

      // Also verify a suspended workstation disconnecting via branch-revoke transitions suspended -> revoked
      const suspRevRes = await revokeHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-revoke`, {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_SUSPENDED, 'content-type': 'application/json' },
          body: JSON.stringify({
            installation_id: INST_A_SUSPENDED,
            branch_id: BRANCH_A,
            reason: 'branch_administrator_disconnected',
          }),
        }),
      );
      assert.equal(suspRevRes.status, 200);
      assert.equal((await suspRevRes.json()).already_revoked, false);

      // Revoked key is immediately blocked across ingest, watermarks, feedback-sync, and rotate-key (403)
      for (const [res, label] of [
        [
          await ingestHandler(
            new Request(`${GATEWAY_URL}/functions/v1/branch-sync-ingest`, {
              method: 'POST',
              headers: { 'x-branch-key': liveKey, 'content-type': 'application/json' },
              body: '[]',
            }),
          ),
          'branch-sync-ingest',
        ],
        [
          await watermarksHandler(
            new Request(`${GATEWAY_URL}/functions/v1/branch-sync-watermarks`, {
              method: 'GET',
              headers: { 'x-branch-key': liveKey },
            }),
          ),
          'branch-sync-watermarks',
        ],
        [
          await feedbackSyncHandler(
            new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`, {
              method: 'GET',
              headers: { 'x-branch-key': liveKey },
            }),
          ),
          'branch-feedback-sync',
        ],
        [
          await rotateHandler(
            new Request(`${GATEWAY_URL}/functions/v1/branch-rotate-key`, {
              method: 'POST',
              headers: { 'x-branch-key': liveKey, 'content-type': 'application/json' },
              body: '{}',
            }),
          ),
          'branch-rotate-key',
        ],
      ] as const) {
        assert.equal(res.status, 403, `${label} must reject self-revoked key with 403`);
        assert.equal((await res.json()).code, 'INSTALLATION_REVOKED');
      }

      // Admin reactivation & key rotation MUST fail on self-revoked installation
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_reactivate_branch_installation('${liveInstId}'::uuid);`,
        ),
        /Revoked branch installations cannot be reactivated/i,
      );
      pg.expectError(
        asAuthenticated(
          USER_SUPER_ADMIN,
          `select public.admin_activate_branch_installation('${liveInstId}'::uuid);`,
        ),
        /Revoked branch installations cannot be reactivated/i,
      );

      // Audit logs check: exactly 1 self_revoked entry for liveInstId with preserved reason & zero raw key leakage
      const revCheck = pg.queryJson<{
        audit_rows: number;
        reason: string;
        in_revoked_registry: boolean;
      }>(`
        select jsonb_build_object(
          'audit_rows', (
            select count(*)::int from public.audit_logs
            where resource_id = '${liveInstId}' and action = 'branch_installation.self_revoked'
          ),
          'reason', (
            select revocation_reason from public.branch_installations where id = '${liveInstId}'
          ),
          'in_revoked_registry', exists (
            select 1 from private.revoked_branch_api_keys where api_key_hash = '${sha256Hex(liveKey)}'
          )
        )::text;
      `);
      assert.equal(revCheck.audit_rows, 1);
      assert.equal(revCheck.reason, 'branch_administrator_disconnected');
      assert.equal(revCheck.in_revoked_registry, true);
    });

    // -------------------------------------------------------------------------
    // TEST 7: `branch-feedback-sync` Branch Isolation, Zero Dispenser Echo,
    //         Pagination, Nullable Ratings & Real Universal `reconcileCloudFeedbackPull`
    // -------------------------------------------------------------------------
    await runTest('7. branch-feedback-sync enforces cross-branch isolation, excludes branch_sync dispenser events, paginates cleanly, and reconciles cleanly via Universal feedbackService', async () => {
      assert.ok(existsSync(UNIVERSAL_MAPPER_PATH), 'Universal branchEventMapper.js must exist');
      assert.ok(existsSync(UNIVERSAL_FB_SERVICE_PATH), 'Universal feedbackService.js must exist');
      assert.ok(existsSync(UNIVERSAL_PG_PATH), 'Universal pg module must exist');

      const universalMapper = require(UNIVERSAL_MAPPER_PATH);
      const universalFeedbackService = require(UNIVERSAL_FB_SERVICE_PATH);
      const { Pool } = require(UNIVERSAL_PG_PATH);

      // Bootstrap ephemeral Universal branch database so we can test REAL Universal publishing & cloud pull!
      const universalDbName = 'universal_branch_alpha_test';
      bootstrapUniversalBranchDb(pg, universalDbName);
      universalPool = new Pool({
        host: '127.0.0.1',
        port: pg.port,
        user: 'postgres',
        database: universalDbName,
        max: 4,
      });

      // 7a. Citizen submits Cloud QR feedback #1 on Branch A BEFORE Branch A has published any custom questionnaire
      //     (uses Portal default fallback questionnaire + includes phone/email PII in free-text comment)
      const ticketA1 = randomUUID();
      const tokenA1 = 'qr_opaque_token_alpha_001_secure_987654321';
      const tokenHashA1 = sha256Hex(tokenA1);
      const idempQrA1 = randomUUID();

      pg.execSql(`
        insert into public.branch_current_tickets (
          branch_id, ticket_id, ticket_number, department_id, status, issued_at,
          qr_token_hash, qr_token_created_at, aggregate_sequence
        ) values (
          '${BRANCH_A}', '${ticketA1}', 'A001', '${DEPT_A}', 'completed', now(),
          '${tokenHashA1}', now(), 1
        );
      `);

      // Mirror ticket A001 into Universal local DB so FK link succeeds during pull
      await universalPool!.query(
        `INSERT INTO tickets (id, ticket_number, department_id, status, qr_token_hash, qr_token_created_at)
         VALUES ($1, 'A001', $2, 'completed', $3, NOW())`,
        [ticketA1, DEPT_A, tokenHashA1],
      );

      const pubSubA1 = pg.queryJson<{ success: boolean }>(`
        begin;
        set local role service_role;
        select public.public_submit_branch_feedback(
          'BR_A',
          'A001',
          '${tokenHashA1}',
          null,
          null,
          'en',
          jsonb_build_array(
            jsonb_build_object('question_key', 'overall_experience', 'question_type', 'emoji', 'numeric_value', 2),
            jsonb_build_object('question_key', 'staff_courtesy', 'question_type', 'rating', 'numeric_value', 2),
            jsonb_build_object('question_key', 'comments', 'question_type', 'free_text', 'text_value', 'Long wait! Contact me at 03001234567 or citizen@example.org')
          ),
          null,
          '{}'::text[],
          null,
          'mobile_qr',
          '${idempQrA1}'::uuid,
          '198.51.100.10'
        )::text;
        commit;
      `);
      assert.equal(pubSubA1.success, true);

      // 7b. Branch A creates & publishes an UNRATED custom questionnaire (yes_no + free_text only) in Universal,
      //     maps the outbox row with Universal's REAL branchEventMapper, and ingests it into Portal!
      const createdForm = await universalFeedbackService.createBranchQuestionnaire(
        {
          code: 'alpha-quick-check',
          isDefault: true,
          title: { en: 'Alpha Quick Check', ur: 'الفا فارم' },
          channels: ['qr', 'dispenser'],
          questions: [
            {
              questionKey: 'process_clear',
              questionType: 'yes_no',
              isRequired: true,
              isEnabled: true,
              isPrimaryScore: true,
              label: { en: 'Was the attestation process clear?', ur: 'کیا طریقہ کار واضح تھا؟' },
              config: { positiveValue: true },
            },
            {
              questionKey: 'extra_notes',
              questionType: 'free_text',
              isRequired: false,
              isEnabled: true,
              label: { en: 'Suggestions', ur: 'تجاویز' },
              config: { maxLength: 500 },
            },
          ],
        },
        null,
        universalPool,
      );
      const publishedForm = await universalFeedbackService.publishQuestionnaire(
        createdForm.id,
        null,
        universalPool,
      );

      const { rows: outboxRows } = await universalPool!.query(
        `SELECT * FROM sync_outbox WHERE entity_type = 'feedback_questionnaire' AND entity_id = $1 ORDER BY id DESC LIMIT 1`,
        [publishedForm.id],
      );
      assert.equal(outboxRows.length, 1);

      const mappedPublishEvent = universalMapper.mapOutboxToDomainEvent(outboxRows[0], {
        branchId: BRANCH_A,
        installationId: INST_A_PRIMARY,
        timezone: 'Asia/Karachi',
      });
      assert.ok(mappedPublishEvent);

      const ingestPubRes = await ingestHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-sync-ingest`, {
          method: 'POST',
          headers: { 'x-branch-key': rotatedKeyA2, 'content-type': 'application/json' },
          body: JSON.stringify([mappedPublishEvent]),
        }),
      );
      assert.equal(ingestPubRes.status, 200);

      // Verify Portal projected exact version_id onto branch_feedback_questionnaires
      const projectedVer = pg.queryJson<{ version_id: string | null }>(`
        select jsonb_build_object('version_id', version_id)::text
        from public.branch_feedback_questionnaires
        where branch_id = '${BRANCH_A}' and questionnaire_id = '${publishedForm.id}';
      `);
      assert.equal(
        projectedVer.version_id,
        publishedForm.activeVersion.id,
        'branch_feedback_questionnaires must capture Universal version_id',
      );

      // 7c. Citizen submits Cloud QR feedback #2 on Branch A against Branch A's custom unrated questionnaire
      const idempQrA2 = randomUUID();
      const pubSubA2 = pg.queryJson<{ success: boolean }>(`
        begin;
        set local role service_role;
        select public.public_submit_branch_feedback(
          'BR_A',
          null,
          null,
          'alpha-quick-check',
          1,
          'ur',
          jsonb_build_array(
            jsonb_build_object('question_key', 'process_clear', 'question_type', 'yes_no', 'boolean_value', true),
            jsonb_build_object('question_key', 'extra_notes', 'question_type', 'free_text', 'text_value', 'Smooth process CNIC 35202-1234567-1')
          ),
          null,
          '{}'::text[],
          null,
          'mobile_qr',
          '${idempQrA2}'::uuid,
          '198.51.100.11'
        )::text;
        commit;
      `);
      assert.equal(pubSubA2.success, true);

      // 7d. Branch A also ingests a local DISPENSER feedback submission via branch-sync-ingest -> MUST NOT echo in branch-feedback-sync!
      const dispenserSub = await universalFeedbackService.submitFeedbackSubmission(
        {
          questionnaireId: publishedForm.id,
          questionnaireVersionId: publishedForm.activeVersion.id,
          departmentId: DEPT_A,
          language: 'en',
          answers: {
            process_clear: true,
            extra_notes: 'Submitted on branch kiosk',
          },
        },
        universalPool,
      );
      const { rows: dispOutbox } = await universalPool!.query(
        `SELECT * FROM sync_outbox WHERE entity_type = 'feedback_submission' AND entity_id = $1 LIMIT 1`,
        [dispenserSub.submissionId],
      );
      const mappedDispEvent = universalMapper.mapOutboxToDomainEvent(dispOutbox[0], {
        branchId: BRANCH_A,
        installationId: INST_A_PRIMARY,
        timezone: 'Asia/Karachi',
      });
      const ingestDispRes = await ingestHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-sync-ingest`, {
          method: 'POST',
          headers: { 'x-branch-key': rotatedKeyA2, 'content-type': 'application/json' },
          body: JSON.stringify([mappedDispEvent]),
        }),
      );
      assert.equal(ingestDispRes.status, 200);

      // 7e. Citizen submits Cloud QR feedback on BRANCH B -> MUST NOT appear in Branch A's pull!
      const idempQrB1 = randomUUID();
      const pubSubB1 = pg.queryJson<{ success: boolean }>(`
        begin;
        set local role service_role;
        select public.public_submit_branch_feedback(
          'BR_B',
          null,
          null,
          null,
          null,
          'en',
          jsonb_build_array(
            jsonb_build_object('question_key', 'overall_experience', 'question_type', 'emoji', 'numeric_value', 5),
            jsonb_build_object('question_key', 'staff_courtesy', 'question_type', 'rating', 'numeric_value', 5)
          ),
          null,
          '{}'::text[],
          null,
          'mobile_qr',
          '${idempQrB1}'::uuid,
          '198.51.100.22'
        )::text;
        commit;
      `);
      assert.equal(pubSubB1.success, true);

      // 7f. Validate query parameter error handling on branch-feedback-sync
      for (const badQuery of ['limit=0', 'limit=-5', 'limit=abc', 'qr_since=not-a-date', 'templates_since=bad']) {
        const badRes = await feedbackSyncHandler(
          new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync?${badQuery}`, {
            method: 'GET',
            headers: { 'x-branch-key': rotatedKeyA2 },
          }),
        );
        assert.equal(badRes.status, 400, `Expected 400 for query ?${badQuery}`);
      }

      // 7g. Paginated pull for Branch A (limit=1 -> page 1, then page 2 with cursors, then page 3 empty)
      //     Also verify read-only behavior (branch_installations untouched).
      const instBeforePull = pg.queryJson<Record<string, unknown>>(`
        select row_to_json(t)::text from (
          select updated_at, last_heartbeat_at, last_ingested_at
          from public.branch_installations where id = '${INST_A_PRIMARY}'
        ) t;
      `);

      const page1Res = await feedbackSyncHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync?limit=1`, {
          method: 'GET',
          headers: { 'x-branch-key': rotatedKeyA2 },
        }),
      );
      assert.equal(page1Res.status, 200);
      const page1 = (await page1Res.json()) as {
        success: boolean;
        globalTemplates: Array<Record<string, unknown>>;
        qrSubmissions: Array<Record<string, unknown>>;
        templatesCursor: string | null;
        qrCursor: string | null;
      };

      const instAfterPull = pg.queryJson<Record<string, unknown>>(`
        select row_to_json(t)::text from (
          select updated_at, last_heartbeat_at, last_ingested_at
          from public.branch_installations where id = '${INST_A_PRIMARY}'
        ) t;
      `);
      assert.deepEqual(instAfterPull, instBeforePull, 'branch-feedback-sync must not mutate branch_installations');

      assert.equal(page1.success, true);
      assert.equal(page1.globalTemplates.length, 1);
      assert.equal(page1.globalTemplates[0].code, 'ho-default-service-feedback');
      assert.equal(page1.qrSubmissions.length, 1);
      assert.equal(page1.qrSubmissions[0].idempotencyKey, idempQrA1);
      assert.equal(page1.qrSubmissions[0].branchId, BRANCH_A);
      assert.equal(page1.qrSubmissions[0].ticketId, ticketA1);
      assert.equal(page1.qrSubmissions[0].departmentNameSnapshot, 'Attestation Alpha');
      assert.equal(page1.qrSubmissions[0].isComplaint, true);
      assert.equal(page1.qrSubmissions[0].complaintStatus, 'open');
      // Verify phone & email PII redacted from pulled answer textValue
      const p1RawJson = JSON.stringify(page1.qrSubmissions[0]);
      assert.ok(!p1RawJson.includes('03001234567'), 'Phone number must be redacted');
      assert.ok(!p1RawJson.includes('citizen@example.org'), 'Email must be redacted');
      assert.ok(page1.templatesCursor && page1.qrCursor);

      // Reconcile Page 1 directly into Universal's real PostgreSQL DB!
      const outboxBeforeReconcile = await universalPool!.query('SELECT COUNT(*)::int AS c FROM sync_outbox');
      const rec1 = await universalFeedbackService.reconcileCloudFeedbackPull(
        {
          globalTemplates: page1.globalTemplates,
          qrSubmissions: page1.qrSubmissions,
          templatesCursor: page1.templatesCursor,
          qrCursor: page1.qrCursor,
        },
        universalPool,
      );
      assert.equal(rec1.templatesUpserted, 1, 'Universal must upsert global template');
      assert.equal(rec1.qrSubmissionsUpserted, 1, 'Universal must upsert QR submission #1');

      // Page 2 using cursors from Page 1 -> 0 new templates, 1 remaining QR submission (#2, unrated custom form)
      const page2Url = new URL(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`);
      page2Url.searchParams.set('templates_since', page1.templatesCursor!);
      page2Url.searchParams.set('qr_since', page1.qrCursor!);
      page2Url.searchParams.set('limit', '50');

      const page2Res = await feedbackSyncHandler(
        new Request(page2Url.toString(), {
          method: 'GET',
          headers: { 'x-branch-key': rotatedKeyA2 },
        }),
      );
      assert.equal(page2Res.status, 200);
      const page2 = (await page2Res.json()) as {
        success: boolean;
        globalTemplates: Array<Record<string, unknown>>;
        qrSubmissions: Array<Record<string, unknown>>;
        templatesCursor: string | null;
        qrCursor: string | null;
      };
      assert.equal(page2.globalTemplates.length, 0);
      assert.equal(
        page2.qrSubmissions.length,
        1,
        'Page 2 must contain only Branch A cloud QR #2 (zero dispenser echo, zero Branch B leakage)',
      );
      assert.equal(page2.qrSubmissions[0].idempotencyKey, idempQrA2);
      assert.equal(page2.qrSubmissions[0].questionnaireId, publishedForm.id);
      assert.equal(page2.qrSubmissions[0].questionnaireVersionId, publishedForm.activeVersion.id);
      assert.equal(
        page2.qrSubmissions[0].ratingEquivalent,
        null,
        'Unrated yes/no questionnaire must preserve null ratingEquivalent without inventing ratings',
      );
      assert.equal(page2.qrSubmissions[0].overallScore, 100);
      assert.ok(!JSON.stringify(page2.qrSubmissions[0]).includes('35202-1234567-1'));

      const rec2 = await universalFeedbackService.reconcileCloudFeedbackPull(
        {
          globalTemplates: page2.globalTemplates,
          qrSubmissions: page2.qrSubmissions,
          templatesCursor: page2.templatesCursor,
          qrCursor: page2.qrCursor,
        },
        universalPool,
      );
      assert.equal(rec2.templatesUpserted, 0);
      assert.equal(rec2.qrSubmissionsUpserted, 1, 'Universal must upsert custom-form QR submission #2');

      const outboxAfterReconcile = await universalPool!.query('SELECT COUNT(*)::int AS c FROM sync_outbox');
      assert.equal(
        outboxAfterReconcile.rows[0].c,
        outboxBeforeReconcile.rows[0].c,
        'Cloud feedback pull must produce ZERO outbox echo on Universal',
      );

      // Page 3 with updated cursor -> 0 items
      const page3Url = new URL(`${GATEWAY_URL}/functions/v1/branch-feedback-sync`);
      page3Url.searchParams.set('templates_since', page2.templatesCursor!);
      page3Url.searchParams.set('qr_since', page2.qrCursor!);
      const page3Res = await feedbackSyncHandler(
        new Request(page3Url.toString(), {
          method: 'GET',
          headers: { 'x-branch-key': rotatedKeyA2 },
        }),
      );
      assert.equal(page3Res.status, 200);
      const page3 = (await page3Res.json()) as { qrSubmissions: unknown[]; globalTemplates: unknown[] };
      assert.equal(page3.qrSubmissions.length, 0);
      assert.equal(page3.globalTemplates.length, 0);

      // 7h. Branch B pulling with KEY_B_PRIMARY sees ONLY Branch B's QR submission (idempQrB1) and ZERO of Branch A's!
      const branchBRes = await feedbackSyncHandler(
        new Request(`${GATEWAY_URL}/functions/v1/branch-feedback-sync?limit=50`, {
          method: 'GET',
          headers: { 'x-branch-key': KEY_B_PRIMARY },
        }),
      );
      assert.equal(branchBRes.status, 200);
      const branchBBody = (await branchBRes.json()) as {
        branch_id: string;
        qrSubmissions: Array<Record<string, unknown>>;
      };
      assert.equal(branchBBody.branch_id, BRANCH_B);
      assert.equal(branchBBody.qrSubmissions.length, 1);
      assert.equal(branchBBody.qrSubmissions[0].idempotencyKey, idempQrB1);
      assert.equal(branchBBody.qrSubmissions[0].branchId, BRANCH_B);
    });
  } finally {
    if (universalPool) {
      await universalPool.end().catch(() => {});
    }
    pg.stop();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed.\n`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

await main();
