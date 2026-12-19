/**
 * LOCAL-ONLY dashboard verification stack (no Docker, no hosted Supabase).
 *
 *   ┌────────────┐  supabase-js  ┌──────────────────────────────┐   psql    ┌──────────────────┐
 *   │ Vite (dev) │ ────────────▶ │ 127.0.0.1 shim (this script) │ ────────▶ │ ephemeral PG     │
 *   │ 127.0.0.1  │  REST/RPC/WS  │  /rest/v1  (RLS as JWT user) │           │ full migrations  │
 *   └────────────┘               │  /auth/v1  (local HS256 JWT) │           └──────────────────┘
 *                                │  /realtime (postgres_changes)│                    ▲
 *   ┌───────────────────────┐    │  /functions/v1/branch-sync-  │  service_role RPC  │
 *   │ Universal publisher   │──▶ │     ingest (real handler)    │ ───────────────────┘
 *   │ (real code, 5 s HB)   │    └──────────────────────────────┘
 *   └───────────────────────┘
 *
 * - Every database read runs as `authenticated` with the signed-in user's JWT
 *   claims, so production RLS / SECURITY DEFINER tenant checks apply unchanged.
 * - Realtime only signals "table changed" (no row data); the dashboard
 *   re-fetches through RLS, exactly as with hosted Supabase Realtime.
 * - Test-only credentials below are valid solely against this local shim.
 *
 * Usage:  node --experimental-strip-types scripts/dev/local-dashboard-stack.ts
 * Control (local only):
 *   POST /__control/heartbeat/<LHR|KHI>/start|stop   start/stop the Universal publisher
 *   POST /__control/live-ticket/<LHR|KHI>             issue + complete a ticket "now"
 *   GET  /__control/state                             branch/heartbeat/summary snapshot
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { join, resolve } from 'node:path';
import {
  EphemeralLocalPostgres,
  REPO_ROOT,
  asAnon,
  asAuthenticated,
  bootstrapSupabaseShims,
  replayMigrationChain,
  sha256Hex,
  sqlLiteral,
} from '../lib/localSupabase.ts';
import { makeLocalIngestDbClient, serviceRoleRpc } from '../lib/localIngestGateway.ts';
import { createBranchSyncIngestHandler } from '../../supabase/functions/branch-sync-ingest/handler.ts';
import { createAdminManageUserHandler, type AdminUserBackend } from '../../supabase/functions/admin-manage-user/handler.ts';
import { installDenoGlobals, loadDenoFunction } from './denoFunctionLoader.ts';

// ---------------------------------------------------------------------------
// Local test fixtures (valid only against this shim)
// ---------------------------------------------------------------------------
export const SHIM_PORT = Number(process.env.LOCAL_SHIM_PORT ?? 54399);
export const VITE_PORT = Number(process.env.LOCAL_VITE_PORT ?? 5199);
const JWT_SECRET = 'local-dashboard-shim-test-secret-not-for-production';
const LOCAL_ANON_KEY = 'local-dashboard-shim-anon-key';
const LOCAL_SERVICE_KEY = 'local-dashboard-shim-service-role-key';
export const PUBLIC_PORT = Number(process.env.LOCAL_PUBLIC_PORT ?? 5174);
const PUBLIC_FUNCTIONS = ['public-queue-track', 'public-feedback-config', 'public-feedback-submit'] as const;

export const TEST_USERS = {
  admin: {
    id: 'aaaaaaaa-0000-4000-8000-00000000a001',
    email: 'local-admin@qms.test',
    password: 'LocalDashboard#2026',
  },
  karachiViewer: {
    id: 'aaaaaaaa-0000-4000-8000-00000000a002',
    email: 'karachi-viewer@qms.test',
    password: 'LocalDashboard#2026',
  },
} as const;

const BRANCHES = {
  LHR: {
    id: 'bbbbbbbb-0000-4000-8000-00000000b001',
    code: 'LHR_MAIN',
    name: 'Lahore Main',
    inst: 'cccccccc-0000-4000-8000-00000000c001',
    key: `inst_live_${'lhr0'.repeat(12)}`,
    depts: [
      { id: 'dddddddd-0000-4000-8000-00000000d001', name: 'Attestation', code: 'ATT', prefix: 'A' },
      { id: 'dddddddd-0000-4000-8000-00000000d002', name: 'Passport', code: 'PSP', prefix: 'P' },
    ],
  },
  KHI: {
    id: 'bbbbbbbb-0000-4000-8000-00000000b002',
    code: 'KHI_CLIFTON',
    name: 'Karachi Clifton',
    inst: 'cccccccc-0000-4000-8000-00000000c002',
    key: `inst_live_${'khi0'.repeat(12)}`,
    depts: [
      { id: 'dddddddd-0000-4000-8000-00000000d003', name: 'Attestation', code: 'ATT', prefix: 'K' },
    ],
  },
} as const;
type BranchKey = keyof typeof BRANCHES;

const UNIVERSAL_ROOT = resolve(REPO_ROOT, '..', 'HITZQMS_Universal Version');

// ---------------------------------------------------------------------------
// Date helpers (Asia/Karachi, UTC+5 with no DST)
// ---------------------------------------------------------------------------
function karachiDate(offsetDays = 0): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
}
function pkt(date: string, time: string): string {
  return new Date(`${date}T${time}+05:00`).toISOString();
}
/** A Karachi time today that is not in the future (keeps "today" data realistic). */
function pktTodayClamped(time: string, minutesAgoFallback: number): string {
  const iso = pkt(karachiDate(0), time);
  return new Date(iso) <= new Date() ? iso : new Date(Date.now() - minutesAgoFallback * 60_000).toISOString();
}

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------
const ticketSeq = new Map<string, number>();
let ticketNo = 100;
function ticketEvents(
  branch: BranchKey,
  deptIndex: number,
  lifecycle: Array<[string, string, Record<string, unknown>?]>,
) {
  const b = BRANCHES[branch];
  const dept = b.depts[deptIndex];
  const ticketId = randomUUID();
  const number = `${dept.prefix}${++ticketNo}`;
  const issuedAt = lifecycle[0][1];
  const fields: Record<string, unknown> = { issued_at: issuedAt };
  return lifecycle.map(([eventType, at, extra]) => {
    const seq = (ticketSeq.get(ticketId) ?? 0) + 1;
    ticketSeq.set(ticketId, seq);
    if (eventType === 'ticket.called') { fields.called_at ??= at; fields.call_count = 1; }
    if (eventType === 'ticket.serving') { fields.served_at = at; fields.called_at ??= at; }
    if (eventType === 'ticket.completed') { fields.completed_at = at; fields.called_at ??= at; }
    return {
      event_id: randomUUID(),
      branch_id: b.id,
      installation_id: b.inst,
      aggregate_type: 'ticket',
      aggregate_id: ticketId,
      aggregate_sequence: seq,
      event_type: eventType,
      schema_version: '1.0.0',
      occurred_at: at,
      actor: { type: 'user', username: 'local_operator' },
      metadata: { timezone: 'Asia/Karachi' },
      payload: {
        ticket_id: ticketId,
        ticket_number: number,
        department_id: dept.id,
        department_name: dept.name,
        ...fields,
        ...(extra ?? {}),
      },
    };
  });
}

