/**
 * Local PostgreSQL + Edge Function Handler verification suite for
 * C-4 Remediation Phase 1: Gateway Watermarks & Protocol Protection
 *
 * Spins up an ephemeral local PostgreSQL 15 instance in os.tmpdir() on a random
 * loopback port, applies ALL real repository SQL migrations including
 * `20261214000300_gateway_watermarks_and_protocol_ratchet.sql`, wires the real
 * `branch-sync-watermarks` and `branch-sync-ingest` Edge Function handlers to
 * that local PostgreSQL instance, and verifies:
 *
 *  1. `supabase/config.toml` regression (`verify_jwt = false` for `branch-sync-ingest`
 *     and `branch-sync-watermarks`, `verify_jwt = true` preserved for `admin-invite-user`)
 *  2. BIGINT aggregate sequence columns, read-only STABLE watermark RPC, ACLs, and
 *     password-only auth preservation
 *  3. `branch-sync-watermarks` strict `x-branch-key`-only auth (rejects missing/short/invalid,
 *     rejects `Authorization: Bearer` without `x-branch-key`, rejects suspended/revoked,
 *     rejects non-GET verbs, performs zero DB mutations)
 *  4. Branch isolation (each key sees strictly its own branch; spoofed `?branch_id` /
 *     `?installation_id` rejected with 403; C-1 cross-branch ingest spoofing still 403)
 *  5. Authoritative watermark correctness across ALL 5 aggregate categories
 *     (counters, departments, tickets, questionnaires, feedback complaints) including
 *     BIGINT values exceeding 32-bit INT4 max (`> 2,147,483,647`)
 *  6. Backward-compatible v1/v2 sync protocol ratchet (v1 accepted until installation
 *     successfully uses v2; failed v2 does not ratchet; per-installation scope)
 *  7. Downgrade rejection with HTTP 403 without revoking credentials or quarantining
 *     events (same key continues working for v2 immediately afterward)
 *  8. Safe stale-sequence reporting and recovery without losing events through
 *     `ingested_events(event_id)` idempotency (all-stale 409, mixed 200 with FIFO
 *     deferral, re-sequenced retry using exact same `event_id`s succeeds cleanly,
 *     post-accept duplicate replay returns duplicate without false stale conflict)
 *  9. C-2 poison-pill PII isolation preserved under protocol v2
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
  createBranchSyncWatermarksHandler,
  type WatermarkInstallationRecord,
  type WatermarksDbClient,
} from '../supabase/functions/branch-sync-watermarks/handler.ts';
import {
  createBranchSyncIngestHandler,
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
const CONFIG_TOML_PATH = join(REPO_ROOT, 'supabase', 'config.toml');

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

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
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
const INST_A_PRIMARY = 'aaaaaaaa-1111-4111-8111-111111111111';
const INST_A_SECONDARY = 'aaaaaaaa-2222-4222-8222-222222222222';
const INST_A_SUSPENDED = 'aaaaaaaa-3333-4333-8333-333333333333';
const INST_A_REVOKED = 'aaaaaaaa-4444-4444-8444-444444444444';
const INST_B_PRIMARY = 'bbbbbbbb-1111-4111-8111-111111111111';

const KEY_A_PRIMARY = 'inst_live_alpha_primary_key_0123456789abcdef0123456789abcdef';
const KEY_A_SECONDARY = 'inst_live_alpha_second_key_fedcba9876543210fedcba9876543210';
const KEY_A_SUSPENDED = 'inst_live_alpha_suspend_key_11112222333344445555666677778888';
const KEY_A_REVOKED = 'inst_live_alpha_revoked_key_9999aaaabbbbccccddddeeeeffff0000';
const KEY_B_PRIMARY = 'inst_live_beta_primary_key_abcdef0123456789abcdef0123456789';

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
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

function seedFixtures(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_A}', 'BR_A', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_B}', 'BR_B', 'Branch Beta', 'active', 'Asia/Karachi');

    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash
    ) values
      ('${INST_A_PRIMARY}', '${BRANCH_A}', 'alpha-main', 'Alpha Main', 'active', 'inst_live_alpha1', '${sha256Hex(KEY_A_PRIMARY)}'),
      ('${INST_A_SECONDARY}', '${BRANCH_A}', 'alpha-backup', 'Alpha Backup', 'active', 'inst_live_alpha2', '${sha256Hex(KEY_A_SECONDARY)}'),
      ('${INST_A_SUSPENDED}', '${BRANCH_A}', 'alpha-susp', 'Alpha Suspended', 'suspended', 'inst_live_susp1', '${sha256Hex(KEY_A_SUSPENDED)}'),
      ('${INST_A_REVOKED}', '${BRANCH_A}', 'alpha-rev', 'Alpha Revoked', 'revoked', 'inst_live_revk1', '${sha256Hex(KEY_A_REVOKED)}'),
      ('${INST_B_PRIMARY}', '${BRANCH_B}', 'beta-main', 'Beta Main', 'active', 'inst_live_beta1', '${sha256Hex(KEY_B_PRIMARY)}');
  `);
}

function createPgBackedClients(pg: EphemeralLocalPostgres): {
  watermarksClient: WatermarksDbClient;
  ingestClient: IngestDbClient;
} {
  const findInstallation = async (apiKeyHash: string) => {
    const res = pg.queryJsonWithPgError<WatermarkInstallationRecord | null>(`
      begin;
      set local role service_role;
      select coalesce((
        select row_to_json(t)::text
        from (
          select id, branch_id, installation_code, display_name, status::text as status,
                 sync_protocol_version, sync_protocol_upgraded_at
          from public.branch_installations
          where api_key_hash = ${sqlLiteral(apiKeyHash)}
        ) t
      ), 'null');
      commit;
    `);
    return {
      data: res.data,
      error: res.error,
    };
  };

  const watermarksClient: WatermarksDbClient = {
    findInstallationByKeyHash: findInstallation,
    async getWatermarks(installationId: string) {
      return pg.queryJsonWithPgError<Record<string, unknown>>(`
        begin;
        set local role service_role;
        select public.get_branch_sync_watermarks(${sqlLiteral(installationId)}::uuid)::text;
        commit;
      `);
    },
  };

  const ingestClient: IngestDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return {
        data: res.data as IngestInstallationRecord | null,
        error: res.error,
      };
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      assert.ok(fn === 'ingest_branch_event_batch' || fn === 'record_branch_heartbeat', `Unexpected RPC ${fn}`);
      const instId = String(args.p_installation_id);
      const eventsJson = JSON.stringify(args.p_events ?? []);
      const clientIp = args.p_client_ip ? sqlLiteral(String(args.p_client_ip)) : 'NULL';
      const proto = args.p_protocol_version === undefined ? '1' : String(Number(args.p_protocol_version));

      const res = pg.queryJsonWithPgError<Record<string, unknown>>(`
        begin;
        set local role service_role;
        do $$
        declare
          v_res jsonb;
        begin
          v_res := ${fn === 'record_branch_heartbeat'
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
      return res;
    },
  };

  return { watermarksClient, ingestClient };
}

function makeEvent(
  branchId: string,
  installationId: string,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  return {
    event_id: randomUUID(),
    branch_id: branchId,
    installation_id: installationId,
    aggregate_type: 'ticket',
    aggregate_id: randomUUID(),
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: '2026-12-14T10:00:00.000Z',
    actor: { type: 'branch_device', id: 'node_01' },
    metadata: { timezone: 'Asia/Karachi' },
    payload: {},
    ...overrides,
  };
}

async function main() {
  console.log('\n==========================================================================');
  console.log(' HEAD OFFICE PORTAL — C-4 PHASE 1 GATEWAY WATERMARKS & RATCHET TEST SUITE');
  console.log('==========================================================================\n');

  // ------------------------------------------------------------------------
  // TEST 1: supabase/config.toml 1:1 Edge Function configuration regression test
  // ------------------------------------------------------------------------
  await runTest('1. supabase/config.toml maps every supabase/functions/* directory 1:1 with exact verify_jwt settings', () => {
    const functionsRoot = join(REPO_ROOT, 'supabase', 'functions');
    const functionDirs = readdirSync(functionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== '_shared')
      .map((entry) => entry.name)
      .sort();

    assert.ok(functionDirs.length > 0, 'Expected Edge Function directories under supabase/functions/');

    const lines = readFileSync(CONFIG_TOML_PATH, 'utf8').split(/\r?\n/);
    const sectionCounts = new Map<string, number>();
    const verifyJwtCounts = new Map<string, number>();
    const functionJwtSettings = new Map<string, string>();
    let currentFn: string | null = null;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const sectionMatch = /^\[(.+)\]$/.exec(line);
      if (sectionMatch) {
        const fnMatch = /^functions\.([a-z0-9-]+)$/i.exec(sectionMatch[1].trim());
        currentFn = fnMatch ? fnMatch[1] : null;
        if (currentFn) {
          sectionCounts.set(currentFn, (sectionCounts.get(currentFn) ?? 0) + 1);
        }
        continue;
      }
      if (currentFn) {
        const kvMatch = /^verify_jwt\s*=\s*(true|false)(?:\s*#.*)?$/.exec(line);
        if (kvMatch) {
          verifyJwtCounts.set(currentFn, (verifyJwtCounts.get(currentFn) ?? 0) + 1);
          functionJwtSettings.set(currentFn, kvMatch[1]);
        }
      }
    }

    const expectedVerifyJwt: Record<string, 'true' | 'false'> = {
      'admin-invite-user': 'true',
      'admin-manage-user': 'true',
      'branch-activate': 'false',
      'branch-feedback-sync': 'false',
      'branch-revoke': 'false',
      'branch-rotate-key': 'false',
      'branch-sync-ingest': 'false',
      'branch-sync-watermarks': 'false',
      'public-feedback-config': 'false',
      'public-feedback-submit': 'false',
      'public-queue-track': 'false',
    };

    // Every Edge Function directory must have exactly one [functions.<name>] section and verify_jwt setting.
    for (const fnName of functionDirs) {
      assert.equal(
        sectionCounts.get(fnName) ?? 0,
        1,
        `Edge Function '${fnName}' must have exactly one [functions.${fnName}] section in supabase/config.toml`,
      );
      assert.equal(
        verifyJwtCounts.get(fnName) ?? 0,
        1,
        `Edge Function '${fnName}' must define verify_jwt exactly once in supabase/config.toml`,
      );
      assert.ok(
        Object.prototype.hasOwnProperty.call(expectedVerifyJwt, fnName),
        `Unexpected Edge Function directory '${fnName}' is missing an explicit expected verify_jwt policy in Test 1`,
      );
      assert.equal(
        functionJwtSettings.get(fnName),
        expectedVerifyJwt[fnName],
        `${fnName} must have verify_jwt = ${expectedVerifyJwt[fnName]} in supabase/config.toml`,
      );
    }

    // No orphan [functions.<name>] entries for nonexistent function directories.
    const configuredFns = [...sectionCounts.keys()].sort();
    assert.deepEqual(
      configuredFns,
      functionDirs,
      'supabase/config.toml [functions.*] entries must match supabase/functions/* directories 1:1',
    );
  });

  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms-portal-c4-phase1-pg-'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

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

    seedFixtures(pg);

    const { watermarksClient, ingestClient } = createPgBackedClients(pg);
    const watermarksHandler = createBranchSyncWatermarksHandler({
      createDbClient: () => watermarksClient,
    });
    const ingestHandler = createBranchSyncIngestHandler({
      createDbClient: () => ingestClient,
    });

    // ----------------------------------------------------------------------
    // TEST 2: BIGINT catalog check, ACLs, single overload, password-only auth
    // ----------------------------------------------------------------------
    await runTest('2. Schema BIGINT invariants, RPC ACLs, 3-arg compatibility, and password-only auth are preserved', () => {
      const catalogCheck = pg.queryJson<{
        column_types: Record<string, string>;
        wm_privs: { anon: boolean; auth: boolean; service: boolean; volatile: string };
        ingest_privs: { anon: boolean; auth: boolean; service: boolean; overloads: number };
      }>(`
        select jsonb_build_object(
          'column_types', (
            select jsonb_object_agg(c.relname, format_type(a.atttypid, a.atttypmod))
            from pg_catalog.pg_attribute a
            join pg_catalog.pg_class c on c.oid = a.attrelid
            join pg_catalog.pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public'
              and a.attname = 'aggregate_sequence'
              and not a.attisdropped
          ),
          'wm_privs', jsonb_build_object(
            'anon', has_function_privilege('anon', 'public.get_branch_sync_watermarks(uuid)', 'EXECUTE'),
            'auth', has_function_privilege('authenticated', 'public.get_branch_sync_watermarks(uuid)', 'EXECUTE'),
            'service', has_function_privilege('service_role', 'public.get_branch_sync_watermarks(uuid)', 'EXECUTE'),
            'volatile', (select provolatile::text from pg_proc where oid = 'public.get_branch_sync_watermarks(uuid)'::regprocedure)
          ),
          'ingest_privs', jsonb_build_object(
            'anon', has_function_privilege('anon', 'public.ingest_branch_event_batch(uuid,jsonb,text,integer)', 'EXECUTE'),
            'auth', has_function_privilege('authenticated', 'public.ingest_branch_event_batch(uuid,jsonb,text,integer)', 'EXECUTE'),
            'service', has_function_privilege('service_role', 'public.ingest_branch_event_batch(uuid,jsonb,text,integer)', 'EXECUTE'),
            'overloads', (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'ingest_branch_event_batch')
          )
        )::text;
      `);

      for (const tbl of [
        'ingested_events',
        'branch_current_counters',
        'branch_current_tickets',
        'branch_departments',
        'branch_feedback_questionnaires',
        'branch_feedback',
      ]) {
        assert.equal(catalogCheck.column_types[tbl], 'bigint', `${tbl}.aggregate_sequence must be bigint`);
      }
      assert.equal(catalogCheck.wm_privs.anon, false);
      assert.equal(catalogCheck.wm_privs.auth, false);
      assert.equal(catalogCheck.wm_privs.service, true);
      assert.equal(catalogCheck.wm_privs.volatile, 's', 'get_branch_sync_watermarks must be STABLE');
      assert.equal(catalogCheck.ingest_privs.anon, false);
      assert.equal(catalogCheck.ingest_privs.auth, false);
      assert.equal(catalogCheck.ingest_privs.service, true);
      assert.equal(catalogCheck.ingest_privs.overloads, 1);

      // Verify legacy 3-argument SQL call still resolves cleanly
      const legacyCall = pg.queryJson<{ success: boolean; protocol_version: number }>(`
        begin;
        set local role service_role;
        select public.ingest_branch_event_batch(
          '${INST_A_SECONDARY}'::uuid,
          '[]'::jsonb,
          '127.0.0.1'
        )::text;
        commit;
      `);
      assert.equal(legacyCall.success, true);
      assert.equal(legacyCall.protocol_version, 1);

      // Verify password-only auth (private.is_aal_sufficient) remains intact
      const testUid = '99999999-9999-4999-8999-999999999999';
      const aalCheck = pg.queryJson<{ aal1: boolean; missing_aal: boolean; anon_aal1: boolean }>(`
        begin;
        insert into auth.users (id, email, email_confirmed_at)
        values ('${testUid}', 'phase1-check@qms.local', now())
        on conflict (id) do nothing;
        insert into public.profiles (id, display_name, is_active)
        values ('${testUid}', 'Phase 1 Check', true)
        on conflict (id) do update set is_active = true;
        select jsonb_build_object(
          'aal1', (
            select private.is_aal_sufficient()
            from (select set_config('request.jwt.claims', json_build_object('sub', '${testUid}', 'role', 'authenticated', 'aal', 'aal1')::text, true)) s
          ),
          'missing_aal', (
            select private.is_aal_sufficient()
            from (select set_config('request.jwt.claims', json_build_object('sub', '${testUid}', 'role', 'authenticated')::text, true)) s
          ),
          'anon_aal1', (
            select private.is_aal_sufficient()
            from (select set_config('request.jwt.claims', json_build_object('sub', '${testUid}', 'role', 'anon', 'aal', 'aal1')::text, true)) s
          )
        )::text;
        rollback;
      `);
      assert.equal(aalCheck.aal1, true, 'Active confirmed user at aal1 must remain permitted');
      assert.equal(aalCheck.missing_aal, false, 'Missing aal claim must fail closed');
      assert.equal(aalCheck.anon_aal1, false, 'Anon role must fail closed');
    });

    // ----------------------------------------------------------------------
    // TEST 3: branch-sync-watermarks strict x-branch-key auth & read-only check
    // ----------------------------------------------------------------------
    await runTest('3. branch-sync-watermarks enforces strict x-branch-key auth, GET-only, and zero DB mutations', async () => {
      // Method rejection
      const postRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'POST',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(postRes.status, 405);
      assert.equal(postRes.headers.get('allow'), 'GET, OPTIONS');

      // Missing key -> 401
      const noKeyRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
        }),
      );
      assert.equal(noKeyRes.status, 401);

      // Authorization: Bearer with valid branch key (WITHOUT x-branch-key) -> MUST be rejected 401!
      const bearerOnlyRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { authorization: `Bearer ${KEY_A_PRIMARY}` },
        }),
      );
      assert.equal(bearerOnlyRes.status, 401, 'branch-sync-watermarks must NOT accept Authorization Bearer fallback');

      // Unknown key -> 401
      const badKeyRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': 'inst_live_invalid_key_00000000000000000000000000000000' },
        }),
      );
      assert.equal(badKeyRes.status, 401);

      // Suspended key -> 403
      const suspRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_SUSPENDED },
        }),
      );
      assert.equal(suspRes.status, 403);
      assert.equal((await suspRes.json()).code, 'INSTALLATION_SUSPENDED');

      // Revoked key -> 403
      const revRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_REVOKED },
        }),
      );
      assert.equal(revRes.status, 403);
      assert.equal((await revRes.json()).code, 'INSTALLATION_REVOKED');

      // Snapshot branch_installations state before valid GET
      const before = pg.queryJson<{
        last_heartbeat_at: string | null;
        last_ingested_at: string | null;
        sync_protocol_version: number;
        updated_at: string;
      }>(`
        select row_to_json(t)::text from (
          select last_heartbeat_at, last_ingested_at, sync_protocol_version, updated_at
          from public.branch_installations where id = '${INST_A_PRIMARY}'
        ) t;
      `);

      const okRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as Record<string, unknown>;
      assert.equal(okBody.success, true);
      assert.equal(okBody.branch_id, BRANCH_A);
      assert.equal(okBody.installation_id, INST_A_PRIMARY);
      assert.equal(okBody.sync_protocol_version, 1);

      const after = pg.queryJson<{
        last_heartbeat_at: string | null;
        last_ingested_at: string | null;
        sync_protocol_version: number;
        updated_at: string;
      }>(`
        select row_to_json(t)::text from (
          select last_heartbeat_at, last_ingested_at, sync_protocol_version, updated_at
          from public.branch_installations where id = '${INST_A_PRIMARY}'
        ) t;
      `);
      assert.deepEqual(after, before, 'Read-only watermarks endpoint must not mutate installation rows');
    });

    // ----------------------------------------------------------------------
    // TEST 4 & 5: Watermark correctness across all 5 aggregate types (BIGINT) & branch isolation
    // ----------------------------------------------------------------------
    const counterA = randomUUID();
    const deptA = randomUUID();
    const ticketA = randomUUID();
    const questionnaireA = randomUUID();
    const complaintA = randomUUID();

    const counterB = randomUUID();
    const deptB = randomUUID();
    const ticketB = randomUUID();
    const questionnaireB = randomUUID();
    const complaintB = randomUUID();

    const COUNTER_A_SEQ = 1_765_700_000_800; // > INT4 max (epoch-ms style BIGINT)
    const DEPT_A_SEQ = 5_000_000_042; // > INT4 max
    const TICKET_A_SEQ = 1_765_700_000_500; // > INT4 max
    const QUESTIONNAIRE_A_SEQ = 3_000_000_007; // > INT4 max
    const COMPLAINT_A_SEQ = 4_000_000_011; // > INT4 max

    await runTest('4. Watermarks return exact BIGINT maxima for counters, departments, tickets, questionnaires, and feedback complaints with strict branch isolation', async () => {
      // Seed Branch A via v1 publisher (no protocol header -> backward compatible v1)
      const branchAEvents = [
        makeEvent(BRANCH_A, INST_A_PRIMARY, {
          aggregate_type: 'counter',
          aggregate_id: counterA,
          aggregate_sequence: COUNTER_A_SEQ,
          event_type: 'counter.status_changed',
          payload: { counter_number: 1, counter_name: 'Counter 1', status: 'online' },
        }),
        makeEvent(BRANCH_A, INST_A_PRIMARY, {
          aggregate_type: 'department',
          aggregate_id: deptA,
          aggregate_sequence: DEPT_A_SEQ,
          event_type: 'department.updated',
          payload: { department_name: 'Attestation', code: 'ATT', prefix: 'ATT', active: true },
        }),
        makeEvent(BRANCH_A, INST_A_PRIMARY, {
          aggregate_type: 'ticket',
          aggregate_id: ticketA,
          aggregate_sequence: TICKET_A_SEQ,
          event_type: 'ticket.created',
          payload: { ticket_id: ticketA, ticket_number: 'A101', department_id: deptA },
        }),
        makeEvent(BRANCH_A, INST_A_PRIMARY, {
          aggregate_type: 'feedback_questionnaire',
          aggregate_id: questionnaireA,
          aggregate_sequence: QUESTIONNAIRE_A_SEQ,
          event_type: 'feedback.questionnaire_published',
          schema_version: '2.0.0',
          payload: {
            questionnaire: { code: 'q-main', is_default: true, is_active: true, default_language: 'en' },
            version: { version_number: 2, status: 'published', title: { en: 'Main Survey' } },
            questions: [],
          },
        }),
        makeEvent(BRANCH_A, INST_A_PRIMARY, {
          aggregate_type: 'feedback_submission',
          aggregate_id: complaintA,
          aggregate_sequence: COMPLAINT_A_SEQ - 1,
          event_type: 'feedback.submission_created',
          schema_version: '2.0.0',
          payload: {
            submission_id: complaintA,
            department_id: deptA,
            is_complaint: true,
            complaint_reasons: ['waiting_time'],
            overall_score: 20,
            channel: 'dispenser_kiosk',
          },
        }),
        makeEvent(BRANCH_A, INST_A_PRIMARY, {
          aggregate_type: 'feedback_complaint',
          aggregate_id: complaintA,
          aggregate_sequence: COMPLAINT_A_SEQ,
          event_type: 'feedback.complaint_status_updated',
          schema_version: '2.0.0',
          payload: {
            submission_id: complaintA,
            complaint_status: 'in_review',
          },
        }),
      ];

      const ingestARes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
          },
          body: JSON.stringify(branchAEvents),
        }),
      );
      assert.equal(ingestARes.status, 200);
      const ingestABody = (await ingestARes.json()) as Record<string, unknown>;
      assert.equal(ingestABody.accepted_count, 6);
      assert.equal(ingestABody.protocol_version, 1);
      assert.equal(ingestABody.min_protocol_version, 1);

      // Seed Branch B with distinct aggregates & sequences
      const branchBEvents = [
        makeEvent(BRANCH_B, INST_B_PRIMARY, {
          aggregate_type: 'counter',
          aggregate_id: counterB,
          aggregate_sequence: 910,
          event_type: 'counter.status_changed',
          payload: { counter_number: 2, counter_name: 'Beta C2', status: 'serving' },
        }),
        makeEvent(BRANCH_B, INST_B_PRIMARY, {
          aggregate_type: 'department',
          aggregate_id: deptB,
          aggregate_sequence: 920,
          event_type: 'department.created',
          payload: { department_name: 'Beta Dept', code: 'BD', prefix: 'B', active: true },
        }),
        makeEvent(BRANCH_B, INST_B_PRIMARY, {
          aggregate_type: 'ticket',
          aggregate_id: ticketB,
          aggregate_sequence: 930,
          event_type: 'ticket.created',
          payload: { ticket_id: ticketB, ticket_number: 'B001', department_id: deptB },
        }),
        makeEvent(BRANCH_B, INST_B_PRIMARY, {
          aggregate_type: 'feedback_questionnaire',
          aggregate_id: questionnaireB,
          aggregate_sequence: 940,
          event_type: 'feedback.questionnaire_published',
          schema_version: '2.0.0',
          payload: {
            questionnaire: { code: 'q-beta', is_default: true, is_active: true },
            version: { version_number: 1, status: 'published' },
            questions: [],
          },
        }),
        makeEvent(BRANCH_B, INST_B_PRIMARY, {
          aggregate_type: 'feedback_submission',
          aggregate_id: complaintB,
          aggregate_sequence: 949,
          event_type: 'feedback.submission_created',
          schema_version: '2.0.0',
          payload: {
            submission_id: complaintB,
            department_id: deptB,
            is_complaint: true,
            complaint_reasons: ['service_quality'],
            overall_score: 25,
            channel: 'dispenser_kiosk',
          },
        }),
        makeEvent(BRANCH_B, INST_B_PRIMARY, {
          aggregate_type: 'feedback_complaint',
          aggregate_id: complaintB,
          aggregate_sequence: 950,
          event_type: 'feedback.complaint_status_updated',
          schema_version: '2.0.0',
          payload: { complaint_status: 'resolved' },
        }),
      ];

      const ingestBRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_B_PRIMARY,
          },
          body: JSON.stringify(branchBEvents),
        }),
      );
      assert.equal(ingestBRes.status, 200);

      // Query Branch A watermarks
      const wmARes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(wmARes.status, 200);
      const wmA = (await wmARes.json()) as {
        branch_id: string;
        watermarks: {
          counters: Record<string, number>;
          departments: Record<string, number>;
          tickets: Record<string, number>;
          questionnaires: Record<string, number>;
          feedback_complaints: Record<string, number>;
        };
        summary: { global_max_sequence: number };
      };
      assert.equal(wmA.branch_id, BRANCH_A);
      assert.equal(wmA.watermarks.counters[counterA], COUNTER_A_SEQ);
      assert.equal(wmA.watermarks.departments[deptA], DEPT_A_SEQ);
      assert.equal(wmA.watermarks.tickets[ticketA], TICKET_A_SEQ);
      assert.equal(wmA.watermarks.questionnaires[questionnaireA], QUESTIONNAIRE_A_SEQ);
      assert.equal(wmA.watermarks.feedback_complaints[complaintA], COMPLAINT_A_SEQ);
      assert.equal(wmA.summary.global_max_sequence, COUNTER_A_SEQ);

      // Zero leakage of Branch B into Branch A
      assert.equal(wmA.watermarks.counters[counterB], undefined);
      assert.equal(wmA.watermarks.departments[deptB], undefined);
      assert.equal(wmA.watermarks.tickets[ticketB], undefined);
      assert.equal(wmA.watermarks.questionnaires[questionnaireB], undefined);
      assert.equal(wmA.watermarks.feedback_complaints[complaintB], undefined);

      // Query Branch B watermarks
      const wmBRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': KEY_B_PRIMARY },
        }),
      );
      assert.equal(wmBRes.status, 200);
      const wmB = (await wmBRes.json()) as typeof wmA;
      assert.equal(wmB.branch_id, BRANCH_B);
      assert.equal(wmB.watermarks.counters[counterB], 910);
      assert.equal(wmB.watermarks.departments[deptB], 920);
      assert.equal(wmB.watermarks.tickets[ticketB], 930);
      assert.equal(wmB.watermarks.questionnaires[questionnaireB], 940);
      assert.equal(wmB.watermarks.feedback_complaints[complaintB], 950);
      assert.equal(wmB.watermarks.tickets[ticketA], undefined, 'Branch A ticket must never leak to Branch B');

      // Cross-branch & cross-installation query spoofing on watermarks -> HTTP 403
      const spoofBranchRes = await watermarksHandler(
        new Request(
          `https://example.supabase.co/functions/v1/branch-sync-watermarks?branch_id=${BRANCH_B}`,
          { method: 'GET', headers: { 'x-branch-key': KEY_A_PRIMARY } },
        ),
      );
      assert.equal(spoofBranchRes.status, 403);
      assert.equal((await spoofBranchRes.json()).code, 'CROSS_BRANCH_ACCESS_REJECTED');

      const spoofInstRes = await watermarksHandler(
        new Request(
          `https://example.supabase.co/functions/v1/branch-sync-watermarks?installation_id=${INST_B_PRIMARY}`,
          { method: 'GET', headers: { 'x-branch-key': KEY_A_PRIMARY } },
        ),
      );
      assert.equal(spoofInstRes.status, 403);
      assert.equal((await spoofInstRes.json()).code, 'INSTALLATION_MISMATCH');

      // Verify complaint projection status updated cleanly
      const fbRow = pg.queryJson<{ complaint_status: string; aggregate_sequence: number }>(`
        select row_to_json(t)::text from (
          select complaint_status, aggregate_sequence
          from public.branch_feedback
          where branch_id = '${BRANCH_A}' and idempotency_key = '${complaintA}'
        ) t;
      `);
      assert.equal(fbRow.complaint_status, 'in_review');
      assert.equal(fbRow.aggregate_sequence, COMPLAINT_A_SEQ);
    });

    // ----------------------------------------------------------------------
    // TEST 5: Failed v2 attempts (PII 422 / all-stale 409) do NOT ratchet protocol
    // ----------------------------------------------------------------------
    await runTest('5. Failed v2 attempts (PII 422 and all-stale 409) do NOT prematurely ratchet installation to v2', async () => {
      // Attempt 1: v2 batch with only PII poison pill -> 422
      const piiEvent = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        payload: { ticket_number: 'P1', patient_phone: '03001234567' },
      });
      const piiRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([piiEvent]),
        }),
      );
      assert.equal(piiRes.status, 422);

      // Attempt 2: v2 batch with only stale event -> 409 (must NOT ratchet!)
      const staleProbe = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        aggregate_type: 'ticket',
        aggregate_id: ticketA,
        aggregate_sequence: 1,
        event_type: 'ticket.called',
        payload: { ticket_id: ticketA, ticket_number: 'A101', department_id: deptA },
      });
      const staleRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([staleProbe]),
        }),
      );
      assert.equal(staleRes.status, 409);

      // Verify installation is STILL at protocol v1 and accepts v1 heartbeat
      const v1Heartbeat = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
          },
          body: JSON.stringify([]),
        }),
      );
      assert.equal(v1Heartbeat.status, 200);
      assert.equal((await v1Heartbeat.json()).min_protocol_version, 1);
    });

    // ----------------------------------------------------------------------
    // TEST 6: Successful v2 ratchets installation; downgraded v1 gets HTTP 403
    //         without revoking credentials or quarantining events
    // ----------------------------------------------------------------------
    await runTest('6. Successful v2 ratchets INST_A_PRIMARY; downgraded v1 returns 403 without revoking credentials or quarantining events', async () => {
      // Invalid protocol header rejected with 400
      const invalidProtoRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '99',
          },
          body: JSON.stringify([]),
        }),
      );
      assert.equal(invalidProtoRes.status, 400);
      assert.equal((await invalidProtoRes.json()).code, 'INVALID_SYNC_PROTOCOL_VERSION');

      // Successful v2 event upgrades INST_A_PRIMARY to protocol v2
      const v2Ticket = randomUUID();
      const v2OkRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([
            makeEvent(BRANCH_A, INST_A_PRIMARY, {
              aggregate_type: 'ticket',
              aggregate_id: v2Ticket,
              aggregate_sequence: 1,
              event_type: 'ticket.created',
              payload: { ticket_id: v2Ticket, ticket_number: 'V201', department_id: deptA },
            }),
          ]),
        }),
      );
      assert.equal(v2OkRes.status, 200);
      const v2OkBody = (await v2OkRes.json()) as Record<string, unknown>;
      assert.equal(v2OkBody.accepted_count, 1);
      assert.equal(v2OkBody.protocol_version, 2);
      assert.equal(v2OkBody.min_protocol_version, 2);

      // Downgraded v1 batch (implicit header omitted) -> HTTP 403
      const downgradedEvent = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        aggregate_type: 'ticket',
        aggregate_id: randomUUID(),
        aggregate_sequence: 1,
        event_type: 'ticket.created',
        payload: { ticket_number: 'OLD1', department_id: deptA },
      });
      const downgradeImplicit = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
          },
          body: JSON.stringify([downgradedEvent]),
        }),
      );
      assert.equal(downgradeImplicit.status, 403);
      const downgradeBody = (await downgradeImplicit.json()) as Record<string, unknown>;
      assert.equal(downgradeBody.code, 'SYNC_PROTOCOL_DOWNGRADE_REJECTED');
      assert.equal(downgradeBody.required_protocol_version, 2);
      assert.equal(downgradeBody.received_protocol_version, 1);
      assert.equal(downgradeBody.credentials_revoked, false);
      assert.equal(downgradeBody.quarantine, false);
      assert.equal(downgradeBody.retryable, true);
      assert.equal(downgradeBody.rejected_ids, undefined, 'Must not return rejected_ids that could trigger quarantine');

      // Downgraded v1 heartbeat (explicit header = 1) -> HTTP 403
      const downgradeHb = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '1',
          },
          body: JSON.stringify([]),
        }),
      );
      assert.equal(downgradeHb.status, 403);
      assert.equal((await downgradeHb.json()).code, 'SYNC_PROTOCOL_DOWNGRADE_REJECTED');

      // Verify downgraded event was NOT written to ingested_events
      const eventExists = pg.queryJson<{ count: number }>(`
        select jsonb_build_object('count', count(*)::int)::text
        from public.ingested_events
        where event_id = '${downgradedEvent.event_id}';
      `);
      assert.equal(eventExists.count, 0);

      // Verify installation credentials were NOT revoked or altered
      const instRow = pg.queryJson<{
        status: string;
        revoked_at: string | null;
        api_key_hash: string;
        sync_protocol_version: number;
        sync_protocol_upgraded_at: string | null;
      }>(`
        select row_to_json(t)::text from (
          select status::text as status, revoked_at, api_key_hash,
                 sync_protocol_version, sync_protocol_upgraded_at
          from public.branch_installations
          where id = '${INST_A_PRIMARY}'
        ) t;
      `);
      assert.equal(instRow.status, 'active');
      assert.equal(instRow.revoked_at, null);
      assert.equal(instRow.api_key_hash, sha256Hex(KEY_A_PRIMARY));
      assert.equal(instRow.sync_protocol_version, 2);
      assert.ok(instRow.sync_protocol_upgraded_at, 'sync_protocol_upgraded_at must be stamped');

      // Same credentials STILL work immediately for a v2 publisher!
      const v2AfterDowngrade = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([]),
        }),
      );
      assert.equal(v2AfterDowngrade.status, 200);

      // Per-installation isolation: INST_A_SECONDARY (same branch!) & INST_B_PRIMARY still accept v1!
      const v1OtherInst = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_SECONDARY,
          },
          body: JSON.stringify([]),
        }),
      );
      assert.equal(v1OtherInst.status, 200);
      assert.equal((await v1OtherInst.json()).min_protocol_version, 1);

      // Defense-in-depth SQL check: direct RPC call with v1 fails with 40303
      const directSqlDowngrade = pg.queryJsonWithPgError<Record<string, unknown>>(`
        begin;
        set local role service_role;
        do $$
        begin
          perform public.ingest_branch_event_batch(
            '${INST_A_PRIMARY}'::uuid,
            '[]'::jsonb,
            '127.0.0.1',
            1
          );
        exception when others then
          raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
        end;
        $$;
        commit;
      `);
      assert.ok(directSqlDowngrade.error);
      assert.equal(directSqlDowngrade.error.code, '40303');
    });

    // ----------------------------------------------------------------------
    // TEST 7: Safe stale-sequence reporting & recovery without losing events
    //         through ingested_events(event_id) idempotency
    // ----------------------------------------------------------------------
    await runTest('7. Stale-sequence reporting never burns event_ids in ingested_events and recovers cleanly with exact same event_ids', async () => {
      // 7a. All-stale batch -> HTTP 409, zero ingested_events writes
      const staleTicketEvId = randomUUID();
      const staleTicketEvent = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        event_id: staleTicketEvId,
        aggregate_type: 'ticket',
        aggregate_id: ticketA,
        aggregate_sequence: 2, // <= TICKET_A_SEQ (1_765_700_000_500)
        event_type: 'ticket.serving',
        payload: { ticket_id: ticketA, ticket_number: 'A101', department_id: deptA, counter_id: counterA },
      });

      const allStaleRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([staleTicketEvent]),
        }),
      );
      assert.equal(allStaleRes.status, 409);
      const allStaleBody = (await allStaleRes.json()) as {
        success: boolean;
        code: string;
        accepted_count: number;
        stale_count: number;
        accepted_ids: string[];
        watermarks_refresh_required: boolean;
        retryable: boolean;
        quarantine: boolean;
        stale_events: Array<{
          event_id: string;
          aggregate_type: string;
          aggregate_id: string;
          incoming_sequence: number;
          current_watermark: number;
          required_min_sequence: number;
          code: string;
          permanent: boolean;
          retryable: boolean;
        }>;
      };
      assert.equal(allStaleBody.success, false);
      assert.equal(allStaleBody.code, 'STALE_SEQUENCE_CONFLICT');
      assert.equal(allStaleBody.accepted_count, 0);
      assert.equal(allStaleBody.stale_count, 1);
      assert.deepEqual(allStaleBody.accepted_ids, []);
      assert.equal(allStaleBody.watermarks_refresh_required, true);
      assert.equal(allStaleBody.retryable, true);
      assert.equal(allStaleBody.quarantine, false);
      assert.equal(allStaleBody.stale_events.length, 1);
      assert.equal(allStaleBody.stale_events[0].event_id, staleTicketEvId);
      assert.equal(allStaleBody.stale_events[0].incoming_sequence, 2);
      assert.equal(allStaleBody.stale_events[0].current_watermark, TICKET_A_SEQ);
      assert.equal(allStaleBody.stale_events[0].required_min_sequence, TICKET_A_SEQ + 1);
      assert.equal(allStaleBody.stale_events[0].code, 'STALE_AGGREGATE_SEQUENCE');
      assert.equal(allStaleBody.stale_events[0].permanent, false);
      assert.equal(allStaleBody.stale_events[0].retryable, true);

      // Crucial check: stale event_id MUST NOT exist in ingested_events!
      const burnedCount = pg.queryJson<{ count: number }>(`
        select jsonb_build_object('count', count(*)::int)::text
        from public.ingested_events
        where event_id = '${staleTicketEvId}';
      `);
      assert.equal(burnedCount.count, 0, 'Stale event_id must NOT be inserted into ingested_events');

      // 7b. Mixed batch: stale counter event + same-counter follower (FIFO deferred) + healthy new ticket
      const staleCounterEv1Id = randomUUID();
      const staleCounterEv2Id = randomUUID();
      const healthyTicketId = randomUUID();
      const healthyEventId = randomUUID();

      const staleCounterEv1 = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        event_id: staleCounterEv1Id,
        aggregate_type: 'counter',
        aggregate_id: counterA,
        aggregate_sequence: COUNTER_A_SEQ, // equal == stale!
        event_type: 'counter.status_changed',
        payload: { counter_number: 1, counter_name: 'Counter 1', status: 'paused' },
      });
      const staleCounterEv2 = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        event_id: staleCounterEv2Id,
        aggregate_type: 'counter',
        aggregate_id: counterA,
        aggregate_sequence: COUNTER_A_SEQ + 10, // same aggregate after stale head -> FIFO deferred
        event_type: 'counter.status_changed',
        payload: { counter_number: 1, counter_name: 'Counter 1', status: 'serving' },
      });
      const healthyEvent = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        event_id: healthyEventId,
        aggregate_type: 'ticket',
        aggregate_id: healthyTicketId,
        aggregate_sequence: 1,
        event_type: 'ticket.created',
        payload: { ticket_id: healthyTicketId, ticket_number: 'H900', department_id: deptA },
      });

      const mixedRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([staleCounterEv1, staleCounterEv2, healthyEvent]),
        }),
      );
      assert.equal(mixedRes.status, 200);
      const mixedBody = (await mixedRes.json()) as {
        accepted_count: number;
        stale_count: number;
        accepted_ids: string[];
        watermarks_refresh_required: boolean;
        stale_events: Array<{ event_id: string; code: string; current_watermark: number }>;
      };
      assert.equal(mixedBody.accepted_count, 1);
      assert.equal(mixedBody.stale_count, 2);
      assert.deepEqual(mixedBody.accepted_ids, [healthyEventId]);
      assert.equal(mixedBody.watermarks_refresh_required, true);
      assert.deepEqual(
        mixedBody.stale_events.map((s) => [s.event_id, s.code]),
        [
          [staleCounterEv1Id, 'STALE_AGGREGATE_SEQUENCE'],
          [staleCounterEv2Id, 'STALE_AGGREGATE_FIFO_DEFERRED'],
        ],
      );

      // Neither stale counter event should be in ingested_events
      const counterBurned = pg.queryJson<{ count: number }>(`
        select jsonb_build_object('count', count(*)::int)::text
        from public.ingested_events
        where event_id in ('${staleCounterEv1Id}', '${staleCounterEv2Id}');
      `);
      assert.equal(counterBurned.count, 0);

      // 7c. Recovery: fetch authoritative watermarks, re-sequence SAME event_ids, and retry
      const wmRefreshRes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(wmRefreshRes.status, 200);
      const wmRefresh = (await wmRefreshRes.json()) as {
        watermarks: { tickets: Record<string, number>; counters: Record<string, number> };
      };
      const nextTicketSeq = wmRefresh.watermarks.tickets[ticketA] + 1;
      const nextCounterSeq1 = wmRefresh.watermarks.counters[counterA] + 1;
      const nextCounterSeq2 = wmRefresh.watermarks.counters[counterA] + 2;

      const recoveredBatch = [
        { ...staleTicketEvent, aggregate_sequence: nextTicketSeq },
        { ...staleCounterEv1, aggregate_sequence: nextCounterSeq1 },
        { ...staleCounterEv2, aggregate_sequence: nextCounterSeq2 },
      ];

      const recoveryRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify(recoveredBatch),
        }),
      );
      assert.equal(recoveryRes.status, 200);
      const recoveryBody = (await recoveryRes.json()) as {
        accepted_count: number;
        duplicate_count: number;
        stale_count: number;
        accepted_ids: string[];
      };
      assert.equal(recoveryBody.accepted_count, 3, 'All 3 re-sequenced events with original event_ids must ingest');
      assert.equal(recoveryBody.duplicate_count, 0);
      assert.equal(recoveryBody.stale_count, 0);
      assert.deepEqual(recoveryBody.accepted_ids, [
        staleTicketEvId,
        staleCounterEv1Id,
        staleCounterEv2Id,
      ]);

      // Verify projections actually applied the recovered transitions!
      const recoveredState = pg.queryJson<{
        ticket_status: string;
        ticket_seq: number;
        counter_status: string;
        counter_seq: number;
      }>(`
        select jsonb_build_object(
          'ticket_status', (select status from public.branch_current_tickets where branch_id = '${BRANCH_A}' and ticket_id = '${ticketA}'),
          'ticket_seq', (select aggregate_sequence from public.branch_current_tickets where branch_id = '${BRANCH_A}' and ticket_id = '${ticketA}'),
          'counter_status', (select status from public.branch_current_counters where branch_id = '${BRANCH_A}' and counter_id = '${counterA}'),
          'counter_seq', (select aggregate_sequence from public.branch_current_counters where branch_id = '${BRANCH_A}' and counter_id = '${counterA}')
        )::text;
      `);
      assert.equal(recoveredState.ticket_status, 'serving');
      assert.equal(recoveredState.ticket_seq, TICKET_A_SEQ + 1);
      assert.equal(recoveredState.counter_status, 'serving');
      assert.equal(recoveredState.counter_seq, COUNTER_A_SEQ + 2);

      // 7d. Network timeout retry of the exact already-ingested batch -> idempotent duplicate (NOT stale!)
      const replayRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify(recoveredBatch),
        }),
      );
      assert.equal(replayRes.status, 200);
      const replayBody = (await replayRes.json()) as {
        accepted_count: number;
        duplicate_count: number;
        stale_count: number;
        accepted_ids: string[];
      };
      assert.equal(replayBody.accepted_count, 0);
      assert.equal(replayBody.duplicate_count, 3);
      assert.equal(replayBody.stale_count, 0);
      assert.deepEqual(replayBody.accepted_ids, [
        staleTicketEvId,
        staleCounterEv1Id,
        staleCounterEv2Id,
      ]);
    });

    // ----------------------------------------------------------------------
    // TEST 8: C-1 cross-branch spoofing & C-2 PII isolation preserved under v2
    // ----------------------------------------------------------------------
    await runTest('8. C-1 cross-branch spoofing (403) and C-2 PII isolation (200 partial) remain intact under protocol v2', async () => {
      const spoofRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([
            makeEvent(BRANCH_B, INST_A_PRIMARY, {
              aggregate_type: 'ticket',
              aggregate_id: randomUUID(),
              aggregate_sequence: 1,
              event_type: 'ticket.created',
              payload: { ticket_number: 'SP1', department_id: deptB },
            }),
          ]),
        }),
      );
      assert.equal(spoofRes.status, 403);

      const goodEvent = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        aggregate_type: 'ticket',
        aggregate_id: randomUUID(),
        aggregate_sequence: 1,
        event_type: 'ticket.created',
        payload: { ticket_number: 'OK2', department_id: deptA },
      });
      const piiEvent = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        aggregate_type: 'ticket',
        aggregate_id: randomUUID(),
        aggregate_sequence: 1,
        event_type: 'ticket.created',
        payload: { ticket_number: 'BAD2', cnic: '35202-1234567-1', department_id: deptA },
      });

      const mixedPiiRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([goodEvent, piiEvent]),
        }),
      );
      assert.equal(mixedPiiRes.status, 200);
      const mixedPiiBody = (await mixedPiiRes.json()) as {
        accepted_count: number;
        rejected_count: number;
        accepted_ids: string[];
        rejected_ids: Array<{ event_id: string; code: string; permanent: boolean }>;
      };
      assert.equal(mixedPiiBody.accepted_count, 1);
      assert.equal(mixedPiiBody.rejected_count, 1);
      assert.deepEqual(mixedPiiBody.accepted_ids, [goodEvent.event_id]);
      assert.equal(mixedPiiBody.rejected_ids[0].event_id, piiEvent.event_id);
      assert.equal(mixedPiiBody.rejected_ids[0].code, 'PROHIBITED_PII_OR_SECRET');
      assert.equal(mixedPiiBody.rejected_ids[0].permanent, true);
    });

    // ----------------------------------------------------------------------
    // TEST 9: C-5 strict x-branch-key auth & no Bearer fallback on branch-sync-ingest
    // ----------------------------------------------------------------------
    await runTest('9. branch-sync-ingest enforces strict x-branch-key auth, rejects Authorization Bearer (401), and omits authorization from CORS', async () => {
      // CORS preflight must NOT advertise authorization header
      const optRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'OPTIONS',
        }),
      );
      assert.equal(optRes.status, 200);
      const allowHeaders = (optRes.headers.get('access-control-allow-headers') ?? '').toLowerCase();
      assert.ok(allowHeaders.includes('x-branch-key'), 'CORS must allow x-branch-key');
      assert.ok(!allowHeaders.includes('authorization'), `CORS must NOT allow authorization header (got: ${allowHeaders})`);

      // Missing auth header -> 401
      const noAuthRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-sync-protocol-version': '2' },
          body: '[]',
        }),
      );
      assert.equal(noAuthRes.status, 401);

      // Authorization: Bearer with valid branch key (WITHOUT x-branch-key) -> MUST reject 401!
      const bearerHeartbeatRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            authorization: `Bearer ${KEY_A_PRIMARY}`,
            'x-sync-protocol-version': '2',
          },
          body: '[]',
        }),
      );
      assert.equal(bearerHeartbeatRes.status, 401, 'branch-sync-ingest must reject Authorization: Bearer heartbeat with 401');

      const bearerBatchRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            authorization: `Bearer ${KEY_A_PRIMARY}`,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([
            makeEvent(BRANCH_A, INST_A_PRIMARY, {
              aggregate_type: 'ticket',
              aggregate_id: randomUUID(),
              aggregate_sequence: 1,
              event_type: 'ticket.created',
              payload: { ticket_number: 'BEARER1', department_id: deptA },
            }),
          ]),
        }),
      );
      assert.equal(bearerBatchRes.status, 401, 'branch-sync-ingest must reject Authorization: Bearer event batch with 401');

      // Invalid x-branch-key paired with valid Authorization: Bearer must STILL reject 401 (no fallback)
      const badKeyWithValidBearerRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': 'inst_live_invalid_0000000000000000000000000000000000',
            authorization: `Bearer ${KEY_A_PRIMARY}`,
            'x-sync-protocol-version': '2',
          },
          body: '[]',
        }),
      );
      assert.equal(badKeyWithValidBearerRes.status, 401);

      // Valid x-branch-key continues to succeed (200)
      const validKeyEvent = makeEvent(BRANCH_A, INST_A_PRIMARY, {
        aggregate_type: 'ticket',
        aggregate_id: randomUUID(),
        aggregate_sequence: 1,
        event_type: 'ticket.created',
        payload: { ticket_number: 'C5OK', department_id: deptA },
      });
      const validRes = await ingestHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-ingest', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-branch-key': KEY_A_PRIMARY,
            'x-sync-protocol-version': '2',
          },
          body: JSON.stringify([validKeyEvent]),
        }),
      );
      assert.equal(validRes.status, 200);
      const validBody = (await validRes.json()) as { success: boolean; accepted_count: number; accepted_ids: string[] };
      assert.equal(validBody.success, true);
      assert.equal(validBody.accepted_count, 1);
      assert.deepEqual(validBody.accepted_ids, [validKeyEvent.event_id]);
    });
  } finally {
    pg.stop();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

await main();
