/**
 * Cross-Repository Verification Suite: Wave 2.3 — Feedback Submission Identity
 * & Complaint Lifecycle.
 *
 * Uses:
 *   1. QMS Universal's REAL `branchEventMapper.js` loaded from sibling repo.
 *   2. QMS Head Office Portal's REAL `branch-sync-ingest` & `branch-sync-watermarks`
 *      Edge Function handlers.
 *   3. An ephemeral local PostgreSQL 15+ instance in `os.tmpdir()` replaying the
 *      full Portal migration chain, verifying the pre-fix silent 0-row complaint
 *      update defect, applying `20261215000600_feedback_submission_identity_and_complaint_lifecycle.sql`,
 *      and validating all Wave 2.3 invariants end-to-end.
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
import {
  createBranchSyncWatermarksHandler,
  type WatermarksDbClient,
} from '../supabase/functions/branch-sync-watermarks/handler.ts';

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
const WAVE23_MIGRATION = '20261215000600_feedback_submission_identity_and_complaint_lifecycle.sql';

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
const QUESTIONNAIRE_A = '99991111-1111-4111-8111-111111111111';
const VERSION_A = '99992222-2222-4222-8222-222222222222';
const INST_A_PRIMARY = 'a0000001-0000-4000-8000-000000000001';
const INST_B_PRIMARY = 'b0000001-0000-4000-8000-000000000001';

const KEY_A_PRIMARY = 'inst_live_w23_alpha_primary_0123456789abcdef0123456789abcdef';
const KEY_B_PRIMARY = 'inst_live_w23_beta_primary_fedcba9876543210fedcba9876543210';

const MAPPER_CTX_A = {
  branchId: BRANCH_A,
  installationId: INST_A_PRIMARY,
  timezone: 'Asia/Karachi',
};

const MAPPER_CTX_B = {
  branchId: BRANCH_B,
  installationId: INST_B_PRIMARY,
  timezone: 'Asia/Karachi',
};

interface FeedbackDbRow {
  id: string;
  branch_id: string;
  submission_id: string | null;
  idempotency_key: string;
  rating: number | null;
  comments: string | null;
  answers: Array<Record<string, unknown>> | null;
  is_complaint: boolean;
  complaint_status: string | null;
  resolution_notes: string | null;
  resolved_at: string | null;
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
      ('${INST_A_PRIMARY}', '${BRANCH_A}', 'w23-alpha-1', 'Alpha Server 1', 'active',
       '${KEY_A_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_A_PRIMARY)}'),
      ('${INST_B_PRIMARY}', '${BRANCH_B}', 'w23-beta-1', 'Beta Server 1', 'active',
       '${KEY_B_PRIMARY.slice(0, 16)}', '${sha256Hex(KEY_B_PRIMARY)}');
  `);
}

function createPgClients(pg: EphemeralLocalPostgres): {
  ingestClient: IngestDbClient;
  watermarksClient: WatermarksDbClient;
} {
  const findInstallationByKeyHash = async (apiKeyHash: string) =>
    pg.queryJsonWithPgError<IngestInstallationRecord | null>(`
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

  const ingestClient: IngestDbClient = {
    findInstallationByKeyHash,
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

  const watermarksClient: WatermarksDbClient = {
    findInstallationByKeyHash,
    async getWatermarks(installationId: string) {
      return pg.queryJsonWithPgError<Record<string, unknown>>(`
        begin;
        set local role service_role;
        select public.get_branch_sync_watermarks(${sqlLiteral(installationId)}::uuid)::text;
        commit;
      `);
    },
  };

  return { ingestClient, watermarksClient };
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

function getFeedbackByIdempotency(pg: EphemeralLocalPostgres, branchId: string, idempotencyKey: string): FeedbackDbRow | null {
  return pg.queryJson<FeedbackDbRow | null>(`
    select coalesce((
      select row_to_json(t)::text
      from (
        select id, branch_id, submission_id, idempotency_key, rating, comments, answers,
               is_complaint, complaint_status, resolution_notes,
               to_char(resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as resolved_at,
               aggregate_sequence::int as aggregate_sequence
        from public.branch_feedback
        where branch_id = '${branchId}'::uuid and idempotency_key = '${idempotencyKey}'::uuid
      ) t
    ), 'null');
  `);
}

function getFeedbackBySubmission(pg: EphemeralLocalPostgres, branchId: string, submissionId: string): FeedbackDbRow | null {
  return pg.queryJson<FeedbackDbRow | null>(`
    select coalesce((
      select row_to_json(t)::text
      from (
        select id, branch_id, submission_id, idempotency_key, rating, comments, answers,
               is_complaint, complaint_status, resolution_notes,
               to_char(resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as resolved_at,
               aggregate_sequence::int as aggregate_sequence
        from public.branch_feedback
        where branch_id = '${branchId}'::uuid and submission_id = '${submissionId}'::uuid
      ) t
    ), 'null');
  `);
}

function countFeedbackForBranch(pg: EphemeralLocalPostgres, branchId: string): number {
  const row = pg.queryJson<{ cnt: number }>(`
    select jsonb_build_object('cnt', count(*)::int)::text
    from public.branch_feedback
    where branch_id = '${branchId}'::uuid;
  `);
  return row.cnt;
}

function countIngestedEvent(pg: EphemeralLocalPostgres, eventId: string): number {
  const row = pg.queryJson<{ cnt: number }>(`
    select jsonb_build_object('cnt', count(*)::int)::text
    from public.ingested_events
    where event_id = '${eventId}'::uuid;
  `);
  return row.cnt;
}

function mapSubmissionCreated(
  ctx: Record<string, unknown>,
  opts: {
    outboxId?: number;
    eventId?: string;
    submissionId: string;
    idempotencyKey: string;
    seq?: number;
    isComplaint?: boolean;
    complaintStatus?: string;
    ratingEquivalent?: number;
    overallScore?: number;
    commentText?: string;
    departmentId?: string;
    occurredAt?: string;
  },
): Record<string, unknown> {
  const ev = universalMapper.mapOutboxToDomainEvent(
    {
      id: opts.outboxId ?? 1001,
      operation_id: opts.eventId ?? randomUUID(),
      entity_type: 'feedback_submission',
      entity_id: opts.submissionId,
      operation: 'INSERT',
      aggregate_sequence: opts.seq ?? 1,
      created_at: opts.occurredAt ?? '2026-12-15T12:00:00.000Z',
      payload: {
        submission: {
          id: opts.submissionId,
          idempotency_key: opts.idempotencyKey,
          questionnaire_id: QUESTIONNAIRE_A,
          questionnaire_version_id: VERSION_A,
          department_id: opts.departmentId ?? DEPT_A,
          channel: 'dispenser',
          origin_source: 'branch_dispenser',
          is_anonymous: true,
          language: 'en',
          overall_score: opts.overallScore ?? 20,
          rating_equivalent: opts.ratingEquivalent ?? 1,
          is_complaint: opts.isComplaint ?? true,
          complaint_reasons: (opts.isComplaint ?? true) ? ['long_wait'] : [],
          complaint_status: opts.complaintStatus ?? ((opts.isComplaint ?? true) ? 'open' : 'none'),
          submitted_at: opts.occurredAt ?? '2026-12-15T12:00:00.000Z',
        },
        answers: [
          {
            question_key: 'overall',
            question_type: 'rating',
            numeric_value: opts.ratingEquivalent ?? 1,
            normalized_score: opts.overallScore ?? 20,
            is_complaint_flag: opts.isComplaint ?? true,
          },
          {
            question_key: 'remarks',
            question_type: 'free_text',
            text_value: opts.commentText ?? 'Long queue delay at desk',
            is_complaint_flag: false,
          },
        ],
      },
    },
    ctx,
  );
  assert.ok(ev, 'Expected feedback.submission_created event from Universal mapper');
  return ev;
}

function mapComplaintUpdated(
  ctx: Record<string, unknown>,
  opts: {
    outboxId?: number;
    eventId?: string;
    submissionId: string;
    idempotencyKey?: string | null;
    seq: number;
    complaintStatus: string;
    resolutionNotes?: string | null;
    resolvedAt?: string | null;
    occurredAt?: string;
  },
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    submission_id: opts.submissionId,
    complaint_status: opts.complaintStatus,
    updated_by_username: 'branch_admin',
  };
  if (opts.idempotencyKey !== undefined && opts.idempotencyKey !== null) {
    payload.idempotency_key = opts.idempotencyKey;
  }
  if (opts.resolutionNotes !== undefined) {
    payload.resolution_notes = opts.resolutionNotes;
  }
  if (opts.resolvedAt !== undefined) {
    payload.resolved_at = opts.resolvedAt;
  }

  const ev = universalMapper.mapOutboxToDomainEvent(
    {
      id: opts.outboxId ?? 2000 + opts.seq,
      operation_id: opts.eventId ?? randomUUID(),
      entity_type: 'feedback_complaint',
      entity_id: opts.submissionId,
      operation: 'UPDATE',
      aggregate_sequence: opts.seq,
      created_at: opts.occurredAt ?? '2026-12-15T12:10:00.000Z',
      payload,
    },
    ctx,
  );
  assert.ok(ev, 'Expected feedback.complaint_status_updated event from Universal mapper');
  return ev;
}

async function main() {
  const binDir = resolvePgBinDir();
  const dataDir = mkdtempSync(join(tmpdir(), 'qms_w23_fb_pg_'));
  const port = await getFreePort();
  const pg = new EphemeralLocalPostgres(binDir, dataDir, port);

  console.log('\n=============================================================================');
  console.log(' WAVE 2.3 — FEEDBACK SUBMISSION IDENTITY & COMPLAINT LIFECYCLE SUITE');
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
      if (skipEnvSpecific.has(file) || file >= WAVE23_MIGRATION) continue;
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

    const { ingestClient, watermarksClient } = createPgClients(pg);
    const silentLogger = { error: () => {}, warn: () => {} };
    const handler = createBranchSyncIngestHandler({
      createDbClient: () => ingestClient,
      logger: silentLogger,
    });
    const watermarksHandler = createBranchSyncWatermarksHandler({
      createDbClient: () => watermarksClient,
    });

    // -------------------------------------------------------------------------
    // TEST 0: Pre-fix baseline reproduces silent 0-row complaint update defect,
    //         and applying Wave 2.3 migration backfills & reconciles it cleanly
    // -------------------------------------------------------------------------
    const preSubId = randomUUID();
    const preIdempKey = randomUUID();
    const preResolvedAt = '2026-12-15T11:30:00.000Z';

    await runTest('0. Pre-fix SQL baseline reproduces silent 0-row complaint update when submission_id != idempotency_key, and Wave 2.3 migration backfills it', async () => {
      const preCreate = mapSubmissionCreated(MAPPER_CTX_A, {
        submissionId: preSubId,
        idempotencyKey: preIdempKey,
        seq: 1,
        commentText: 'Pre-migration complaint submission',
        occurredAt: '2026-12-15T11:00:00.000Z',
      });
      const preLegacyUpdate = mapComplaintUpdated(MAPPER_CTX_A, {
        submissionId: preSubId,
        idempotencyKey: null, // legacy complaint event without idempotency_key
        seq: 2,
        complaintStatus: 'resolved',
        resolutionNotes: 'Pre-migration resolution with phone 03001112222',
        resolvedAt: preResolvedAt,
        occurredAt: preResolvedAt,
      });

      const preRes = await handler(makePostReq(KEY_A_PRIMARY, [preCreate, preLegacyUpdate]));
      assert.equal(preRes.status, 200);
      const preJson = (await preRes.json()) as { accepted_count: number };
      assert.equal(preJson.accepted_count, 2, 'Pre-fix silently returned accepted_count=2');

      const preRow = pg.queryJson<{ complaint_status: string; aggregate_sequence: number }>(`
        select row_to_json(t)::text from (
          select complaint_status, aggregate_sequence::int as aggregate_sequence
          from public.branch_feedback
          where branch_id = '${BRANCH_A}'::uuid and idempotency_key = '${preIdempKey}'::uuid
        ) t;
      `);
      assert.equal(preRow.complaint_status, 'open', 'Pre-fix bug: complaint_status remained open (0 rows updated!)');
      assert.equal(preRow.aggregate_sequence, 1, 'Pre-fix bug: aggregate_sequence remained 1');

      // Now apply Wave 2.3 migration and verify automatic backfill + reconciliation!
      pg.execFile(join(MIGRATIONS_DIR, WAVE23_MIGRATION));

      const afterMig = getFeedbackBySubmission(pg, BRANCH_A, preSubId);
      assert.ok(afterMig, 'Backfill must link pre-existing branch_feedback row to submission_id');
      assert.equal(afterMig.idempotency_key, preIdempKey);
      assert.equal(afterMig.submission_id, preSubId);
      assert.notEqual(afterMig.id, preSubId, 'Portal PK remains distinct from Universal submission_id');
      assert.equal(afterMig.complaint_status, 'resolved', 'Backfill reconciled previously dropped complaint update');
      assert.equal(afterMig.aggregate_sequence, 2);
      assert.equal(afterMig.resolved_at, preResolvedAt);
      assert.ok(afterMig.resolution_notes && !afterMig.resolution_notes.includes('03001112222'));
    });

    // -------------------------------------------------------------------------
    // TEST 1 & 2: Distinct submission_id vs idempotency_key + full lifecycle
    //             open -> reviewed -> resolved
    // -------------------------------------------------------------------------
    const sub1Id = randomUUID();
    const sub1Idemp = randomUUID();
    const sub1CreateEvId = randomUUID();
    const sub1ReviewEvId = randomUUID();
    const sub1ResolveEvId = randomUUID();
    const sub1ResolvedAt = '2026-12-15T12:45:00.000Z';

    await runTest('1 & 2. Submission with distinct submission_id != idempotency_key creates mapped record and reflects open -> reviewed -> resolved transitions', async () => {
      const createEv = mapSubmissionCreated(MAPPER_CTX_A, {
        eventId: sub1CreateEvId,
        submissionId: sub1Id,
        idempotencyKey: sub1Idemp,
        seq: 1,
        commentText: 'Wait time exceeded 40 minutes at Counter 3',
        occurredAt: '2026-12-15T12:00:00.000Z',
      });

      const createRes = await handler(
        makePostReq(KEY_A_PRIMARY, [createEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(createRes.status, 200);
      const createJson = (await createRes.json()) as { accepted_count: number; accepted_ids: string[] };
      assert.equal(createJson.accepted_count, 1);
      assert.deepEqual(createJson.accepted_ids, [sub1CreateEvId]);

      const rowOpen = getFeedbackBySubmission(pg, BRANCH_A, sub1Id);
      assert.ok(rowOpen, 'Row must be addressable by (branch_id, submission_id)');
      assert.equal(rowOpen.submission_id, sub1Id);
      assert.equal(rowOpen.idempotency_key, sub1Idemp);
      assert.notEqual(rowOpen.id, sub1Id);
      assert.notEqual(rowOpen.id, sub1Idemp);
      assert.equal(rowOpen.is_complaint, true);
      assert.equal(rowOpen.complaint_status, 'open');
      assert.equal(rowOpen.resolution_notes, null);
      assert.equal(rowOpen.resolved_at, null);
      assert.equal(rowOpen.aggregate_sequence, 1);

      // Step 2: open -> reviewed (with both submission_id and idempotency_key from Universal mapper)
      const reviewEv = mapComplaintUpdated(MAPPER_CTX_A, {
        eventId: sub1ReviewEvId,
        submissionId: sub1Id,
        idempotencyKey: sub1Idemp,
        seq: 2,
        complaintStatus: 'reviewed',
        resolutionNotes: 'Supervisor reviewing queue logs for Counter 3',
        occurredAt: '2026-12-15T12:20:00.000Z',
      });
      assert.equal((reviewEv.payload as Record<string, unknown>).idempotency_key, sub1Idemp);

      const reviewRes = await handler(
        makePostReq(KEY_A_PRIMARY, [reviewEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(reviewRes.status, 200);
      const reviewJson = (await reviewRes.json()) as { accepted_count: number; accepted_ids: string[] };
      assert.equal(reviewJson.accepted_count, 1);
      assert.deepEqual(reviewJson.accepted_ids, [sub1ReviewEvId]);

      const rowReviewed = getFeedbackBySubmission(pg, BRANCH_A, sub1Id)!;
      assert.equal(rowReviewed.id, rowOpen.id, 'Must update the exact same Portal record');
      assert.equal(rowReviewed.complaint_status, 'reviewed');
      assert.equal(rowReviewed.resolution_notes, 'Supervisor reviewing queue logs for Counter 3');
      assert.equal(rowReviewed.resolved_at, null);
      assert.equal(rowReviewed.aggregate_sequence, 2);

      // Step 3: reviewed -> resolved
      const resolveEv = mapComplaintUpdated(MAPPER_CTX_A, {
        eventId: sub1ResolveEvId,
        submissionId: sub1Id,
        idempotencyKey: sub1Idemp,
        seq: 3,
        complaintStatus: 'resolved',
        resolutionNotes: 'Added backup counter and cleared backlog',
        resolvedAt: sub1ResolvedAt,
        occurredAt: sub1ResolvedAt,
      });

      const resolveRes = await handler(
        makePostReq(KEY_A_PRIMARY, [resolveEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(resolveRes.status, 200);
      const resolveJson = (await resolveRes.json()) as { accepted_count: number; accepted_ids: string[] };
      assert.equal(resolveJson.accepted_count, 1);
      assert.deepEqual(resolveJson.accepted_ids, [sub1ResolveEvId]);

      const rowResolved = getFeedbackBySubmission(pg, BRANCH_A, sub1Id)!;
      assert.equal(rowResolved.id, rowOpen.id);
      assert.equal(rowResolved.complaint_status, 'resolved');
      assert.equal(rowResolved.resolution_notes, 'Added backup counter and cleared backlog');
      assert.equal(rowResolved.resolved_at, sub1ResolvedAt);
      assert.equal(rowResolved.aggregate_sequence, 3);
      assert.equal(rowResolved.comments, 'Wait time exceeded 40 minutes at Counter 3');
    });

    // -------------------------------------------------------------------------
    // TEST 3: Legacy complaint events containing ONLY submission_id
    // -------------------------------------------------------------------------
    await runTest('3. Legacy complaint events containing ONLY submission_id update both newly created rows and legacy rows without submission_id', async () => {
      // 3a. Submission created with distinct submission_id != idempotency_key, then updated by legacy event with ONLY submission_id
      const subLegacyEvtId = randomUUID();
      const subLegacyEvtIdemp = randomUUID();
      const createEv = mapSubmissionCreated(MAPPER_CTX_A, {
        submissionId: subLegacyEvtId,
        idempotencyKey: subLegacyEvtIdemp,
        seq: 1,
        commentText: 'Legacy event compatibility test',
      });
      const legacyUpdateEv = mapComplaintUpdated(MAPPER_CTX_A, {
        submissionId: subLegacyEvtId,
        idempotencyKey: null, // omitted!
        seq: 2,
        complaintStatus: 'reviewed',
        resolutionNotes: 'Handled via legacy event containing only submission_id',
      });
      assert.equal((legacyUpdateEv.payload as Record<string, unknown>).idempotency_key, undefined);

      const res3a = await handler(
        makePostReq(KEY_A_PRIMARY, [createEv, legacyUpdateEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(res3a.status, 200);
      const body3a = (await res3a.json()) as { accepted_count: number };
      assert.equal(body3a.accepted_count, 2);

      const row3a = getFeedbackBySubmission(pg, BRANCH_A, subLegacyEvtId)!;
      assert.equal(row3a.complaint_status, 'reviewed');
      assert.equal(row3a.resolution_notes, 'Handled via legacy event containing only submission_id');
      assert.equal(row3a.aggregate_sequence, 2);

      // 3b. Cloud-QR / pre-Wave-2.3 row with submission_id IS NULL where id = submissionId (pulled to Universal and triaged locally)
      const cloudQrPk = randomUUID();
      const cloudQrIdemp = randomUUID();
      pg.execSql(`
        insert into public.branch_feedback (
          id, branch_id, rating, categories, comments, channel, idempotency_key, is_complaint, complaint_status, aggregate_sequence
        ) values (
          '${cloudQrPk}', '${BRANCH_A}', 1, ARRAY['service_quality'], 'Cloud QR complaint', 'mobile_qr',
          '${cloudQrIdemp}', true, 'open', 1
        );
      `);

      const cloudQrUpdateEv = mapComplaintUpdated(MAPPER_CTX_A, {
        submissionId: cloudQrPk,
        idempotencyKey: null,
        seq: 2,
        complaintStatus: 'resolved',
        resolutionNotes: 'Cloud QR complaint resolved locally',
        resolvedAt: '2026-12-15T13:15:00.000Z',
      });
      const res3b = await handler(
        makePostReq(KEY_A_PRIMARY, [cloudQrUpdateEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(res3b.status, 200);
      const row3b = getFeedbackByIdempotency(pg, BRANCH_A, cloudQrIdemp)!;
      assert.equal(row3b.id, cloudQrPk);
      assert.equal(row3b.submission_id, cloudQrPk, 'Legacy cloud-QR row linked to submission_id on match');
      assert.equal(row3b.complaint_status, 'resolved');
      assert.equal(row3b.resolution_notes, 'Cloud QR complaint resolved locally');
    });

    // -------------------------------------------------------------------------
    // TEST 4: Duplicate event replay without duplicate records or harmful state changes
    // -------------------------------------------------------------------------
    await runTest('4. Duplicate event replay (exact event_id & alternate-event_id creation replay) produces zero duplicates and zero state regression', async () => {
      const countBefore = countFeedbackForBranch(pg, BRANCH_A);

      // 4a. Exact event_id replay of creation + reviewed + resolved for sub1
      const replayBatch = [
        mapSubmissionCreated(MAPPER_CTX_A, {
          eventId: sub1CreateEvId,
          submissionId: sub1Id,
          idempotencyKey: sub1Idemp,
          seq: 1,
          commentText: 'Wait time exceeded 40 minutes at Counter 3',
        }),
        mapComplaintUpdated(MAPPER_CTX_A, {
          eventId: sub1ReviewEvId,
          submissionId: sub1Id,
          idempotencyKey: sub1Idemp,
          seq: 2,
          complaintStatus: 'reviewed',
          resolutionNotes: 'Supervisor reviewing queue logs for Counter 3',
        }),
        mapComplaintUpdated(MAPPER_CTX_A, {
          eventId: sub1ResolveEvId,
          submissionId: sub1Id,
          idempotencyKey: sub1Idemp,
          seq: 3,
          complaintStatus: 'resolved',
          resolutionNotes: 'Added backup counter and cleared backlog',
          resolvedAt: sub1ResolvedAt,
        }),
      ];

      const replayRes = await handler(
        makePostReq(KEY_A_PRIMARY, replayBatch, { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(replayRes.status, 200);
      const replayBody = (await replayRes.json()) as {
        accepted_count: number;
        duplicate_count: number;
        accepted_ids: string[];
      };
      assert.equal(replayBody.accepted_count, 0);
      assert.equal(replayBody.duplicate_count, 3);
      assert.deepEqual(replayBody.accepted_ids, [sub1CreateEvId, sub1ReviewEvId, sub1ResolveEvId]);

      // 4b. Stale v2 complaint update with NEW event_id and lower seq -> 409 stale, state untouched
      const staleEvId = randomUUID();
      const staleEv = mapComplaintUpdated(MAPPER_CTX_A, {
        eventId: staleEvId,
        submissionId: sub1Id,
        idempotencyKey: sub1Idemp,
        seq: 2, // <= current watermark 3
        complaintStatus: 'open',
        resolutionNotes: 'Should NEVER overwrite resolved status',
      });
      const staleRes = await handler(
        makePostReq(KEY_A_PRIMARY, [staleEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(staleRes.status, 409);
      assert.equal(countIngestedEvent(pg, staleEvId), 0);

      // 4c. Alternate-event_id replay of creation at higher seq -> NO duplicate row, NO regression of resolved state!
      const altCreateEv = mapSubmissionCreated(MAPPER_CTX_A, {
        eventId: randomUUID(),
        submissionId: sub1Id,
        idempotencyKey: sub1Idemp,
        seq: 4,
        complaintStatus: 'open',
        commentText: 'Attempted duplicate creation replay',
      });
      const altRes = await handler(
        makePostReq(KEY_A_PRIMARY, [altCreateEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(altRes.status, 200);

      assert.equal(countFeedbackForBranch(pg, BRANCH_A), countBefore, 'Zero duplicate rows allowed');
      const sub1After = getFeedbackBySubmission(pg, BRANCH_A, sub1Id)!;
      assert.equal(sub1After.complaint_status, 'resolved', 'Resolved status must NOT regress to open');
      assert.equal(sub1After.resolution_notes, 'Added backup counter and cleared backlog');
      assert.equal(sub1After.resolved_at, sub1ResolvedAt);
      assert.equal(sub1After.comments, 'Wait time exceeded 40 minutes at Counter 3');
    });

    // -------------------------------------------------------------------------
    // TEST 5: Rejection / safe handling of unknown submission IDs & ambiguous identities
    // -------------------------------------------------------------------------
    await runTest('5. Unknown submission IDs and ambiguous/conflicting identities are rejected cleanly without silent success or poison-pilling unrelated events', async () => {
      // 5a. Solo unknown complaint update -> HTTP 422, success: false, accepted_count: 0, NOT in ingested_events
      const unknownSubId = randomUUID();
      const unknownEvId = randomUUID();
      const unknownEv = mapComplaintUpdated(MAPPER_CTX_A, {
        eventId: unknownEvId,
        submissionId: unknownSubId,
        idempotencyKey: randomUUID(),
        seq: 2,
        complaintStatus: 'resolved',
        resolutionNotes: 'Orphan update',
      });

      const soloRes = await handler(
        makePostReq(KEY_A_PRIMARY, [unknownEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(soloRes.status, 422, 'Unknown complaint update must NEVER return 200 success');
      const soloBody = (await soloRes.json()) as {
        success: boolean;
        code: string;
        accepted_count: number;
        rejected_count: number;
        accepted_ids: string[];
        rejected_ids: Array<{ event_id: string; code: string; permanent: boolean }>;
      };
      assert.equal(soloBody.success, false);
      assert.equal(soloBody.code, 'FEEDBACK_SUBMISSION_NOT_FOUND');
      assert.equal(soloBody.accepted_count, 0);
      assert.equal(soloBody.rejected_count, 1);
      assert.deepEqual(soloBody.accepted_ids, []);
      assert.equal(soloBody.rejected_ids[0].event_id, unknownEvId);
      assert.equal(soloBody.rejected_ids[0].code, 'FEEDBACK_SUBMISSION_NOT_FOUND');
      assert.equal(soloBody.rejected_ids[0].permanent, false);
      assert.equal(countIngestedEvent(pg, unknownEvId), 0, 'Unmatched event must NOT be written to ingested_events');

      // 5b. Mixed batch: healthy ticket + unknown complaint + follower for unknown complaint
      const healthyTicketId = randomUUID();
      const healthyTicketEvId = randomUUID();
      const healthyTicketEv = universalMapper.mapOutboxToDomainEvent(
        {
          id: 5001,
          operation_id: healthyTicketEvId,
          entity_type: 'tickets',
          entity_id: healthyTicketId,
          operation: 'INSERT',
          aggregate_sequence: 1,
          created_at: '2026-12-15T13:00:00.000Z',
          payload: {
            id: healthyTicketId,
            ticket_number: 'W23-01',
            department_id: DEPT_A,
            status: 'waiting',
            priority: 'normal',
          },
        },
        MAPPER_CTX_A,
      )!;
      const unknownEv2Id = randomUUID();
      const unknownEv2 = mapComplaintUpdated(MAPPER_CTX_A, {
        eventId: unknownEv2Id,
        submissionId: unknownSubId,
        idempotencyKey: randomUUID(),
        seq: 2,
        complaintStatus: 'reviewed',
      });
      const unknownFollowId = randomUUID();
      const unknownFollow = mapComplaintUpdated(MAPPER_CTX_A, {
        eventId: unknownFollowId,
        submissionId: unknownSubId,
        idempotencyKey: randomUUID(),
        seq: 3,
        complaintStatus: 'resolved',
      });

      const mixedRes = await handler(
        makePostReq(KEY_A_PRIMARY, [healthyTicketEv, unknownEv2, unknownFollow], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(mixedRes.status, 200);
      const mixedBody = (await mixedRes.json()) as {
        accepted_count: number;
        rejected_count: number;
        accepted_ids: string[];
        rejected_ids: Array<{ event_id: string; code: string }>;
      };
      assert.equal(mixedBody.accepted_count, 1);
      assert.equal(mixedBody.rejected_count, 2);
      assert.deepEqual(mixedBody.accepted_ids, [healthyTicketEvId]);
      assert.deepEqual(
        mixedBody.rejected_ids.map((r) => [r.event_id, r.code]),
        [
          [unknownEv2Id, 'FEEDBACK_SUBMISSION_NOT_FOUND'],
          [unknownFollowId, 'AGGREGATE_FIFO_DEFERRED'],
        ],
      );
      assert.equal(countIngestedEvent(pg, unknownEv2Id), 0);
      assert.equal(countIngestedEvent(pg, unknownFollowId), 0);

      // 5c. Ambiguous / conflicting identity: submission_id of row A + idempotency_key of row B -> rejected permanently, neither touched!
      const ambSubA = randomUUID();
      const ambIdempA = randomUUID();
      const ambSubB = randomUUID();
      const ambIdempB = randomUUID();
      const seedAmb = await handler(
        makePostReq(
          KEY_A_PRIMARY,
          [
            mapSubmissionCreated(MAPPER_CTX_A, { submissionId: ambSubA, idempotencyKey: ambIdempA, seq: 1 }),
            mapSubmissionCreated(MAPPER_CTX_A, { submissionId: ambSubB, idempotencyKey: ambIdempB, seq: 1 }),
          ],
          { 'x-sync-protocol-version': '2' },
        ),
      );
      assert.equal(seedAmb.status, 200);

      const conflictEvId = randomUUID();
      const conflictEv = mapComplaintUpdated(MAPPER_CTX_A, {
        eventId: conflictEvId,
        submissionId: ambSubA,
        idempotencyKey: ambIdempB, // points to a DIFFERENT row!
        seq: 2,
        complaintStatus: 'resolved',
      });
      const conflictRes = await handler(
        makePostReq(KEY_A_PRIMARY, [conflictEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(conflictRes.status, 422);
      const conflictBody = (await conflictRes.json()) as {
        success: boolean;
        code: string;
        rejected_ids: Array<{ code: string; permanent: boolean }>;
      };
      assert.equal(conflictBody.success, false);
      assert.equal(conflictBody.code, 'FEEDBACK_SUBMISSION_AMBIGUOUS');
      assert.equal(conflictBody.rejected_ids[0].permanent, true);
      assert.equal(countIngestedEvent(pg, conflictEvId), 0);
      assert.equal(getFeedbackBySubmission(pg, BRANCH_A, ambSubA)?.complaint_status, 'open');
      assert.equal(getFeedbackBySubmission(pg, BRANCH_A, ambSubB)?.complaint_status, 'open');

      // 5d. Mismatched idempotency_key for existing submission_id -> FEEDBACK_IDENTITY_CONFLICT
      const mismatchEv = mapComplaintUpdated(MAPPER_CTX_A, {
        submissionId: ambSubA,
        idempotencyKey: randomUUID(),
        seq: 2,
        complaintStatus: 'resolved',
      });
      const mismatchRes = await handler(
        makePostReq(KEY_A_PRIMARY, [mismatchEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(mismatchRes.status, 422);
      assert.equal((await mismatchRes.json()).code, 'FEEDBACK_IDENTITY_CONFLICT');
      assert.equal(getFeedbackBySubmission(pg, BRANCH_A, ambSubA)?.complaint_status, 'open');

      // 5e. Envelope aggregate_id != payload.submission_id -> FEEDBACK_IDENTITY_CONFLICT
      const envMismatchEv = {
        ...mapComplaintUpdated(MAPPER_CTX_A, {
          submissionId: ambSubA,
          idempotencyKey: ambIdempA,
          seq: 2,
          complaintStatus: 'resolved',
        }),
        aggregate_id: ambSubB,
      };
      const envMismatchRes = await handler(
        makePostReq(KEY_A_PRIMARY, [envMismatchEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(envMismatchRes.status, 422);
      assert.equal((await envMismatchRes.json()).code, 'FEEDBACK_IDENTITY_CONFLICT');
      assert.equal(getFeedbackBySubmission(pg, BRANCH_A, ambSubA)?.complaint_status, 'open');
      assert.equal(getFeedbackBySubmission(pg, BRANCH_A, ambSubB)?.complaint_status, 'open');
    });

    // -------------------------------------------------------------------------
    // TEST 6: Cross-branch submission ID spoofing
    // -------------------------------------------------------------------------
    await runTest('6. Cross-branch submission ID spoofing is rejected (both spoofed branch_id 403 and authenticated Branch B targeting Branch A submission_id/idempotency_key)', async () => {
      const targetSubA = randomUUID();
      const targetIdempA = randomUUID();
      const createA = await handler(
        makePostReq(
          KEY_A_PRIMARY,
          [mapSubmissionCreated(MAPPER_CTX_A, { submissionId: targetSubA, idempotencyKey: targetIdempA, seq: 1 })],
          { 'x-sync-protocol-version': '2' },
        ),
      );
      assert.equal(createA.status, 200);

      // 6a. Branch B key with declared branch_id = BRANCH_A -> 403 CROSS_BRANCH_ACCESS_REJECTED
      const spoofBranchHeaderEv = mapComplaintUpdated(MAPPER_CTX_A, {
        submissionId: targetSubA,
        idempotencyKey: targetIdempA,
        seq: 2,
        complaintStatus: 'resolved',
      });
      const spoofResA = await handler(
        makePostReq(KEY_B_PRIMARY, [spoofBranchHeaderEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(spoofResA.status, 403);
      assert.equal((await spoofResA.json()).code, 'CROSS_BRANCH_ACCESS_REJECTED');

      // 6b. Branch B key with legitimate branch_id = BRANCH_B referencing Branch A's exact submission_id + idempotency_key
      const spoofCrossEvId = randomUUID();
      const spoofCrossEv = mapComplaintUpdated(MAPPER_CTX_B, {
        eventId: spoofCrossEvId,
        submissionId: targetSubA,
        idempotencyKey: targetIdempA,
        seq: 2,
        complaintStatus: 'resolved',
        resolutionNotes: 'Cross-branch attack attempt',
      });
      const spoofResB = await handler(
        makePostReq(KEY_B_PRIMARY, [spoofCrossEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(spoofResB.status, 422, 'Cross-branch submission reference must never succeed');
      const spoofBodyB = (await spoofResB.json()) as { success: boolean; code: string; accepted_count: number };
      assert.equal(spoofBodyB.success, false);
      assert.equal(spoofBodyB.code, 'FEEDBACK_SUBMISSION_NOT_FOUND');
      assert.equal(spoofBodyB.accepted_count, 0);
      assert.equal(countIngestedEvent(pg, spoofCrossEvId), 0);

      // 6c. Branch B key with legacy-style ONLY Branch A submission_id
      const spoofLegacyEv = mapComplaintUpdated(MAPPER_CTX_B, {
        submissionId: targetSubA,
        idempotencyKey: null,
        seq: 2,
        complaintStatus: 'resolved',
      });
      const spoofResC = await handler(
        makePostReq(KEY_B_PRIMARY, [spoofLegacyEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(spoofResC.status, 422);

      // Verify Branch A's record is 100% untouched!
      const rowA = getFeedbackBySubmission(pg, BRANCH_A, targetSubA)!;
      assert.equal(rowA.complaint_status, 'open');
      assert.equal(rowA.resolution_notes, null);
      assert.equal(rowA.aggregate_sequence, 1);
    });

    // -------------------------------------------------------------------------
    // TEST 7: Multiple submissions with distinct identities & canonical watermarks
    // -------------------------------------------------------------------------
    await runTest('7. Multiple submissions with distinct identities update independently and report canonical submission_id watermarks with branch isolation', async () => {
      const m1Sub = randomUUID();
      const m1Idemp = randomUUID();
      const m2Sub = randomUUID();
      const m2Idemp = randomUUID();
      const m3Sub = randomUUID();
      const m3Idemp = randomUUID();
      const bSub = randomUUID();
      const bIdemp = randomUUID();

      const resA = await handler(
        makePostReq(
          KEY_A_PRIMARY,
          [
            mapSubmissionCreated(MAPPER_CTX_A, { submissionId: m1Sub, idempotencyKey: m1Idemp, seq: 1, commentText: 'Complaint M1' }),
            mapSubmissionCreated(MAPPER_CTX_A, { submissionId: m2Sub, idempotencyKey: m2Idemp, seq: 1, commentText: 'Complaint M2' }),
            mapSubmissionCreated(MAPPER_CTX_A, { submissionId: m3Sub, idempotencyKey: m3Idemp, seq: 1, commentText: 'Complaint M3' }),
            mapComplaintUpdated(MAPPER_CTX_A, { submissionId: m1Sub, idempotencyKey: m1Idemp, seq: 2, complaintStatus: 'reviewed', resolutionNotes: 'M1 under review' }),
            mapComplaintUpdated(MAPPER_CTX_A, { submissionId: m2Sub, idempotencyKey: m2Idemp, seq: 2, complaintStatus: 'reviewed', resolutionNotes: 'M2 reviewed' }),
            mapComplaintUpdated(MAPPER_CTX_A, { submissionId: m2Sub, idempotencyKey: m2Idemp, seq: 3, complaintStatus: 'resolved', resolutionNotes: 'M2 resolved', resolvedAt: '2026-12-15T14:00:00.000Z' }),
          ],
          { 'x-sync-protocol-version': '2' },
        ),
      );
      assert.equal(resA.status, 200);
      assert.equal((await resA.json()).accepted_count, 6);

      // Branch B creates its own independent complaint
      const resB = await handler(
        makePostReq(
          KEY_B_PRIMARY,
          [
            mapSubmissionCreated(MAPPER_CTX_B, { submissionId: bSub, idempotencyKey: bIdemp, seq: 1, departmentId: DEPT_B, commentText: 'Branch B complaint' }),
            mapComplaintUpdated(MAPPER_CTX_B, { submissionId: bSub, idempotencyKey: bIdemp, seq: 2, complaintStatus: 'resolved', resolutionNotes: 'Branch B resolved' }),
          ],
          { 'x-sync-protocol-version': '2' },
        ),
      );
      assert.equal(resB.status, 200);

      // Verify each record reflects ONLY its own lifecycle
      const r1 = getFeedbackBySubmission(pg, BRANCH_A, m1Sub)!;
      const r2 = getFeedbackBySubmission(pg, BRANCH_A, m2Sub)!;
      const r3 = getFeedbackBySubmission(pg, BRANCH_A, m3Sub)!;
      const rB = getFeedbackBySubmission(pg, BRANCH_B, bSub)!;

      assert.equal(r1.complaint_status, 'reviewed');
      assert.equal(r1.resolution_notes, 'M1 under review');
      assert.equal(r1.aggregate_sequence, 2);

      assert.equal(r2.complaint_status, 'resolved');
      assert.equal(r2.resolution_notes, 'M2 resolved');
      assert.equal(r2.resolved_at, '2026-12-15T14:00:00.000Z');
      assert.equal(r2.aggregate_sequence, 3);

      assert.equal(r3.complaint_status, 'open');
      assert.equal(r3.resolution_notes, null);
      assert.equal(r3.aggregate_sequence, 1);

      assert.equal(rB.complaint_status, 'resolved');
      assert.equal(rB.resolution_notes, 'Branch B resolved');
      assert.equal(rB.aggregate_sequence, 2);

      // Verify watermarks use canonical submission_id (NOT duplicate idempotency_key entries!) and isolate branches
      const wmARes = await watermarksHandler(
        new Request('https://example.supabase.co/functions/v1/branch-sync-watermarks', {
          method: 'GET',
          headers: { 'x-branch-key': KEY_A_PRIMARY },
        }),
      );
      assert.equal(wmARes.status, 200);
      const wmA = (await wmARes.json()) as { watermarks: { feedback_complaints: Record<string, number> } };
      assert.equal(wmA.watermarks.feedback_complaints[m1Sub], 2);
      assert.equal(wmA.watermarks.feedback_complaints[m2Sub], 3);
      assert.equal(wmA.watermarks.feedback_complaints[m3Sub], 1);
      assert.equal(wmA.watermarks.feedback_complaints[m1Idemp], undefined, 'Watermark must key by canonical submission_id, not separate idempotency_key');
      assert.equal(wmA.watermarks.feedback_complaints[bSub], undefined, 'Branch B complaint must not leak to Branch A watermarks');
    });

    // -------------------------------------------------------------------------
    // TEST 8: Preservation of sanitized comments, answers & resolution info + RLS/ACL checks
    // -------------------------------------------------------------------------
    await runTest('8. Sanitized comments, answers, and resolution_notes are preserved & redacted across lifecycle; RLS and RPC ACLs remain intact', async () => {
      const piiSub = randomUUID();
      const piiIdemp = randomUUID();
      const createEvId = randomUUID();
      const resolveEvId = randomUUID();
      const resolvedAt = '2026-12-15T15:00:00.000Z';

      // Direct unredacted event bypassing Universal mapper to verify Portal Wave 2.1 + 2.3 defense-in-depth
      const rawCreateEv = {
        event_id: createEvId,
        branch_id: BRANCH_A,
        installation_id: INST_A_PRIMARY,
        aggregate_type: 'feedback_submission',
        aggregate_id: piiSub,
        aggregate_sequence: 1,
        event_type: 'feedback.submission_created',
        schema_version: '2.0.0',
        occurred_at: '2026-12-15T14:30:00.000Z',
        actor: { role: 'citizen_kiosk' },
        metadata: { timezone: 'Asia/Karachi' },
        payload: {
          submission_id: piiSub,
          idempotency_key: piiIdemp,
          questionnaire_id: QUESTIONNAIRE_A,
          department_id: DEPT_A,
          channel: 'dispenser',
          overall_score: 20,
          rating_equivalent: 1,
          is_complaint: true,
          complaint_reasons: ['staff_behavior'],
          complaint_status: 'open',
          answers: [
            {
              question_key: 'overall',
              question_type: 'rating',
              numeric_value: 1,
              normalized_score: 20,
              is_complaint_flag: true,
            },
            {
              question_key: 'remarks',
              question_type: 'free_text',
              text_value: 'Rude desk response; call 03009998888 or citizen@example.com CNIC 35202-7654321-9',
              is_complaint_flag: false,
            },
          ],
        },
      };

      const rawResolveEv = {
        event_id: resolveEvId,
        branch_id: BRANCH_A,
        installation_id: INST_A_PRIMARY,
        aggregate_type: 'feedback_submission',
        aggregate_id: piiSub,
        aggregate_sequence: 2,
        event_type: 'feedback.complaint_status_updated',
        schema_version: '1.0.0',
        occurred_at: resolvedAt,
        actor: { type: 'admin', username: 'branch_mgr' },
        metadata: { timezone: 'Asia/Karachi' },
        payload: {
          submission_id: piiSub,
          idempotency_key: piiIdemp,
          complaint_status: 'resolved',
          resolution_notes: 'Spoke with staff; remove 03214445555, mgr@clinic.org, Bearer secretToken987654321',
          resolved_at: resolvedAt,
        },
      };

      const res = await handler(
        makePostReq(KEY_A_PRIMARY, [rawCreateEv, rawResolveEv], { 'x-sync-protocol-version': '2' }),
      );
      assert.equal(res.status, 200);
      assert.equal((await res.json()).accepted_count, 2);

      const fb = getFeedbackBySubmission(pg, BRANCH_A, piiSub)!;
      assert.equal(fb.complaint_status, 'resolved');
      assert.equal(fb.resolved_at, resolvedAt);

      // Verify comments & answers preserved AND redacted
      assert.ok(fb.comments && fb.comments.includes('Rude desk response'));
      assert.ok(!fb.comments.includes('03009998888'));
      assert.ok(!fb.comments.includes('citizen@example.com'));
      assert.ok(!fb.comments.includes('35202-7654321-9'));

      assert.ok(Array.isArray(fb.answers) && fb.answers.length === 2);
      const ansText = String(fb.answers[1].text_value ?? '');
      assert.ok(ansText.includes('Rude desk response'));
      assert.ok(!ansText.includes('03009998888'));
      assert.ok(!ansText.includes('citizen@example.com'));
      assert.ok(!ansText.includes('35202-7654321-9'));

      // Verify resolution_notes preserved AND redacted in BOTH branch_feedback AND ingested_events
      assert.ok(fb.resolution_notes && fb.resolution_notes.includes('Spoke with staff'));
      assert.ok(!fb.resolution_notes.includes('03214445555'));
      assert.ok(!fb.resolution_notes.includes('mgr@clinic.org'));
      assert.ok(!fb.resolution_notes.includes('secretToken987654321'));

      const ingestedResolveNotes = pg.queryJson<{ notes: string }>(`
        select jsonb_build_object('notes', payload ->> 'resolution_notes')::text
        from public.ingested_events
        where event_id = '${resolveEvId}'::uuid;
      `);
      assert.equal(ingestedResolveNotes.notes, fb.resolution_notes, 'ingested_events and branch_feedback resolution_notes must match after redaction');

      // Verify FORCE RLS, unique index, single overload, and RPC ACLs remain intact
      const secCheck = pg.queryJson<{
        rls_enabled: boolean;
        rls_forced: boolean;
        has_unique_sub_idx: boolean;
        ingest_overloads: number;
        ingest_anon: boolean;
        ingest_auth: boolean;
        ingest_service: boolean;
        wm_anon: boolean;
        wm_auth: boolean;
        wm_service: boolean;
      }>(`
        select jsonb_build_object(
          'rls_enabled', (select relrowsecurity from pg_class where oid = 'public.branch_feedback'::regclass),
          'rls_forced', (select relforcerowsecurity from pg_class where oid = 'public.branch_feedback'::regclass),
          'has_unique_sub_idx', exists (
            select 1 from pg_indexes
            where schemaname = 'public' and tablename = 'branch_feedback'
              and indexname = 'uq_branch_feedback_branch_submission_id'
          ),
          'ingest_overloads', (
            select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'ingest_branch_event_batch'
          ),
          'ingest_anon', has_function_privilege('anon', 'public.ingest_branch_event_batch(uuid,jsonb,text,integer)', 'EXECUTE'),
          'ingest_auth', has_function_privilege('authenticated', 'public.ingest_branch_event_batch(uuid,jsonb,text,integer)', 'EXECUTE'),
          'ingest_service', has_function_privilege('service_role', 'public.ingest_branch_event_batch(uuid,jsonb,text,integer)', 'EXECUTE'),
          'wm_anon', has_function_privilege('anon', 'public.get_branch_sync_watermarks(uuid)', 'EXECUTE'),
          'wm_auth', has_function_privilege('authenticated', 'public.get_branch_sync_watermarks(uuid)', 'EXECUTE'),
          'wm_service', has_function_privilege('service_role', 'public.get_branch_sync_watermarks(uuid)', 'EXECUTE')
        )::text;
      `);

      assert.equal(secCheck.rls_enabled, true);
      assert.equal(secCheck.rls_forced, true);
      assert.equal(secCheck.has_unique_sub_idx, true);
      assert.equal(secCheck.ingest_overloads, 1);
      assert.equal(secCheck.ingest_anon, false);
      assert.equal(secCheck.ingest_auth, false);
      assert.equal(secCheck.ingest_service, true);
      assert.equal(secCheck.wm_anon, false);
      assert.equal(secCheck.wm_auth, false);
      assert.equal(secCheck.wm_service, true);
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