function counterEvent(branch: BranchKey, counterId: string, n: number, status: string, deptIndex: number, at: string) {
  const b = BRANCHES[branch];
  const seq = (ticketSeq.get(counterId) ?? 0) + 1;
  ticketSeq.set(counterId, seq);
  return {
    event_id: randomUUID(),
    branch_id: b.id,
    installation_id: b.inst,
    aggregate_type: 'counter',
    aggregate_id: counterId,
    aggregate_sequence: seq,
    event_type: 'counter.status_changed',
    schema_version: '1.0.0',
    occurred_at: at,
    actor: { type: 'user', username: 'local_operator' },
    metadata: { timezone: 'Asia/Karachi' },
    payload: {
      counter_id: counterId,
      counter_number: n,
      counter_name: `Counter ${n}`,
      department_id: b.depts[deptIndex].id,
      operator_username: `op_${branch.toLowerCase()}_${n}`,
      status,
    },
  };
}

function ingest(pg: EphemeralLocalPostgres, branch: BranchKey, events: unknown[]) {
  const res = serviceRoleRpc(
    pg,
    `public.ingest_branch_event_batch(${sqlLiteral(BRANCHES[branch].inst)}::uuid, ${sqlLiteral(JSON.stringify(events))}::jsonb, '127.0.0.1', 2)`,
  );
  if (res.error) console.warn(`  ! ingest ${branch}: ${res.error.message}`);
  return res;
}

// ---------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------
// Local-only sample citizen feedback (public portal + kiosk) across the last two weeks.
function seedFeedback(pg: EphemeralLocalPostgres) {
  type Row = [BranchKey, number, number, string[], string | null, string, boolean?];
  // [branch, days ago, rating, topics, comment, channel, complaint]
  const rows: Row[] = [
    ['LHR', 0, 5, ['staff_behavior'], 'Counter staff were polite and explained the attestation steps clearly.', 'public_web'],
    ['LHR', 0, 4, ['service_quality'], 'Quick service, only a short wait.', 'public_web'],
    ['LHR', 1, 2, ['waiting_time'], 'Waited almost an hour; only one counter was open in the morning.', 'public_web'],
    ['LHR', 1, 5, ['overall_experience'], null, 'dispenser_kiosk'],
    ['LHR', 2, 4, ['facilities'], 'Waiting hall was clean but needs more seats.', 'public_web'],
    ['LHR', 3, 5, ['service_quality', 'staff_behavior'], 'Very helpful officer at counter 2. Thank you.', 'public_web'],
    ['LHR', 4, 1, ['waiting_time', 'staff_behavior'], 'Token number was skipped and nobody guided me. Very disappointing.', 'public_web', true],
    ['LHR', 5, 4, ['overall_experience'], null, 'dispenser_kiosk'],
    ['LHR', 6, 3, ['waiting_time'], 'Average experience, the queue display was not updating.', 'public_web'],
    ['LHR', 8, 5, ['overall_experience'], 'Smooth process from token to collection.', 'public_web'],
    ['LHR', 10, 4, ['service_quality'], null, 'public_web'],
    ['LHR', 12, 2, ['facilities'], 'No drinking water available in the waiting area.', 'public_web'],
    ['KHI', 0, 2, ['waiting_time'], 'Long wait before my number was called.', 'public_web'],
    ['KHI', 1, 1, ['staff_behavior'], 'Rude response when I asked about missing documents.', 'public_web', true],
    ['KHI', 2, 3, ['service_quality'], 'Different counters told me different requirements.', 'public_web'],
    ['KHI', 3, 4, ['overall_experience'], null, 'dispenser_kiosk'],
    ['KHI', 5, 2, ['waiting_time', 'facilities'], 'Hall was very hot and the wait was long.', 'public_web'],
    ['KHI', 7, 5, ['staff_behavior'], 'Officer was very cooperative.', 'public_web'],
    ['KHI', 9, 3, ['waiting_time'], null, 'public_web'],
  ];
  const values = rows.map(([b, ago, rating, topics, comment, channel, complaint], i) => {
    const branch = BRANCHES[b];
    const dept = branch.depts[i % branch.depts.length];
    const at = ago === 0 ? pktTodayClamped(`${String(9 + (i % 4)).padStart(2, '0')}:15:00`, 30 + i) : pkt(karachiDate(-ago), `${String(9 + (i % 6)).padStart(2, '0')}:${String((i * 7) % 60).padStart(2, '0')}:00`);
    return { at, sql: `('${branch.id}', '${dept.id}', '${dept.prefix}-${100 + i}', ${rating}, ARRAY[${topics.map((t) => sqlLiteral(t)).join(',')}]::text[],
      ${comment ? sqlLiteral(comment) : 'null'}, '${channel}', '${randomUUID()}', '${at}', ${complaint ? 'true' : 'false'}, 'en')` };
  })
    // Cloud feedback timestamps are kept increasing per branch, so insert oldest first.
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((v) => v.sql);
  pg.execSql(`insert into public.branch_feedback
    (branch_id, department_id, ticket_number_snapshot, rating, categories, comments, channel, idempotency_key, submitted_at, is_complaint, language)
    values ${values.join(',\n')};`);
}

