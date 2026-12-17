/**
 * Cross-Repository Privacy & Contract Alignment Verification Suite (Wave 2.1)
 *
 * Uses:
 *   1. QMS Universal's REAL `branchEventMapper.js` (`mapOutboxToDomainEvent`,
 *      `sanitizeDomainEvent`, `PROHIBITED_FIELDS`) loaded from the sibling repo.
 *   2. QMS Head Office Portal's REAL `branch-sync-ingest` Edge Function handler
 *      (`createBranchSyncIngestHandler`, `PROHIBITED_PII_KEYS`, `hasProhibitedKeys`).
 *   3. An ephemeral local PostgreSQL 15+ instance in `os.tmpdir()` replaying the
 *      full Portal migration chain, verifying pre-fix gaps, and applying
 *      `20261215000400_align_pii_validation_and_redact_feedback_ingestion.sql`.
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
  PROHIBITED_PII_KEYS,
  hasProhibitedKeys,
  type RejectedBatchEvent,
} from '../supabase/functions/branch-sync-ingest/batchHandler.ts';
import {
  createBranchSyncIngestHandler,
  type IngestDbClient,
  type IngestInstallationRecord,
} from '../supabase/functions/branch-sync-ingest/handler.ts';

interface UniversalBranchEventMapper {
  PROHIBITED_FIELDS: Set<string>;
  mapOutboxToDomainEvent: (
    outboxRow: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => Record<string, unknown> | null;
  sanitizeDomainEvent: (event: Record<string, unknown>) => Record<string, unknown>;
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
const WAVE21_MIGRATION = '20261215000400_align_pii_validation_and_redact_feedback_ingestion.sql';

const CANONICAL_47_KEYS = [
  // Portal 32 keys
  'patient_name',
  'name',
  'applicant_name',
  'customer_name',
  'citizen_name',
  'respondent_name',
  'complainant_name',
  'full_name',
  'first_name',
  'last_name',
  'father_name',
  'patient_phone',
  'phone',
  'phone_number',
  'mobile',
  'contact_number',
  'cnic',
  'national_id',
  'email',
  'email_address',
  'password',
  'encrypted_password',
  'password_hash',
  'device_token',
  'device_login_token',
  'operator_login_token',
  'view_token',
  'session_token',
  'refresh_token',
  'api_key',
  'secret',
  'private_key',
  // Universal additional 15 keys
  'mobile_number',
  'patient_email',
  'user_password',
  'passphrase',
  'pin',
  'user_pin',
  'device_pin',
  'auth_pin',
  'access_token',
  'auth_token',
  'authentication_token',
  'bearer_token',
  'client_secret',
  'api_secret',
  'shared_secret',
] as const;

const SYNTHETIC_CREDENTIALS: ReadonlyArray<{ label: string; raw: string; needle: string }> = [
  {
    label: 'JWT',
    raw: [
      'eyJhbGciOiJIUzI1NiIs',
      'InR5cCI6IkpXVCJ9',
      '.',
      'eyJzdWIiOiIxMjM0',
      'NTY3ODkwIn0',
      '.',
      'SflKxwRJSMeKKF2QT4fwp',
      'MeJf36POk6yJV_adQssw5c',
    ].join(''),
    needle: ['eyJhbGciOiJIUzI1NiIs', 'InR5cCI6IkpXVCJ9'].join(''),
  },
  {
    label: 'Installation key',
    raw: ['inst', '_live_', '0123456789abcdef', '0123456789abcdef'].join(''),
    needle: ['inst', '_live_', '0123456789abcdef'].join(''),
  },
  {
    label: 'Activation code',
    raw: ['ACT', 'A1B2C3D4', 'E5F60718'].join('-'),
    needle: ['ACT', 'A1B2C3D4', 'E5F60718'].join('-'),
  },
  {
    label: 'Bearer token',
    raw: ['Bearer ', 'superSecret', 'Token987654321'].join(''),
    needle: ['superSecret', 'Token987654321'].join(''),
  },
  {
    label: 'Basic auth',
    raw: ['Basic ', 'dXNlcjpzdXBl', 'cnNlY3JldA=='].join(''),
    needle: ['dXNlcjpzdXBl', 'cnNlY3JldA=='].join(''),
  },
  {
    label: 'Supabase secret key',
    raw: ['sb', '_secret_', 'AbCdEfGhIjKl', 'MnOpQrStUvWx'].join(''),
    needle: ['sb', '_secret_', 'AbCdEfGhIjKl', 'MnOpQrStUvWx'].join(''),
  },
  {
    label: 'Stripe/OpenAI key',
    raw: ['sk', '_live_', '51H2xYzAbCdEf', 'GhIjKlMnOpQr'].join(''),
    needle: ['sk', '_live_', '51H2xYzAbCdEf', 'GhIjKlMnOpQr'].join(''),
  },
  {
    label: 'GitHub PAT',
    raw: ['ghp', '_1234567890', 'abcdefghijk', 'lmnopqrstuv'].join(''),
    needle: ['ghp', '_1234567890', 'abcdefghijk', 'lmnopqrstuv'].join(''),
  },
  {
    label: 'AWS Access Key',
    raw: ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join(''),
    needle: ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join(''),
  },
  {
    label: 'Google API key',
    raw: ['AIza', 'SyD-9tExampleKey', '1234567890abcdefghi'].join(''),
    needle: ['AIza', 'SyD-9tExampleKey', '1234567890abcdefghi'].join(''),
  },
  {
    label: 'Slack token',
    raw: ['xoxb', '123456789012', '123456789012', 'AbCdEfGhIjKlMnOp'].join('-'),
    needle: ['xoxb', '123456789012'].join('-'),
  },
  {
    label: 'Embedded DB URL credentials',
    raw: ['postgresql://postgres', ':', 'Sup3rS3cr3tPass', '@db.internal.local:5432/qms'].join(''),
    needle: ['Sup3r', 'S3cr3tPass'].join(''),
  },
  {
    label: 'PEM private key',
    raw: [
      '-----BEGIN ',
      'PRIVATE KEY-----\n',
      'MIIEvQIBADANBgkqhki',
      'G9w0BAQEFAASCBKcw\n',
      '-----END ',
      'PRIVATE KEY-----',
    ].join(''),
    needle: ['MIIEvQIBADANBgkqhki', 'G9w0BAQEFAASCBKcw'].join(''),
  },
  {
    label: 'password assignment',
    raw: ['password=', 'MyS3cr3t', 'P@ss!'].join(''),
    needle: ['MyS3cr3t', 'P@ss!'].join(''),
  },
  {
    label: 'api_key assignment',
    raw: ['api_key: ', 'myTopSecret', 'ApiKey999'].join(''),
    needle: ['myTopSecret', 'ApiKey999'].join(''),
  },
  {
    label: 'pin assignment',
    raw: ['pin=', '482', '910'].join(''),
    needle: ['482', '910'].join(''),
  },
];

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

function toCamelCase(snake: string): string {
  return snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function toKebabCase(snake: string): string {
  return snake.replace(/_/g, '-');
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

const KEY_A_PRIMARY = 'inst_live_w21_alpha_primary_0123456789abcdef0123456789abcdef';
const KEY_A_SUSPENDED = 'inst_live_w21_alpha_suspend_11112222333344445555666677778888';
const KEY_A_REVOKED = 'inst_live_w21_alpha_revoked_9999aaaabbbbccccddddeeeeffff0000';

const MAPPER_CTX = {
  branchId: BRANCH_A,
  installationId: INST_A_PRIMARY,
  timezone: 'Asia/Karachi',
};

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
      ('${INST_A_PRIMARY}', '${BRANCH_A}', 'w21-alpha-1', 'Alpha Server 1', 'active',
       '${KEY_A_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_A_PRIMARY)}'),
      ('${INST_A_SIBLING}', '${BRANCH_A}', 'w21-alpha-2', 'Alpha Server 2', 'active',
       'inst_live_sib012', '${sha256Hex('inst_live_w21_alpha_sibling_fedcba9876543210fedcba9876543210')}'),
      ('${INST_A_SUSPENDED}', '${BRANCH_A}', 'w21-alpha-susp', 'Alpha Suspended', 'suspended',
       '${KEY_A_SUSPENDED.slice(0, 16)}', '${sha256Hex(KEY_A_SUSPENDED)}'),
      ('${INST_A_REVOKED}', '${BRANCH_A}', 'w21-alpha-rev', 'Alpha Revoked', 'revoked',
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

function makeDirectEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const aggId = (overrides.aggregate_id as string | undefined) ?? randomUUID();
  return {
    event_id: randomUUID(),
    branch_id: BRANCH_A,
    installation_id: INST_A_PRIMARY,
    aggregate_type: 'ticket',
    aggregate_id: aggId,
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: '2026-12-15T10:00:00.000Z',
    actor: { type: 'branch_device', id: 'dispenser_01' },
    metadata: { timezone: 'Asia/Karachi' },
    payload: {
      ticket_id: aggId,
      ticket_number: 'A101',
      department_id: DEPT_A,
      priority: 'normal',
    },
    ...overrides,
  };
}

async function main() {
  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_w21_pii_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  console.log('\n=============================================================================');
  console.log(' WAVE 2.1 — CROSS-REPOSITORY PII PROTECTION & CONTRACT ALIGNMENT SUITE');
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
      if (skipEnvSpecific.has(file) || file >= WAVE21_MIGRATION) continue;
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
    // TEST 0: Pre-fix SQL baseline reproduces Wave 2.1 gaps
    // -------------------------------------------------------------------------
    await runTest('0. Pre-fix SQL baseline reproduces Wave 2.1 gaps (15 secret keys accepted; unredacted feedback stored in ingested_events & branch_feedback.answers)', () => {
      const preSecretEv = makeDirectEvent({
        payload: { ticket_number: 'PRE1', department_id: DEPT_A, client_secret: 'raw_secret_pre', access_token: 'raw_tok_pre' },
      });
      const preFeedbackEv = makeDirectEvent({
        aggregate_type: 'feedback',
        event_type: 'feedback.submitted',
        payload: {
          feedback_id: randomUUID(),
          rating: 5,
          comments: 'Pre-fix leak CNIC 35202-1234567-1 phone 03001234567 email raw@test.com',
          channel: 'dispenser_kiosk',
          idempotency_key: randomUUID(),
        },
      });
      const preV2Ev = makeDirectEvent({
        aggregate_type: 'feedback_submission',
        event_type: 'feedback.submission_created',
        payload: {
          submission_id: randomUUID(),
          rating_equivalent: 5,
          channel: 'dispenser',
          idempotency_key: randomUUID(),
          answers: [{ question_key: 'comments', question_type: 'free_text', text_value: 'Pre-fix V2 CNIC 35202-1234567-1' }],
        },
      });

      const checkPre = pg.queryJson<{
        accepted_count: number;
        legacy_raw_stored: boolean;
        v2_raw_stored: boolean;
        v2_answers_raw_stored: boolean;
      }>(`
        begin;
        set local role service_role;
        do $$
        declare
          v_res jsonb;
        begin
          v_res := public.ingest_branch_event_batch(
            '${INST_A_PRIMARY}'::uuid,
            ${sqlLiteral(JSON.stringify([preSecretEv, preFeedbackEv, preV2Ev]))}::jsonb,
            '127.0.0.1',
            1
          );
          perform set_config('app.pre_res', v_res::text, true);
        end;
        $$;
        select jsonb_build_object(
          'accepted_count', (current_setting('app.pre_res')::jsonb ->> 'accepted_count')::int,
          'legacy_raw_stored', (
            select (payload ->> 'comments') like '%35202-1234567-1%'
            from public.ingested_events where event_id = '${preFeedbackEv.event_id}'::uuid
          ),
          'v2_raw_stored', (
            select (payload -> 'answers' -> 0 ->> 'text_value') like '%35202-1234567-1%'
            from public.ingested_events where event_id = '${preV2Ev.event_id}'::uuid
          ),
          'v2_answers_raw_stored', (
            select (answers -> 0 ->> 'text_value') like '%35202-1234567-1%'
            from public.branch_feedback where idempotency_key = '${(preV2Ev.payload as Record<string, string>).idempotency_key}'::uuid
          )
        )::text;
        rollback;
      `);

      assert.equal(checkPre.accepted_count, 3, 'Pre-fix SQL accepted Universal secret keys');
      assert.equal(checkPre.legacy_raw_stored, true, 'Pre-fix SQL stored unredacted legacy feedback in ingested_events');
      assert.equal(checkPre.v2_raw_stored, true, 'Pre-fix SQL stored unredacted v2 answer text in ingested_events');
      assert.equal(checkPre.v2_answers_raw_stored, true, 'Pre-fix SQL stored unredacted v2 answers in branch_feedback.answers');
    });

    // -------------------------------------------------------------------------
    // Apply Wave 2.1 Migration
    // -------------------------------------------------------------------------
    pg.execFile(join(MIGRATIONS_DIR, WAVE21_MIGRATION));

    const pgIngestClient = createPgIngestClient(pg);
    const silentLogger = { error: () => {}, warn: () => {} };
    const handler = createBranchSyncIngestHandler({
      createDbClient: () => pgIngestClient,
      logger: silentLogger,
    });

    // -------------------------------------------------------------------------
    // TEST 1: Exact 47-key canonical parity across Universal, Portal Edge Function, and Portal SQL
    // -------------------------------------------------------------------------
    await runTest('1. Exact 47-key canonical set parity across Universal, Portal Edge Function, and Portal SQL; Universal removes all 47 keys across nested payload, actor, and metadata', async () => {
      const expectedSet = new Set<string>(CANONICAL_47_KEYS);
      assert.equal(expectedSet.size, 47);
      assert.equal(universalMapper.PROHIBITED_FIELDS.size, 47);
      assert.equal(PROHIBITED_PII_KEYS.size, 47);

      for (const key of CANONICAL_47_KEYS) {
        assert.equal(universalMapper.PROHIBITED_FIELDS.has(key), true, `Universal missing key: ${key}`);
        assert.equal(PROHIBITED_PII_KEYS.has(key), true, `Portal Edge Function missing key: ${key}`);
        assert.equal(hasProhibitedKeys({ nested: [{ [key]: 'v' }] }), true, `Portal hasProhibitedKeys missed ${key}`);
        assert.equal(hasProhibitedKeys({ nested: [{ [toCamelCase(key)]: 'v' }] }), true, `Portal hasProhibitedKeys missed camelCase ${key}`);
      }

      // Build Universal events with all 47 keys nested inside payload, actor, and metadata,
      // sanitize via Universal, and ingest through Portal's real Edge Function + PostgreSQL!
      const payloadAll47: Record<string, unknown> = {};
      const actorAll47: Record<string, unknown> = {};
      const metaAll47: Record<string, unknown> = {};
      for (const key of CANONICAL_47_KEYS) {
        payloadAll47[key] = `leak_p_${key}`;
        actorAll47[toCamelCase(key)] = `leak_a_${key}`;
        metaAll47[toKebabCase(key)] = `leak_m_${key}`;
      }

      const rawMapped = universalMapper.mapOutboxToDomainEvent(
        {
          id: 501,
          operation_id: randomUUID(),
          entity_type: 'departments',
          entity_id: DEPT_A,
          operation: 'INSERT',
          aggregate_sequence: 1,
          created_at: '2026-12-15T10:01:00.000Z',
          payload: {
            id: DEPT_A,
            name: 'General Attestation',
            code: 'ATT',
            prefix: 'A',
            active: true,
            display_settings: {
              backgroundColor: '#1a5276',
              nested_array: [payloadAll47],
            },
          },
        },
        MAPPER_CTX,
      );
      assert.ok(rawMapped, 'Universal mapper must produce department.created event');

      const withDirtyActorAndMeta = universalMapper.sanitizeDomainEvent({
        ...rawMapped,
        actor: { ...(rawMapped.actor as Record<string, unknown>), nested_actor: [actorAll47] },
        metadata: { ...(rawMapped.metadata as Record<string, unknown>), nested_meta: [metaAll47] },
      });

      const serialized = JSON.stringify(withDirtyActorAndMeta);
      assert.ok(!serialized.includes('leak_p_'), 'Universal must remove all 47 keys from nested payload');
      assert.ok(!serialized.includes('leak_a_'), 'Universal must remove all 47 keys from nested actor');
      assert.ok(!serialized.includes('leak_m_'), 'Universal must remove all 47 keys from nested metadata');

      const res = await handler(makePostReq(KEY_A_PRIMARY, [withDirtyActorAndMeta]));
      assert.equal(res.status, 200, 'Sanitized Universal output must ingest cleanly into Portal');
      const resJson = await res.json();
      assert.equal(resJson.accepted_count, 1);
      assert.deepEqual(resJson.accepted_ids, [withDirtyActorAndMeta.event_id]);
    });

    // -------------------------------------------------------------------------
    // TEST 2: Portal independently rejects all 47 prohibited keys (bypassing Universal)
    //         across nested payload, actor, and metadata in Edge Function, SQL RPC, and table trigger
    // -------------------------------------------------------------------------
    await runTest('2. Portal independently rejects all 47 prohibited keys (including normalized variants) across payload, actor, and metadata in Edge Function, SQL RPC, and table trigger', async () => {
      // 2a. Edge Function rejection for every canonical key (rotating nested payload / actor / metadata + casing variants)
      for (let i = 0; i < CANONICAL_47_KEYS.length; i++) {
        const key = CANONICAL_47_KEYS[i];
        const variant = i % 3 === 0 ? key : i % 3 === 1 ? toCamelCase(key) : toKebabCase(key).toUpperCase();
        const ev =
          i % 3 === 0
            ? makeDirectEvent({ payload: { ticket_number: 'R1', department_id: DEPT_A, deep: [{ [variant]: 'SECRET_VAL' }] } })
            : i % 3 === 1
            ? makeDirectEvent({ actor: { type: 'user', nested: [{ [variant]: 'SECRET_VAL' }] } })
            : makeDirectEvent({ metadata: { timezone: 'Asia/Karachi', nested: [{ [variant]: 'SECRET_VAL' }] } });

        const res = await handler(makePostReq(KEY_A_PRIMARY, [ev]));
        assert.equal(res.status, 422, `Edge Function must reject prohibited key '${key}' (variant '${variant}') with 422`);
        const body = await res.json();
        assert.equal(body.rejected_ids[0].code, 'PROHIBITED_PII_OR_SECRET');
        assert.ok(!JSON.stringify(body).includes('SECRET_VAL'), 'Portal must never echo prohibited values');
      }

      // 2b. Direct SQL RPC rejection for ALL 47 keys across payload, actor, metadata
      const sqlCheck = pg.queryJson<{ detected_count: number; total_checked: number; false_positive: boolean }>(`
        with keys(k) as (
          select unnest(${sqlLiteral(`{${CANONICAL_47_KEYS.join(',')}}`)}::text[])
        ),
        expanded as (
          select k, 'snake' as form, k as variant from keys
          union all
          select k, 'upper_kebab', upper(replace(k, '_', '-')) from keys
        )
        select jsonb_build_object(
          'total_checked', count(*),
          'detected_count', count(*) filter (
            where private.jsonb_contains_prohibited_pii(jsonb_build_object('deep', jsonb_build_array(jsonb_build_object(variant, 'x'))))
          ),
          'false_positive', private.jsonb_contains_prohibited_pii(jsonb_build_object(
            'ticket_id', gen_random_uuid(),
            'ticket_number', 'A001',
            'department_name', 'OPD',
            'counter_name', 'Counter 1',
            'operator_username', 'op_1',
            'qr_token_hash', 'abc123',
            'idempotency_key', gen_random_uuid(),
            'legitimate_ping', true
          ))
        )::text
        from expanded;
      `);
      assert.equal(sqlCheck.total_checked, 94);
      assert.equal(sqlCheck.detected_count, 94, 'SQL detector must catch all 47 keys in snake and UPPER-KEBAB forms');
      assert.equal(sqlCheck.false_positive, false, 'SQL detector must have zero false positives on legitimate operational identifiers');

      // 2c. Direct SQL RPC atomic rollback for newly aligned Universal secret keys across payload, actor, metadata
      const directSqlCases = [
        { label: 'payload.access_token', ev: makeDirectEvent({ payload: { ticket_number: 'S1', department_id: DEPT_A, nested: { accessToken: 'tok_123' } } }) },
        { label: 'actor.client_secret', ev: makeDirectEvent({ actor: { type: 'user', auth: { client_secret: 'cs_123' } } }) },
        { label: 'metadata.passphrase', ev: makeDirectEvent({ metadata: { timezone: 'Asia/Karachi', items: [{ passphrase: 'pp_123' }] } }) },
        { label: 'payload.user_pin', ev: makeDirectEvent({ payload: { ticket_number: 'S2', department_id: DEPT_A, userPin: '4321' } }) },
        { label: 'actor.patient_email', ev: makeDirectEvent({ actor: { type: 'user', patient_email: 'a@b.com' } }) },
        { label: 'metadata.shared_secret', ev: makeDirectEvent({ metadata: { sharedSecret: 'ss_123' } }) },
      ];
      for (const tc of directSqlCases) {
        const goodCompanion = makeDirectEvent();
        const rpcRes = callIngestSqlDirect(pg, INST_A_PRIMARY, [goodCompanion, tc.ev]);
        assert.equal(rpcRes.error?.code, '42201', `Direct SQL RPC must reject ${tc.label} with 42201`);
        const cnt = pg.queryJson<{ cnt: number }>(`
          select jsonb_build_object('cnt', count(*))::text
          from public.ingested_events
          where event_id in ('${goodCompanion.event_id}'::uuid, '${tc.ev.event_id}'::uuid);
        `);
        assert.equal(cnt.cnt, 0, `Direct SQL rejection for ${tc.label} must roll back atomically`);
      }

      // 2d. Direct INSERT into public.ingested_events blocked by table trigger with 42201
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
            '{"bearerToken":"secret"}'::jsonb, '{"ticket_number":"X1"}'::jsonb, '{}'::jsonb
          );
        exception when others then
          raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
        end;
        $$;
        rollback;
      `);
      assert.equal(directInsert.error?.code, '42201', 'Table trigger must reject newly aligned key bearerToken with 42201');
    });

    // -------------------------------------------------------------------------
    // TEST 3: Legacy feedback.submitted redaction BEFORE ingested_events persistence
    //         (Universal -> Portal, Direct Edge Function, Direct SQL RPC, Direct Table Insert)
    // -------------------------------------------------------------------------
    await runTest('3. Legacy feedback.submitted comments with synthetic CNIC, phone, email, and credentials are redacted BEFORE persistence in ingested_events and match branch_feedback', async () => {
      const piiComment =
        'Great counter! CNIC 35202-1234567-1 and 35202 7654321 9, call +92 (300) 123-4567 or 03217654321, email citizen.alpha@example.org';

      // 3a. Path A: Actual Universal mapper -> Portal Edge Function -> PostgreSQL
      const fbIdA = randomUUID();
      const idemA = randomUUID();
      const mappedA = universalMapper.mapOutboxToDomainEvent(
        {
          id: 601,
          operation_id: randomUUID(),
          entity_type: 'feedback',
          entity_id: fbIdA,
          operation: 'INSERT',
          aggregate_sequence: 1,
          created_at: '2026-12-15T11:00:00.000Z',
          payload: {
            id: fbIdA,
            ticket_id: randomUUID(),
            ticket_number: 'A201',
            department_id: DEPT_A,
            rating: 5,
            categories: ['service_quality'],
            comments: piiComment,
            channel: 'dispenser_kiosk',
            idempotency_key: idemA,
          },
        },
        MAPPER_CTX,
      )!;
      const resA = await handler(makePostReq(KEY_A_PRIMARY, [mappedA]));
      assert.equal(resA.status, 200);
      assert.equal((await resA.json()).accepted_count, 1);

      // 3b. Path B: Direct Portal Edge Function submission (bypassing Universal)
      const fbIdB = randomUUID();
      const idemB = randomUUID();
      const directEdgeEv = makeDirectEvent({
        aggregate_type: 'feedback',
        aggregate_id: fbIdB,
        event_type: 'feedback.submitted',
        payload: {
          feedback_id: fbIdB,
          ticket_number_snapshot: 'A202',
          department_id: DEPT_A,
          rating: 4,
          categories: ['waiting_time'],
          comments: piiComment,
          channel: 'dispenser_kiosk',
          idempotency_key: idemB,
        },
      });
      const resB = await handler(makePostReq(KEY_A_PRIMARY, [directEdgeEv]));
      assert.equal(resB.status, 200);
      assert.equal((await resB.json()).accepted_count, 1);

      // Replay duplicate event -> preserves idempotency!
      const resBReplay = await handler(makePostReq(KEY_A_PRIMARY, [directEdgeEv]));
      assert.equal(resBReplay.status, 200);
      const replayJson = await resBReplay.json();
      assert.equal(replayJson.accepted_count, 0);
      assert.equal(replayJson.duplicate_count, 1);
      assert.deepEqual(replayJson.accepted_ids, [directEdgeEv.event_id]);

      // 3c. Path C: Direct SQL RPC (bypassing Edge Function)
      const fbIdC = randomUUID();
      const idemC = randomUUID();
      const directRpcEv = makeDirectEvent({
        aggregate_type: 'feedback',
        aggregate_id: fbIdC,
        event_type: 'feedback.submitted',
        payload: {
          feedback_id: fbIdC,
          ticket_number_snapshot: 'A203',
          department_id: DEPT_A,
          rating: 3,
          categories: ['facilities'],
          comments: piiComment,
          channel: 'dispenser_kiosk',
          idempotency_key: idemC,
        },
      });
      const rpcResC = callIngestSqlDirect(pg, INST_A_PRIMARY, [directRpcEv]);
      assert.equal(rpcResC.error, null);
      assert.equal(rpcResC.data?.accepted_count, 1);

      // 3d. Path D: Direct INSERT into public.ingested_events (trigger boundary)
      const directTableEventId = randomUUID();
      pg.execSql(`
        insert into public.ingested_events (
          event_id, branch_id, installation_id, aggregate_type, aggregate_id,
          aggregate_sequence, event_type, occurred_at, actor, payload, metadata
        ) values (
          '${directTableEventId}'::uuid, '${BRANCH_A}'::uuid, '${INST_A_PRIMARY}'::uuid,
          'feedback', gen_random_uuid(), 1, 'feedback.submitted', now(),
          '{}'::jsonb, ${sqlLiteral(JSON.stringify({ comments: piiComment }))}::jsonb, '{}'::jsonb
        );
      `);

      // Verify ALL 4 paths have ZERO unredacted PII in ingested_events.payload AND consistent branch_feedback.comments
      for (const [label, eventId, idemKey] of [
        ['Universal->Edge->DB', String(mappedA.event_id), idemA],
        ['DirectEdge->DB', String(directEdgeEv.event_id), idemB],
        ['DirectSQLRPC->DB', String(directRpcEv.event_id), idemC],
        ['DirectTableInsert', directTableEventId, null],
      ] as const) {
        const stored = pg.queryJson<{ ingested_comment: string | null; projected_comment: string | null }>(`
          select jsonb_build_object(
            'ingested_comment', (select payload ->> 'comments' from public.ingested_events where event_id = '${eventId}'::uuid),
            'projected_comment', ${idemKey ? `(select comments from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idemKey}'::uuid)` : 'null'}
          )::text;
        `);
        assert.ok(stored.ingested_comment, `${label}: ingested_events comment must exist`);
        assert.ok(stored.ingested_comment.includes('Great counter!'), `${label}: normal feedback text must remain`);
        for (const forbidden of ['35202-1234567-1', '35202 7654321 9', '123-4567', '03217654321', 'citizen.alpha@example.org']) {
          assert.ok(!stored.ingested_comment.includes(forbidden), `${label}: ingested_events leaked ${forbidden}`);
          if (idemKey) {
            assert.ok(!String(stored.projected_comment).includes(forbidden), `${label}: branch_feedback leaked ${forbidden}`);
          }
        }
        if (idemKey) {
          assert.equal(
            stored.projected_comment,
            stored.ingested_comment,
            `${label}: ingested_events.payload.comments and branch_feedback.comments must be consistent`,
          );
        }
      }

      // 3e. Verify ALL known credential formats are redacted in legacy feedback.submitted (bypassing Universal & bypassing Edge Function)
      const credBatch = SYNTHETIC_CREDENTIALS.map((c) =>
        makeDirectEvent({
          aggregate_type: 'feedback',
          aggregate_id: randomUUID(),
          event_type: 'feedback.submitted',
          payload: {
            feedback_id: randomUUID(),
            rating: 5,
            comments: `Cred test ${c.label}: ${c.raw} done`,
            channel: 'dispenser_kiosk',
            idempotency_key: randomUUID(),
          },
        }),
      );
      // Half through Edge Function, half through direct SQL RPC
      const half = Math.ceil(credBatch.length / 2);
      const resEdgeCred = await handler(makePostReq(KEY_A_PRIMARY, credBatch.slice(0, half)));
      assert.equal(resEdgeCred.status, 200);
      const resRpcCred = callIngestSqlDirect(pg, INST_A_PRIMARY, credBatch.slice(half));
      assert.equal(resRpcCred.error, null);

      for (let i = 0; i < SYNTHETIC_CREDENTIALS.length; i++) {
        const c = SYNTHETIC_CREDENTIALS[i];
        const ev = credBatch[i];
        const idem = (ev.payload as Record<string, string>).idempotency_key;
        const row = pg.queryJson<{ ing: string; proj: string }>(`
          select jsonb_build_object(
            'ing', (select payload ->> 'comments' from public.ingested_events where event_id = '${ev.event_id}'::uuid),
            'proj', (select comments from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idem}'::uuid)
          )::text;
        `);
        assert.ok(!row.ing.includes(c.needle), `Legacy ingested_events leaked credential (${c.label}): ${row.ing}`);
        assert.ok(!row.proj.includes(c.needle), `Legacy branch_feedback leaked credential (${c.label}): ${row.proj}`);
        assert.equal(row.proj, row.ing, `Legacy credential (${c.label}) ingested vs projected must match`);
      }
    });

    // -------------------------------------------------------------------------
    // TEST 4: V2 feedback.submission_created redaction for answers[].text_value
    // -------------------------------------------------------------------------
    await runTest('4. V2 feedback.submission_created answers[].text_value with PII and credentials is redacted BEFORE ingested_events persistence and matches branch_feedback.answers & comments', async () => {
      const piiAnswer =
        'Kind doctor. CNIC 61101-9876543-2 and 61101 1122334 5, phone +92-301-9876543, email patient.beta@clinic.pk';

      // 4a. Universal mapper -> Portal Edge Function -> PostgreSQL
      const subIdA = randomUUID();
      const idemA = randomUUID();
      const qId = randomUUID();
      const mappedV2 = universalMapper.mapOutboxToDomainEvent(
        {
          id: 701,
          operation_id: randomUUID(),
          entity_type: 'feedback_submission',
          entity_id: subIdA,
          operation: 'INSERT',
          aggregate_sequence: 1,
          created_at: '2026-12-15T11:15:00.000Z',
          payload: {
            submission: {
              id: subIdA,
              questionnaire_id: qId,
              questionnaire_version_id: randomUUID(),
              ticket_id: randomUUID(),
              ticket_number_snapshot: 'B301',
              department_id: DEPT_A,
              department_name_snapshot: 'Attestation',
              channel: 'dispenser',
              origin_source: 'branch_dispenser',
              overall_score: 90,
              rating_equivalent: 4.6,
              is_complaint: false,
              idempotency_key: idemA,
            },
            answers: [
              { question_id: randomUUID(), question_key: 'overall', question_type: 'rating', numeric_value: 5, normalized_score: 100 },
              { question_id: randomUUID(), question_key: 'notes', question_type: 'free_text', text_value: piiAnswer },
            ],
          },
        },
        MAPPER_CTX,
      )!;
      const resA = await handler(makePostReq(KEY_A_PRIMARY, [mappedV2]));
      assert.equal(resA.status, 200);
      assert.equal((await resA.json()).accepted_count, 1);

      // 4b. Direct Edge Function (bypassing Universal)
      const subIdB = randomUUID();
      const idemB = randomUUID();
      const directV2Edge = makeDirectEvent({
        aggregate_type: 'feedback_submission',
        aggregate_id: subIdB,
        event_type: 'feedback.submission_created',
        schema_version: '2.0.0',
        payload: {
          submission_id: subIdB,
          questionnaire_id: qId,
          ticket_number_snapshot: 'B302',
          department_id: DEPT_A,
          channel: 'dispenser',
          overall_score: 80,
          rating_equivalent: 4,
          is_complaint: false,
          idempotency_key: idemB,
          answers: [
            { question_key: 'overall', question_type: 'rating', numeric_value: 4, normalized_score: 75 },
            { question_key: 'notes', question_type: 'free_text', text_value: piiAnswer },
          ],
        },
      });
      const resB = await handler(makePostReq(KEY_A_PRIMARY, [directV2Edge]));
      assert.equal(resB.status, 200);

      // 4c. Direct SQL RPC (bypassing Edge Function)
      const subIdC = randomUUID();
      const idemC = randomUUID();
      const directV2Rpc = makeDirectEvent({
        aggregate_type: 'feedback_submission',
        aggregate_id: subIdC,
        event_type: 'feedback.submission_created',
        schema_version: '2.0.0',
        payload: {
          submission_id: subIdC,
          questionnaire_id: qId,
          ticket_number_snapshot: 'B303',
          department_id: DEPT_A,
          channel: 'dispenser',
          overall_score: 80,
          rating_equivalent: 4,
          is_complaint: false,
          idempotency_key: idemC,
          answers: [
            { question_key: 'overall', question_type: 'rating', numeric_value: 4, normalized_score: 75 },
            { question_key: 'notes', question_type: 'free_text', text_value: piiAnswer },
          ],
        },
      });
      const rpcResC = callIngestSqlDirect(pg, INST_A_PRIMARY, [directV2Rpc]);
      assert.equal(rpcResC.error, null);

      for (const [label, eventId, idemKey] of [
        ['V2 Universal->Edge->DB', String(mappedV2.event_id), idemA],
        ['V2 DirectEdge->DB', String(directV2Edge.event_id), idemB],
        ['V2 DirectSQLRPC->DB', String(directV2Rpc.event_id), idemC],
      ] as const) {
        const stored = pg.queryJson<{
          ing_answers: Array<Record<string, unknown>>;
          proj_answers: Array<Record<string, unknown>>;
          proj_comments: string;
        }>(`
          select jsonb_build_object(
            'ing_answers', (select payload -> 'answers' from public.ingested_events where event_id = '${eventId}'::uuid),
            'proj_answers', (select answers from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idemKey}'::uuid),
            'proj_comments', (select comments from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idemKey}'::uuid)
          )::text;
        `);
        assert.equal(stored.ing_answers.length, 2, `${label}: answer count & order preserved`);
        assert.equal(stored.ing_answers[0].question_key, 'overall');
        assert.equal(stored.ing_answers[1].question_key, 'notes');
        assert.deepEqual(stored.proj_answers, stored.ing_answers, `${label}: branch_feedback.answers must equal ingested_events.payload.answers`);

        const textVal = String(stored.ing_answers[1].text_value ?? '');
        assert.ok(textVal.includes('Kind doctor.'), `${label}: normal feedback text preserved`);
        assert.equal(stored.proj_comments, textVal, `${label}: projected comments must match sanitized text_value`);
        for (const forbidden of ['61101-9876543-2', '61101 1122334 5', '301-9876543', 'patient.beta@clinic.pk']) {
          assert.ok(!textVal.includes(forbidden), `${label}: leaked ${forbidden} in answers[].text_value`);
          assert.ok(!stored.proj_comments.includes(forbidden), `${label}: leaked ${forbidden} in comments`);
        }
      }

      // 4d. All known credential formats in V2 answers[].text_value (direct Edge Function + direct SQL RPC)
      const v2CredBatch = SYNTHETIC_CREDENTIALS.map((c) =>
        makeDirectEvent({
          aggregate_type: 'feedback_submission',
          aggregate_id: randomUUID(),
          event_type: 'feedback.submission_created',
          schema_version: '2.0.0',
          payload: {
            submission_id: randomUUID(),
            rating_equivalent: 5,
            channel: 'dispenser',
            idempotency_key: randomUUID(),
            answers: [
              { question_key: 'overall', question_type: 'rating', numeric_value: 5 },
              { question_key: 'notes', question_type: 'free_text', text_value: `V2 cred ${c.label}: ${c.raw} ok` },
            ],
          },
        }),
      );
      const half = Math.ceil(v2CredBatch.length / 2);
      const resEdgeV2 = await handler(makePostReq(KEY_A_PRIMARY, v2CredBatch.slice(0, half)));
      assert.equal(resEdgeV2.status, 200);
      const resRpcV2 = callIngestSqlDirect(pg, INST_A_PRIMARY, v2CredBatch.slice(half));
      assert.equal(resRpcV2.error, null);

      for (let i = 0; i < SYNTHETIC_CREDENTIALS.length; i++) {
        const c = SYNTHETIC_CREDENTIALS[i];
        const ev = v2CredBatch[i];
        const idem = (ev.payload as Record<string, string>).idempotency_key;
        const row = pg.queryJson<{ ing_txt: string; proj_txt: string; proj_comments: string }>(`
          select jsonb_build_object(
            'ing_txt', (select payload -> 'answers' -> 1 ->> 'text_value' from public.ingested_events where event_id = '${ev.event_id}'::uuid),
            'proj_txt', (select answers -> 1 ->> 'text_value' from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idem}'::uuid),
            'proj_comments', (select comments from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idem}'::uuid)
          )::text;
        `);
        assert.ok(!row.ing_txt.includes(c.needle), `V2 ingested_events leaked ${c.label}: ${row.ing_txt}`);
        assert.ok(!row.proj_txt.includes(c.needle), `V2 branch_feedback.answers leaked ${c.label}: ${row.proj_txt}`);
        assert.ok(!row.proj_comments.includes(c.needle), `V2 branch_feedback.comments leaked ${c.label}: ${row.proj_comments}`);
        assert.equal(row.proj_txt, row.ing_txt);
        assert.equal(row.proj_comments, row.ing_txt);
      }
    });

    // -------------------------------------------------------------------------
    // TEST 5: Legitimate operational identifiers, normal feedback text, and
    //         out-of-scope reason fields remain uncorrupted end-to-end
    // -------------------------------------------------------------------------
    await runTest('5. Legitimate operational identifiers, normal feedback text (English & Urdu), and out-of-scope reason fields are preserved uncorrupted', async () => {
      const ticketId = randomUUID();
      const counterId = randomUUID();
      const qrHash = sha256Hex('opaque-tracking-token-wave21');
      const normalEn = 'My token is A001 (Token: B025) at Counter 3 on 2026-12-15. Wait time was 12 minutes, 5/5 stars!';
      const normalUr = 'آپ کی سروس بہت اچھی تھی، ٹکٹ A005 جلدی مکمل ہوا';

      const counterEv = universalMapper.mapOutboxToDomainEvent(
        {
          id: 801,
          operation_id: randomUUID(),
          entity_type: 'counters',
          entity_id: counterId,
          operation: 'UPDATE',
          aggregate_sequence: 1,
          created_at: '2026-12-15T12:00:00.000Z',
          payload: {
            id: counterId,
            counter_number: 3,
            name: 'Counter 3',
            department_id: DEPT_A,
            username: 'op_zain',
            status: 'online',
          },
        },
        MAPPER_CTX,
      )!;

      const ticketCreated = universalMapper.mapOutboxToDomainEvent(
        {
          id: 802,
          operation_id: randomUUID(),
          entity_type: 'tickets',
          entity_id: ticketId,
          operation: 'INSERT',
          aggregate_sequence: 1,
          created_at: '2026-12-15T12:00:05.000Z',
          payload: {
            id: ticketId,
            ticket_number: 'A501',
            department_id: DEPT_A,
            department_name: 'General Attestation',
            priority: 'normal',
            qr_token_hash: qrHash,
          },
        },
        MAPPER_CTX,
      )!;

      const ticketHeld = universalMapper.mapOutboxToDomainEvent(
        {
          id: 803,
          operation_id: randomUUID(),
          entity_type: 'tickets',
          entity_id: ticketId,
          operation: 'UPDATE',
          aggregate_sequence: 2,
          created_at: '2026-12-15T12:01:00.000Z',
          payload: {
            id: ticketId,
            ticket_number: 'A501',
            department_id: DEPT_A,
            status: 'hold',
            hold_reason: 'Awaiting photocopy verification',
          },
        },
        MAPPER_CTX,
      )!;

      const fbIdEn = randomUUID();
      const idemEn = randomUUID();
      const fbEn = universalMapper.mapOutboxToDomainEvent(
        {
          id: 804,
          operation_id: randomUUID(),
          entity_type: 'feedback',
          entity_id: fbIdEn,
          operation: 'INSERT',
          aggregate_sequence: 1,
          created_at: '2026-12-15T12:02:00.000Z',
          payload: {
            id: fbIdEn,
            ticket_id: ticketId,
            ticket_number: 'A501',
            department_id: DEPT_A,
            rating: 5,
            categories: ['service_quality'],
            comments: normalEn,
            channel: 'dispenser_kiosk',
            idempotency_key: idemEn,
          },
        },
        MAPPER_CTX,
      )!;

      const subIdUr = randomUUID();
      const idemUr = randomUUID();
      const fbUr = universalMapper.mapOutboxToDomainEvent(
        {
          id: 805,
          operation_id: randomUUID(),
          entity_type: 'feedback_submission',
          entity_id: subIdUr,
          operation: 'INSERT',
          aggregate_sequence: 1,
          created_at: '2026-12-15T12:03:00.000Z',
          payload: {
            submission: {
              id: subIdUr,
              questionnaire_id: randomUUID(),
              questionnaire_version_id: randomUUID(),
              ticket_id: ticketId,
              ticket_number_snapshot: 'A501',
              department_id: DEPT_A,
              channel: 'dispenser',
              origin_source: 'branch_dispenser',
              language: 'ur',
              overall_score: 100,
              rating_equivalent: 5,
              is_complaint: false,
              idempotency_key: idemUr,
            },
            answers: [{ question_key: 'comments', question_type: 'free_text', text_value: normalUr }],
          },
        },
        MAPPER_CTX,
      )!;

      const res = await handler(makePostReq(KEY_A_PRIMARY, [counterEv, ticketCreated, ticketHeld, fbEn, fbUr]));
      assert.equal(res.status, 200);
      assert.equal((await res.json()).accepted_count, 5);

      const verify = pg.queryJson<{
        counter_name: string;
        operator_username: string;
        ticket_number: string;
        qr_token_hash: string;
        hold_reason: string;
        en_ing: string;
        en_proj: string;
        ur_ing: string;
        ur_proj: string;
      }>(`
        select jsonb_build_object(
          'counter_name', (select counter_name from public.branch_current_counters where branch_id = '${BRANCH_A}'::uuid and counter_id = '${counterId}'::uuid),
          'operator_username', (select operator_username from public.branch_current_counters where branch_id = '${BRANCH_A}'::uuid and counter_id = '${counterId}'::uuid),
          'ticket_number', (select ticket_number from public.branch_current_tickets where branch_id = '${BRANCH_A}'::uuid and ticket_id = '${ticketId}'::uuid),
          'qr_token_hash', (select qr_token_hash from public.branch_current_tickets where branch_id = '${BRANCH_A}'::uuid and ticket_id = '${ticketId}'::uuid),
          'hold_reason', (select payload ->> 'hold_reason' from public.ingested_events where event_id = '${ticketHeld.event_id}'::uuid),
          'en_ing', (select payload ->> 'comments' from public.ingested_events where event_id = '${fbEn.event_id}'::uuid),
          'en_proj', (select comments from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idemEn}'::uuid),
          'ur_ing', (select payload -> 'answers' -> 0 ->> 'text_value' from public.ingested_events where event_id = '${fbUr.event_id}'::uuid),
          'ur_proj', (select comments from public.branch_feedback where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${idemUr}'::uuid)
        )::text;
      `);

      assert.equal(verify.counter_name, 'Counter 3');
      assert.equal(verify.operator_username, 'op_zain');
      assert.equal(verify.ticket_number, 'A501');
      assert.equal(verify.qr_token_hash, qrHash);
      assert.equal(verify.hold_reason, 'Awaiting photocopy verification');
      assert.equal(verify.en_ing, normalEn);
      assert.equal(verify.en_proj, normalEn);
      assert.equal(verify.ur_ing, normalUr);
      assert.equal(verify.ur_proj, normalUr);
    });

    // -------------------------------------------------------------------------
    // TEST 6: C-2 partial-batch handling, C-1, H-4, H-5, and password-only AAL1 remain intact
    // -------------------------------------------------------------------------
    await runTest('6. C-2 partial-batch isolation + FIFO deferral, C-1 cross-branch, H-4 lifecycle, H-5 installation spoofing, and password-only AAL1 remain intact', async () => {
      const poisonedAgg = randomUUID();
      const healthyTicket = makeDirectEvent();
      const healthyFeedback = makeDirectEvent({
        aggregate_type: 'feedback',
        aggregate_id: randomUUID(),
        event_type: 'feedback.submitted',
        payload: {
          feedback_id: randomUUID(),
          rating: 5,
          comments: 'Clean service, my email is hidden@test.com',
          channel: 'dispenser_kiosk',
          idempotency_key: randomUUID(),
        },
      });
      const poisonedHead = makeDirectEvent({
        aggregate_id: poisonedAgg,
        aggregate_sequence: 1,
        actor: { type: 'user', clientSecret: 'should_be_quarantined' },
      });
      const deferredFollower = makeDirectEvent({
        aggregate_id: poisonedAgg,
        aggregate_sequence: 2,
        event_type: 'ticket.called',
      });
      const poisonedMeta = makeDirectEvent({
        metadata: { timezone: 'Asia/Karachi', nested: { passphrase: 'quarantine_meta_secret' } },
      });

      const mixedRes = await handler(
        makePostReq(KEY_A_PRIMARY, [
          healthyTicket,
          poisonedHead,
          healthyFeedback,
          deferredFollower,
          poisonedMeta,
        ]),
      );
      assert.equal(mixedRes.status, 200);
      const mixedBody = await mixedRes.json();
      assert.equal(mixedBody.accepted_count, 2);
      assert.equal(mixedBody.rejected_count, 3);
      assert.deepEqual(mixedBody.accepted_ids, [healthyTicket.event_id, healthyFeedback.event_id]);

      const rejected = mixedBody.rejected_ids as RejectedBatchEvent[];
      assert.deepEqual(
        rejected.map((r) => [r.event_id, r.code, r.permanent]),
        [
          [poisonedHead.event_id, 'PROHIBITED_PII_OR_SECRET', true],
          [deferredFollower.event_id, 'AGGREGATE_FIFO_DEFERRED', false],
          [poisonedMeta.event_id, 'PROHIBITED_PII_OR_SECRET', true],
        ],
      );

      // Healthy feedback in mixed batch was redacted before persistence!
      const mixedFbRow = pg.queryJson<{ c: string }>(`
        select jsonb_build_object('c', payload ->> 'comments')::text
        from public.ingested_events where event_id = '${healthyFeedback.event_id}'::uuid;
      `);
      assert.ok(!mixedFbRow.c.includes('hidden@test.com'));
      assert.ok(mixedFbRow.c.includes('Clean service'));

      // C-1 cross-branch spoofing -> 403
      const crossBranchRes = await handler(
        makePostReq(KEY_A_PRIMARY, [makeDirectEvent({ branch_id: BRANCH_B })]),
      );
      assert.equal(crossBranchRes.status, 403);
      assert.equal((await crossBranchRes.json()).code, 'CROSS_BRANCH_ACCESS_REJECTED');

      // H-5 installation spoofing -> 403
      const instSpoofRes = await handler(
        makePostReq(KEY_A_PRIMARY, [makeDirectEvent({ installation_id: INST_A_SIBLING })]),
      );
      assert.equal(instSpoofRes.status, 403);
      assert.equal((await instSpoofRes.json()).code, 'INSTALLATION_MISMATCH');

      // H-4 suspended & revoked -> 403
      assert.equal((await handler(makePostReq(KEY_A_SUSPENDED, []))).status, 403);
      assert.equal((await handler(makePostReq(KEY_A_REVOKED, []))).status, 403);

      // Password-only AAL1 preserved
      const aalUid = '99990000-0000-4000-8000-000000000021';
      const aalCheck = pg.queryJson<{ aal1: boolean; missing_aal: boolean }>(`
        begin;
        insert into auth.users (id, email, email_confirmed_at) values ('${aalUid}', 'w21-aal@qms.local', now());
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
    console.log(` ALL ${results.length} WAVE 2.1 CROSS-REPO PII & CONTRACT TESTS PASSED!`);
  } else {
    console.error(` ${failed.length} of ${results.length} WAVE 2.1 TESTS FAILED!`);
    process.exitCode = 1;
  }
  console.log('=============================================================================\n');
}

await main();