function seed(pg: EphemeralLocalPostgres) {
  const u = TEST_USERS;
  const rows = Object.values(BRANCHES);
  pg.execSql(`
    insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
      ('${u.admin.id}', '${u.admin.email}', now(), '{"display_name":"Local Admin"}'::jsonb),
      ('${u.karachiViewer.id}', '${u.karachiViewer.email}', now(), '{"display_name":"Karachi Viewer"}'::jsonb)
    on conflict (id) do nothing;
    insert into public.global_user_roles (user_id, role) values ('${u.admin.id}', 'super_admin') on conflict do nothing;
    insert into public.branches (id, code, name, status, timezone) values
      ${rows.map((b) => `('${b.id}', '${b.code}', '${b.name}', 'active', 'Asia/Karachi')`).join(',\n      ')};
    insert into public.branch_memberships (user_id, branch_id, role, is_active)
      values ('${u.karachiViewer.id}', '${BRANCHES.KHI.id}', 'branch_operator', true) on conflict do nothing;
    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash, sync_protocol_version
    ) values
      ${rows.map((b) => `('${b.inst}', '${b.id}', '${b.code.toLowerCase()}-srv', '${b.name} Server', 'active', '${b.key.slice(0, 16)}', '${sha256Hex(b.key)}', 2)`).join(',\n      ')};
    insert into public.branch_departments (branch_id, department_id, name, code, prefix, active) values
      ${rows.flatMap((b) => b.depts.map((d) => `('${b.id}', '${d.id}', '${d.name}', '${d.code}', '${d.prefix}', true)`)).join(',\n      ')};
  `);

  const today = karachiDate(0);
  seedFeedback(pg);
  const y1 = karachiDate(-1);
  const d2 = karachiDate(-2);
  const d3 = karachiDate(-3);

  // --- Day -3 (LHR): one served same day; one skipped on d-3 and completed on d-2 (cross-date).
  ingest(pg, 'LHR', [
    ...ticketEvents('LHR', 0, [['ticket.created', pkt(d3, '09:10:00')], ['ticket.called', pkt(d3, '09:20:00')], ['ticket.completed', pkt(d3, '09:32:00')]]),
  ]);
  const crossDate = ticketEvents('LHR', 1, [
    ['ticket.created', pkt(d3, '16:40:00')],
    ['ticket.skipped', pkt(d3, '16:55:00')],
    ['ticket.called', pkt(d2, '09:05:00')],
    ['ticket.completed', pkt(d2, '09:15:00')],
  ]);
  // Delivered in two syncs (as after an overnight outage): day -3 first, then day -2.
  ingest(pg, 'LHR', crossDate.slice(0, 2));
  ingest(pg, 'LHR', crossDate.slice(2));

  // --- Yesterday
  for (let i = 0; i < 4; i++) {
    const h = 10 + i;
    ingest(pg, 'LHR', ticketEvents('LHR', i % 2, [
      ['ticket.created', pkt(y1, `${h}:00:00`)], ['ticket.called', pkt(y1, `${h}:0${4 + i}:00`)], ['ticket.completed', pkt(y1, `${h}:1${i}:00`)],
    ]));
  }
  ingest(pg, 'KHI', ticketEvents('KHI', 0, [['ticket.created', pkt(y1, '11:00:00')], ['ticket.called', pkt(y1, '11:06:00')], ['ticket.completed', pkt(y1, '11:15:00')]]));
  ingest(pg, 'KHI', ticketEvents('KHI', 0, [['ticket.created', pkt(y1, '12:00:00')], ['ticket.called', pkt(y1, '12:10:00')], ['ticket.completed', pkt(y1, '12:20:00')]]));
  ingest(pg, 'KHI', ticketEvents('KHI', 0, [['ticket.created', pkt(y1, '13:00:00')], ['ticket.skipped', pkt(y1, '13:30:00')]]));

  // --- Today (clamped to "not in the future")
  const t = (hhmm: string, fallbackMin: number) => pktTodayClamped(`${hhmm}:00`, fallbackMin);
  ingest(pg, 'LHR', ticketEvents('LHR', 0, [['ticket.created', t('00:05', 50)], ['ticket.called', t('00:10', 45)], ['ticket.completed', t('00:18', 40)]]));
  ingest(pg, 'LHR', ticketEvents('LHR', 1, [['ticket.created', t('00:06', 49)], ['ticket.called', t('00:15', 42)], ['ticket.completed', t('00:25', 36)]]));
  ingest(pg, 'LHR', ticketEvents('LHR', 0, [['ticket.created', t('00:07', 48)], ['ticket.called', t('00:20', 35)], ['ticket.completed', t('00:28', 30)]]));
  ingest(pg, 'LHR', ticketEvents('LHR', 1, [['ticket.created', t('00:08', 47)], ['ticket.skipped', t('00:30', 28)]]));
  ingest(pg, 'LHR', ticketEvents('LHR', 0, [['ticket.created', t('00:09', 46)], ['ticket.called', t('00:31', 10)]]));
  ingest(pg, 'LHR', ticketEvents('LHR', 1, [['ticket.created', t('00:10', 5)]]));
  ingest(pg, 'KHI', ticketEvents('KHI', 0, [['ticket.created', t('00:05', 40)], ['ticket.called', t('00:12', 33)], ['ticket.completed', t('00:20', 25)]]));
  ingest(pg, 'KHI', ticketEvents('KHI', 0, [['ticket.created', t('00:06', 20)]]));

  // Counters
  const now = new Date().toISOString();
  ingest(pg, 'LHR', [
    counterEvent('LHR', 'eeeeeeee-0000-4000-8000-00000000e001', 1, 'serving', 0, now),
    counterEvent('LHR', 'eeeeeeee-0000-4000-8000-00000000e002', 2, 'idle', 1, now),
  ]);
  ingest(pg, 'KHI', [counterEvent('KHI', 'eeeeeeee-0000-4000-8000-00000000e003', 1, 'serving', 0, now)]);
}

function stateSnapshot(pg: EphemeralLocalPostgres) {
  return pg.queryJson<unknown>(`
    select jsonb_build_object(
      'server_time', now(),
      'karachi_today', (now() at time zone 'Asia/Karachi')::date,
      'branches', (select jsonb_agg(jsonb_build_object(
          'code', b.code,
          'last_heartbeat_at', bi.last_heartbeat_at,
          'heartbeat_age_s', round(extract(epoch from now() - bi.last_heartbeat_at)::numeric, 1),
          'summaries', (select jsonb_object_agg(s.summary_date, jsonb_build_object(
              'issued', s.total_tickets_issued, 'called', s.total_tickets_called,
              'completed', s.total_tickets_completed, 'skipped', s.total_tickets_skipped,
              'avg_wait', s.avg_wait_duration_seconds) order by s.summary_date)
            from public.branch_daily_summaries s where s.branch_id = b.id)
        ) order by b.code)
        from public.branches b join public.branch_installations bi on bi.branch_id = b.id)
    )::text;
  `);
}

// ---------------------------------------------------------------------------
// Minimal HS256 JWT (local secret)
// ---------------------------------------------------------------------------
const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');
function signJwt(claims: Record<string, unknown>): string {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
function verifyJwt(token: string): Record<string, unknown> | null {
  const [head, body, sig] = token.split('.');
  if (!head || !body || !sig) return null;
  const expected = createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
  if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null;
  return claims;
}

// Accounts known to the local Auth shim: the seeded fixtures plus any created from the portal.
interface TestUser { id: string; email: string; password: string; meta: Record<string, unknown> }
const authUsers = new Map<string, TestUser>(
  Object.values(TEST_USERS).map((u) => [u.id, { id: u.id, email: u.email, password: u.password, meta: {} }]),
);
const findAuthUserByEmail = (email: string) => [...authUsers.values()].find((u) => u.email === email.toLowerCase());
const refreshTokens = new Map<string, string>();
function userObject(u: TestUser) {
  return {
    id: u.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: u.email,
    email_confirmed_at: new Date().toISOString(),
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: u.meta,
    factors: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: new Date().toISOString(),
  };
}
function issueSession(u: TestUser) {
  const iat = Math.floor(Date.now() / 1000);
  const refresh = randomUUID();
  refreshTokens.set(refresh, u.id);
  return {
    access_token: signJwt({
      sub: u.id, role: 'authenticated', aud: 'authenticated', email: u.email,
      aal: 'aal2', amr: [{ method: 'password', timestamp: iat }],
      session_id: randomUUID(), iat, exp: iat + 3600, iss: `http://127.0.0.1:${SHIM_PORT}/auth/v1`,
    }),
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: iat + 3600,
    refresh_token: refresh,
    user: userObject(u),
  };
}

// Postgres-backed stand-in for the Supabase admin client used by admin-manage-user.
function localAdminUserBackend(pg: EphemeralLocalPostgres): AdminUserBackend {
  const q = <T>(sql: string) => pg.queryJson<T>(sql);
  const yes = (cond: string) => q<{ v: boolean }>(`select jsonb_build_object('v', ${cond})::text;`).v;
  const exec = (sql: string) => pg.tryExec(sql);
  return {
    async getCallerId(authorization) {
      const claims = verifyJwt(authorization.replace(/^Bearer\s+/i, ''));
      return typeof claims?.sub === 'string' ? claims.sub : null;
    },
    async isActiveSuperAdmin(userId) {
      return yes(`exists(select 1 from public.profiles p join public.global_user_roles g on g.user_id = p.id
        where p.id = ${sqlLiteral(userId)}::uuid and p.is_active and g.role = 'super_admin')`);
    },
    async isActiveBranch(branchId) {
      return yes(`exists(select 1 from public.branches where id = ${sqlLiteral(branchId)}::uuid and status = 'active')`);
    },
    async findUser(userId) {
      return q<{ id: string; display_name: string } | null>(`select coalesce((select jsonb_build_object('id', id, 'display_name', display_name)
        from public.profiles where id = ${sqlLiteral(userId)}::uuid), 'null'::jsonb)::text;`);
    },
    async createUser({ email, password, displayName, mustChangePassword }) {
      if (findAuthUserByEmail(email)) return { error: 'An account with this email already exists.' };
      const id = randomUUID();
      const meta = { display_name: displayName, must_change_password: mustChangePassword };
      const error = exec(`insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data)
        values (${sqlLiteral(id)}::uuid, ${sqlLiteral(email)}, now(), ${sqlLiteral(JSON.stringify(meta))}::jsonb);`);
      if (error) return { error: 'The account could not be created.' };
      authUsers.set(id, { id, email, password, meta });
      return { id };
    },
    async setPassword(userId, password, mustChangePassword) {
      const user = authUsers.get(userId);
      if (!user) return 'unknown user';
      user.password = password;
      user.meta = { ...user.meta, must_change_password: mustChangePassword };
      return null;
    },
    async deleteUser(userId) {
      const error = exec(`delete from auth.users where id = ${sqlLiteral(userId)}::uuid;`);
      if (!error) authUsers.delete(userId);
      return error;
    },
    async grantAccess(userId, access, grantedBy) {
      return access.kind === 'global'
        ? exec(`insert into public.global_user_roles (user_id, role, granted_by)
            values (${sqlLiteral(userId)}::uuid, ${sqlLiteral(access.role)}, ${sqlLiteral(grantedBy)}::uuid);`)
        : exec(`insert into public.branch_memberships (user_id, branch_id, role, granted_by, is_active)
            values (${sqlLiteral(userId)}::uuid, ${sqlLiteral(access.branchId)}::uuid, ${sqlLiteral(access.role)}, ${sqlLiteral(grantedBy)}::uuid, true);`);
    },
    async audit(entry) {
      return exec(`insert into public.audit_logs (branch_id, actor_user_id, actor_type, action, resource_type, resource_id, outcome, metadata)
        values (${entry.branch_id ? `${sqlLiteral(entry.branch_id)}::uuid` : 'null'}, ${sqlLiteral(entry.actor_user_id)}::uuid, 'user',
          ${sqlLiteral(entry.action)}, 'user', ${sqlLiteral(entry.resource_id)}, ${sqlLiteral(entry.outcome)}, ${sqlLiteral(JSON.stringify(entry.metadata))}::jsonb);`);
    },
  };
}

// ---------------------------------------------------------------------------
// PostgREST subset (RLS-enforced)
// ---------------------------------------------------------------------------
const IDENT = /^[a-z_][a-z0-9_]*$/;
const procCache = new Map<string, { retset: boolean; void: boolean } | null>();

function runAs(pg: EphemeralLocalPostgres, claims: Record<string, unknown> | null, sql: string, commit = false) {
  const scoped = claims?.sub
    ? asAuthenticated(String(claims.sub), sql, { aal: String(claims.aal ?? 'aal1'), iss: String(claims.iss ?? '') || undefined })
    : asAnon(sql);
  const wrapped = commit ? scoped.replace(/rollback;\s*$/, 'commit;') : scoped;
  return pg.queryJsonWithPgError<unknown>(wrapped);
}

const arrayParamCache = new Map<string, Set<string>>();
function arrayParams(pg: EphemeralLocalPostgres, fn: string): Set<string> {
  if (!arrayParamCache.has(fn)) {
    const names = pg.queryJson<string[]>(`
      select coalesce(jsonb_agg(a.name), '[]'::jsonb)::text
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
        unnest(p.proargnames, p.proargtypes::oid[]) as a(name, typ)
      where n.nspname = 'public' and p.proname = ${sqlLiteral(fn)} and a.typ = 'text[]'::regtype;`);
    arrayParamCache.set(fn, new Set(names ?? []));
  }
  return arrayParamCache.get(fn)!;
}

function rpcSql(pg: EphemeralLocalPostgres, fn: string, args: Record<string, unknown>): string {
  if (!IDENT.test(fn)) throw Object.assign(new Error('invalid function'), { status: 404 });
  if (!procCache.has(fn)) {
    procCache.set(fn, pg.queryJson<{ retset: boolean; void: boolean } | null>(`
      select coalesce((select jsonb_build_object('retset', p.proretset, 'void', p.prorettype = 'void'::regtype)
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = ${sqlLiteral(fn)} limit 1), 'null'::jsonb)::text;`));
  }
  const meta = procCache.get(fn);
  if (!meta) throw Object.assign(new Error(`Could not find the function public.${fn}`), { status: 404, code: 'PGRST202' });
  const argList = Object.entries(args).map(([k, v]) => {
    if (!IDENT.test(k)) throw Object.assign(new Error('invalid arg'), { status: 400 });
    if (v === null || v === undefined) return `${k} => NULL`;
    // PostgREST passes a JSON list of plain values to a text[] parameter as a Postgres array.
    if (Array.isArray(v) && v.every((x) => typeof x === 'string') && arrayParams(pg, fn).has(k)) {
      return `${k} => ARRAY[${v.map((x) => sqlLiteral(x)).join(',')}]::text[]`;
    }
    if (typeof v === 'object') return `${k} => ${sqlLiteral(JSON.stringify(v))}`;
    return `${k} => ${sqlLiteral(String(v))}`;
  }).join(', ');
  const call = `public.${fn}(${argList})`;
  if (meta.void) return `select ${call}; select 'null';`;
  if (meta.retset) return `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text from ${call} t;`;
  return `select coalesce(to_jsonb(${call}), 'null'::jsonb)::text;`;
}

function tableSql(table: string, params: URLSearchParams): string {
  if (!IDENT.test(table)) throw Object.assign(new Error('invalid table'), { status: 404 });
  const select = (params.get('select') ?? '*').split(',').map((c) => c.trim()).filter(Boolean);
  for (const c of select) if (c !== '*' && !IDENT.test(c)) throw Object.assign(new Error(`unsupported select ${c}`), { status: 400 });
  const where: string[] = [];
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
    if (!IDENT.test(key)) throw Object.assign(new Error(`invalid filter ${key}`), { status: 400 });
    const dot = raw.indexOf('.');
    const op = raw.slice(0, dot);
    const val = raw.slice(dot + 1);
    const ops: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like', ilike: 'ilike' };
    if (ops[op]) where.push(`${key} ${ops[op]} ${sqlLiteral(val)}`);
    else if (op === 'is') where.push(`${key} is ${val === 'null' ? 'null' : val === 'true' ? 'true' : 'false'}`);
    else if (op === 'in') {
      const items = val.replace(/^\(|\)$/g, '').split(',').map((s) => sqlLiteral(s.replace(/^"|"$/g, '')));
      where.push(`${key} in (${items.join(', ') || 'null'})`);
    } else throw Object.assign(new Error(`unsupported operator ${op}`), { status: 400 });
  }
  const order = (params.get('order') ?? '').split(',').filter(Boolean).map((o) => {
    const [col, dir, nulls] = o.split('.');
    if (!IDENT.test(col)) throw Object.assign(new Error('invalid order'), { status: 400 });
    return `${col} ${dir === 'desc' ? 'desc' : 'asc'}${nulls === 'nullsfirst' ? ' nulls first' : nulls === 'nullslast' ? ' nulls last' : ''}`;
  });
  const limit = params.get('limit') ? ` limit ${Number(params.get('limit')) | 0}` : '';
  const offset = params.get('offset') ? ` offset ${Number(params.get('offset')) | 0}` : '';
  return `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text from (
    select ${select.join(', ')} from public.${table}
    ${where.length ? `where ${where.join(' and ')}` : ''}
    ${order.length ? `order by ${order.join(', ')}` : ''}${limit}${offset}
  ) t;`;
}

function pgErrorStatus(code?: string): number {
  if (code === '42501' || code === '28000') return 403;
  if (code === 'PGRST202' || code === '42883') return 404;
  return 400;
}

// ---------------------------------------------------------------------------
// Minimal WebSocket + Phoenix (vsn 2.0.0) realtime: postgres_changes signals
// ---------------------------------------------------------------------------
interface WsClient { socket: Duplex; topics: Map<string, { joinRef: string; bindings: Array<{ id: number; table: string | null }> }> }
const wsClients = new Set<WsClient>();
let bindingId = 1;

function wsSend(socket: Duplex, text: string) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  const header = len < 126 ? Buffer.from([0x81, len])
    : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
  if (!socket.destroyed) socket.write(Buffer.concat([header, payload]));
}

function handleWsMessage(client: WsClient, text: string) {
  let msg: [string | null, string | null, string, string, Record<string, unknown>];
  try { msg = JSON.parse(text); } catch { return; }
  const [joinRef, ref, topic, event, payload] = msg;
  const reply = (response: Record<string, unknown>) =>
    wsSend(client.socket, JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response }]));
  if (topic === 'phoenix' && event === 'heartbeat') return reply({});
  if (event === 'phx_join') {
    const cfg = (payload?.config ?? {}) as { postgres_changes?: Array<{ event: string; schema: string; table?: string; filter?: string }> };
    const bindings = (cfg.postgres_changes ?? []).map((pc) => ({ ...pc, id: bindingId++ }));
    client.topics.set(topic, { joinRef: String(joinRef), bindings: bindings.map((b) => ({ id: b.id, table: b.table ?? null })) });
    reply({ postgres_changes: bindings });
    setTimeout(() => wsSend(client.socket, JSON.stringify([joinRef, null, topic, 'system', { status: 'ok', message: 'Subscribed to PostgreSQL', extension: 'postgres_changes', channel: topic.replace(/^realtime:/, '') }])), 50);
    return;
  }
  if (event === 'phx_leave') { client.topics.delete(topic); return reply({}); }
  return reply({});
}

function attachWebSocket(req: http.IncomingMessage, socket: Duplex) {
  const key = req.headers['sec-websocket-key'];
  if (!key || !req.url?.startsWith('/realtime/v1/websocket')) { socket.destroy(); return; }
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
  const client: WsClient = { socket, topics: new Map() };
  wsClients.add(client);
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const maskOff = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      const data = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < data.length; i++) data[i] ^= buf[maskOff + (i % 4)];
      buf = buf.subarray(off + len);
      if (opcode === 0x8) { socket.end(Buffer.from([0x88, 0])); wsClients.delete(client); return; }
      if (opcode === 0x9) { socket.write(Buffer.concat([Buffer.from([0x8a, data.length]), data])); continue; }
      if (opcode === 0x1) handleWsMessage(client, data.toString('utf8'));
    }
  });
  const drop = () => wsClients.delete(client);
  socket.on('close', drop);
  socket.on('error', drop);
}

function broadcastChange(table: string) {
  const commit = new Date().toISOString();
  for (const client of wsClients) {
    for (const [topic, t] of client.topics) {
      const ids = t.bindings.filter((b) => b.table === null || b.table === table).map((b) => b.id);
      if (!ids.length) continue;
      wsSend(client.socket, JSON.stringify([t.joinRef, null, topic, 'postgres_changes', {
        ids,
        data: { schema: 'public', table, commit_timestamp: commit, type: 'UPDATE', record: {}, old_record: {}, columns: [], errors: null },
      }]));
    }
  }
}

const WATCHED = ['branch_current_tickets', 'branch_current_counters', 'branch_daily_summaries', 'branch_installation_telemetry'];
function startChangeWatcher(pg: EphemeralLocalPostgres) {
  const last = new Map<string, string>();
  const sql = `select jsonb_build_object(${WATCHED.map((t) =>
    `'${t}', (select coalesce(max(xmin::text::bigint), 0)::text || ':' || count(*) from public.${t})`).join(', ')})::text;`;
  return setInterval(() => {
    let fp: Record<string, string>;
    try { fp = pg.queryJson<Record<string, string>>(sql); } catch { return; }
    for (const t of WATCHED) {
      if (last.has(t) && last.get(t) !== fp[t]) broadcastChange(t);
      last.set(t, fp[t]);
    }
  }, 1000);
}

// ---------------------------------------------------------------------------
// Universal publisher child (real HITZQMS Universal code, 5 s heartbeat)
// ---------------------------------------------------------------------------
const UNIVERSAL_CHILD = String.raw`
'use strict';
const vault = require(process.env.E2E_VAULT);
const { HeadOfficeSyncPublisher } = require(process.env.E2E_PUBLISHER);
vault.getCredentials = () => ({
  endpoint: process.env.E2E_ENDPOINT, apiKey: process.env.E2E_API_KEY,
  installationId: process.env.E2E_INST, branchId: process.env.E2E_BRANCH,
});
vault.hasCredentials = () => true;
const pub = new HeadOfficeSyncPublisher();
pub.isConfigured = () => true;
pub._getWatermarkReconciliationState = async () => ({ schemaState: 'post_055', reconciled: true });
pub.syncOnce = async () => ({ status: 'up_to_date', delivered: 0 });
pub._scheduleNextSync = () => { pub._syncTimer = pub._syncTimer || setTimeout(() => {}, 1 << 30); };
pub._clearSyncTimer = () => { if (pub._syncTimer) clearTimeout(pub._syncTimer); pub._syncTimer = null; };
pub.reconcileHistoricalDepartments = async () => ({ requeued: 0, enqueued: 0 });
const orig = pub.checkConnectivity.bind(pub);
pub.checkConnectivity = async () => {
  const t = Date.now(); const ok = await orig();
  console.log('[universal ' + process.env.E2E_CODE + '] heartbeat ok=' + ok + ' ' + (Date.now() - t) + 'ms');
  return ok;
};
pub.start(5000);
process.on('SIGTERM', () => { pub.stop(); process.exit(0); });
`;

const children = new Map<BranchKey, ChildProcess>();
function startUniversal(branch: BranchKey) {
  if (children.has(branch)) return false;
  const b = BRANCHES[branch];
  const child = spawn(process.execPath, ['-e', UNIVERSAL_CHILD], {
    cwd: join(UNIVERSAL_ROOT, 'backend'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      QMS_ALLOW_HTTP_HEAD_OFFICE: '1',
      E2E_PUBLISHER: join(UNIVERSAL_ROOT, 'backend', 'services', 'headOfficeSyncPublisher.js'),
      E2E_VAULT: join(UNIVERSAL_ROOT, 'backend', 'services', 'branchVault.js'),
      E2E_ENDPOINT: `http://127.0.0.1:${SHIM_PORT}/functions/v1/branch-sync-ingest`,
      E2E_API_KEY: b.key,
      E2E_INST: b.inst,
      E2E_BRANCH: b.id,
      E2E_CODE: branch,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => process.stdout.write(String(d).split('\n').filter((l) => l.includes('[universal')).map((l) => `${l}\n`).join('')));
  child.on('exit', () => children.delete(branch));
  children.set(branch, child);
  return true;
}
function stopUniversal(branch: BranchKey) {
  const c = children.get(branch);
  if (!c) return false;
  c.kill();
  children.delete(branch);
  return true;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
async function main() {
  console.log('[local-stack] starting ephemeral PostgreSQL + full migration chain…');
  const pg = await EphemeralLocalPostgres.create('qms-local-dashboard-');
  pg.start();
  bootstrapSupabaseShims(pg);
  replayMigrationChain(pg);
  seed(pg);
  console.log('[local-stack] seeded:', JSON.stringify(stateSnapshot(pg)));

  const ingestHandler = createBranchSyncIngestHandler({
    createDbClient: () => makeLocalIngestDbClient(pg),
    logger: { error: (...a: unknown[]) => console.error('[ingest]', ...a), warn: () => {} },
  });

  // Real public Edge Functions (Deno entry files) with a service-role client pointed at this shim.
  installDenoGlobals({
    SUPABASE_URL: `http://127.0.0.1:${SHIM_PORT}`,
    SUPABASE_ANON_KEY: LOCAL_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: LOCAL_SERVICE_KEY,
    PUBLIC_SERVICES_ORIGINS: `http://127.0.0.1:${PUBLIC_PORT}`,
    PORTAL_ORIGIN: `http://127.0.0.1:${VITE_PORT}`,
  });
  const publicHandlers = new Map<string, (r: Request) => Response | Promise<Response>>();
  for (const name of PUBLIC_FUNCTIONS) {
    publicHandlers.set(name, await loadDenoFunction(join(REPO_ROOT, 'supabase', 'functions', name, 'index.ts')));
  }

  const manageUserHandler = createAdminManageUserHandler({
    allowedOrigin: `http://127.0.0.1:${VITE_PORT}`,
    createBackend: () => localAdminUserBackend(pg),
  });

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD',
    'access-control-expose-headers': 'content-range, x-supabase-api-version',
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${SHIM_PORT}`);
      const send = (status: number, body: unknown, extra: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...cors, ...extra });
        res.end(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (req.method === 'OPTIONS') return send(204, undefined);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = (() => { try { return bodyText ? JSON.parse(bodyText) : {}; } catch { return {}; } })();
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const isServiceRole = bearer === LOCAL_SERVICE_KEY;
      const claims = bearer && bearer !== LOCAL_ANON_KEY && !isServiceRole ? verifyJwt(bearer) : null;

      try {
        // ---- auth
        if (url.pathname === '/auth/v1/token') {
          const grant = url.searchParams.get('grant_type');
          if (grant === 'password') {
            const user = findAuthUserByEmail(String(body.email ?? ''));
            const ok = user && Buffer.byteLength(String(body.password ?? '')) === Buffer.byteLength(user.password)
              && timingSafeEqual(Buffer.from(String(body.password)), Buffer.from(user.password));
            if (!ok) return send(400, { error: 'invalid_grant', error_description: 'Invalid login credentials', code: 'invalid_credentials', msg: 'Invalid login credentials' });
            return send(200, issueSession(user!));
          }
          if (grant === 'refresh_token') {
            const user = authUsers.get(refreshTokens.get(String(body.refresh_token ?? '')) ?? '');
            if (!user) return send(400, { error: 'invalid_grant', code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
            return send(200, issueSession(user));
          }
          return send(400, { error: 'unsupported_grant_type' });
        }
        if (url.pathname === '/auth/v1/user') {
          const user = authUsers.get(String(claims?.sub ?? ''));
          if (!user) return send(401, { code: 'bad_jwt', msg: 'invalid JWT' });
          if (req.method === 'PUT') {
            if (typeof body.password === 'string') user.password = body.password;
            if (body.data && typeof body.data === 'object') user.meta = { ...user.meta, ...body.data };
          }
          return send(200, userObject(user));
        }
        if (url.pathname === '/auth/v1/logout') return send(204, undefined);
        if (url.pathname.startsWith('/auth/v1/')) return send(200, {});

        // ---- REST
        if (url.pathname.startsWith('/rest/v1/rpc/')) {
          const fn = url.pathname.slice('/rest/v1/rpc/'.length);
          const r = isServiceRole
            ? pg.queryJsonWithPgError<unknown>(`begin; set local role service_role;
                select set_config('request.jwt.claims', '{"role":"service_role"}', true);
                ${rpcSql(pg, fn, body)} commit;`)
            : runAs(pg, claims, rpcSql(pg, fn, body), true);
          if (r.error) return send(pgErrorStatus(r.error.code), { code: r.error.code, message: r.error.message, details: null, hint: null });
          return send(200, r.data);
        }
        if (url.pathname.startsWith('/rest/v1/')) {
          if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { message: 'Read-only local shim' });
          const r = runAs(pg, claims, tableSql(url.pathname.slice('/rest/v1/'.length), url.searchParams));
          if (r.error) return send(pgErrorStatus(r.error.code), { code: r.error.code, message: r.error.message, details: null, hint: null });
          const rows = r.data as unknown[];
          const wantsObject = String(req.headers.accept ?? '').includes('vnd.pgrst.object');
          return send(200, wantsObject ? (rows[0] ?? null) : rows, { 'content-range': `0-${Math.max(rows.length - 1, 0)}/*` });
        }

        // ---- Edge functions (real handlers)
        const publicFn = publicHandlers.get(url.pathname.replace('/functions/v1/', ''));
        if (publicFn) {
          const headers = new Headers({ 'x-forwarded-for': '127.0.0.1' });
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
          const response = await publicFn(new Request(url.toString(), {
            method: req.method, headers, body: req.method === 'POST' ? bodyText : undefined,
          }));
          return send(response.status, await response.text());
        }
        if (url.pathname === '/functions/v1/admin-manage-user') {
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
          const response = await manageUserHandler(new Request(url.toString(), {
            method: req.method, headers, body: req.method === 'POST' ? bodyText : undefined,
          }));
          return send(response.status, await response.text());
        }
        if (url.pathname === '/functions/v1/branch-sync-ingest') {
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
          const response = await ingestHandler(new Request(url.toString(), {
            method: req.method, headers, body: req.method === 'POST' ? bodyText : undefined,
          }));
          return send(response.status, await response.text());
        }

        // ---- Local controls
        const ctl = url.pathname.match(/^\/__control\/(heartbeat|live-ticket)\/(LHR|KHI)(?:\/(start|stop))?$/);
        if (ctl && req.method === 'POST') {
          const branch = ctl[2] as BranchKey;
          if (ctl[1] === 'heartbeat') {
            const changed = ctl[3] === 'stop' ? stopUniversal(branch) : startUniversal(branch);
            return send(200, { branch, action: ctl[3], changed });
          }
          const at = new Date(Date.now() - 60_000).toISOString();
          const evs = ticketEvents(branch, 0, [
            ['ticket.created', new Date(Date.now() - 180_000).toISOString()],
            ['ticket.called', new Date(Date.now() - 120_000).toISOString()],
            ['ticket.completed', at],
          ]);
          const r = ingest(pg, branch, evs);
          return send(r.error ? 500 : 200, r.error ?? r.data);
        }
        if (url.pathname === '/__control/state') return send(200, stateSnapshot(pg));

        return send(404, { message: 'not found' });
      } catch (err) {
        const e = err as { status?: number; message?: string; code?: string };
        return send(e.status ?? 500, { message: e.message ?? String(err), code: e.code ?? null });
      }
    });
  });
  server.on('upgrade', attachWebSocket);
  const watcher = startChangeWatcher(pg);
  await new Promise<void>((r) => server.listen(SHIM_PORT, '127.0.0.1', () => r()));
  console.log(`[local-stack] Supabase-compatible shim on http://127.0.0.1:${SHIM_PORT}`);

  startUniversal('LHR');
  console.log('[local-stack] Universal publisher (Lahore Main) heartbeating every 5 s; Karachi Clifton offline.');

  const viteBin = join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const vite = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      VITE_SUPABASE_URL: `http://127.0.0.1:${SHIM_PORT}`,
      VITE_SUPABASE_PUBLISHABLE_KEY: LOCAL_ANON_KEY,
      VITE_SUPABASE_ANON_KEY: LOCAL_ANON_KEY,
      VITE_DEV_AUTH_BYPASS: 'false',
    },
    stdio: 'inherit',
  });

  const publicVite = spawn(process.execPath, [viteBin, '--config', 'vite.public.config.ts', '--host', '127.0.0.1', '--port', String(PUBLIC_PORT), '--strictPort'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      VITE_SUPABASE_URL: `http://127.0.0.1:${SHIM_PORT}`,
      VITE_SUPABASE_PUBLISHABLE_KEY: LOCAL_ANON_KEY,
      VITE_SUPABASE_ANON_KEY: LOCAL_ANON_KEY,
    },
    stdio: 'inherit',
  });
  console.log(`[local-stack] Public portal on http://127.0.0.1:${PUBLIC_PORT}`);

  const shutdown = () => {
    clearInterval(watcher);
    for (const k of [...children.keys()]) stopUniversal(k);
    vite.kill();
    publicVite.kill();
    server.close();
    pg.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  vite.on('exit', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
