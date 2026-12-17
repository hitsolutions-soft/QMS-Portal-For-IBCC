/**
 * QMS Head Office Portal — Security Verification Test Suite (ISOLATED LOCAL)
 *
 * Runs entirely against an ephemeral local PostgreSQL cluster with Supabase
 * shims and the full repository migration chain replayed, plus the real
 * branch Edge Function handlers executed in-process against that database.
 *
 * ZERO remote Supabase calls. ZERO production SQL. ZERO production test data.
 * (The previous revision ran these checks — including a rolled-back
 * audit_logs INSERT — against the linked production project and depended on
 * fixture users existing there. Production verification now lives in the
 * strictly read-only `scripts/verify-production-security-readonly.ts`.)
 *
 * Covers:
 * 1. Function ownership & fail-closed AAL / active-account enforcement
 * 2. Table privileges, RLS coverage, SECURITY DEFINER hygiene, audit immutability
 * 3. RBAC & cross-branch isolation (super_admin, branch_manager, branch_operator, unassigned)
 * 4. Local Edge Functions: x-branch-key-only auth, Mode C retirement, cross-branch
 *    rejection, lifecycle (suspended/revoked) enforcement, key rotation retirement
 */

import { randomUUID } from 'node:crypto';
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
import {
  EphemeralLocalPostgres,
  asAnon,
  asAuthenticated,
  bootstrapSupabaseShims,
  createRecorder,
  replayMigrationChain,
  sha256Hex,
  sqlLiteral,
} from './lib/localSupabase.ts';

// Local-only gateway origin used to build Request objects; never contacted.
const LOCAL_GATEWAY = 'http://127.0.0.1:54321';
const LOCAL_ISSUER = `${LOCAL_GATEWAY}/auth/v1`;

// Deterministic fixtures (same identities the original suite expected)
const BRANCH_ALPHA = '11111111-1111-4111-8111-111111111111';
const BRANCH_BETA = '22222222-2222-4222-8222-222222222222';

const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // branch_manager @ Alpha
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // branch_manager @ Beta
const CHARLIE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // super_admin
const DAVID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // unassigned
const EVE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'; // branch_operator @ Alpha
const INACTIVE_ADMIN = 'f0000001-0000-4000-8000-000000000001';
const UNCONFIRMED_ADMIN = 'f0000002-0000-4000-8000-000000000002';
const BANNED_ADMIN = 'f0000003-0000-4000-8000-000000000003';
const DELETED_ADMIN = 'f0000004-0000-4000-8000-000000000004';
const UNKNOWN_USER = '00000000-0000-0000-0000-000000000099';

const INST_ALPHA = 'b5000001-0000-4000-8000-000000000001';
const INST_ALPHA_ROTATE = 'b5000002-0000-4000-8000-000000000002';
const INST_ALPHA_SUSPENDED = 'b5000003-0000-4000-8000-000000000003';
const INST_ALPHA_REVOKE = 'b5000004-0000-4000-8000-000000000004';
const INST_BETA = 'b5000005-0000-4000-8000-000000000005';

const KEY_ALPHA = 'inst_live_sec_alpha_main_0123456789abcdef0123456789abcdef';
const KEY_ALPHA_ROTATE = 'inst_live_sec_alpha_rotate_fedcba9876543210fedcba98765432';
const KEY_ALPHA_SUSPENDED = 'inst_live_sec_alpha_susp_11112222333344445555666677778888';
const KEY_ALPHA_REVOKE = 'inst_live_sec_alpha_revoke_aaaabbbbccccddddeeeeffff111122';
const KEY_BETA = 'inst_live_sec_beta_main_99998888777766665555444433332222';
const KEY_UNKNOWN = 'inst_live_sec_unknown_00000000000000000000000000000000000';

const SERVICE_JWT_LOOKALIKE =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlX3BsYWNlaG9sZGVy';

const { results, record, check } = createRecorder();

function assertEq(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertOk(cond: unknown, label: string) {
  if (!cond) throw new Error(label);
}

function seedFixtures(pg: EphemeralLocalPostgres) {
  pg.execSql(`
    insert into auth.users (id, email, email_confirmed_at, deleted_at, banned_until, raw_user_meta_data) values
      ('${ALICE}', 'alice@qms.local', now(), null, null, '{"display_name":"Alice (Alpha Manager)"}'),
      ('${BOB}', 'bob@qms.local', now(), null, null, '{"display_name":"Bob (Beta Manager)"}'),
      ('${CHARLIE}', 'charlie@qms.local', now(), null, null, '{"display_name":"Charlie (Super Admin)"}'),
      ('${DAVID}', 'david@qms.local', now(), null, null, '{"display_name":"David (Unassigned)"}'),
      ('${EVE}', 'eve@qms.local', now(), null, null, '{"display_name":"Eve (Alpha Operator)"}'),
      ('${INACTIVE_ADMIN}', 'inactive@qms.local', now(), null, null, '{"display_name":"Inactive Admin"}'),
      ('${UNCONFIRMED_ADMIN}', 'unconfirmed@qms.local', null, null, null, '{"display_name":"Unconfirmed Admin"}'),
      ('${BANNED_ADMIN}', 'banned@qms.local', now(), null, now() + interval '1 day', '{"display_name":"Banned Admin"}'),
      ('${DELETED_ADMIN}', 'deleted@qms.local', now(), now() - interval '1 hour', null, '{"display_name":"Deleted Admin"}');

    update public.profiles set is_active = false where id = '${INACTIVE_ADMIN}';

    insert into public.branches (id, code, name, status, timezone) values
      ('${BRANCH_ALPHA}', 'SEC_ALPHA', 'Branch Alpha', 'active', 'Asia/Karachi'),
      ('${BRANCH_BETA}', 'SEC_BETA', 'Branch Beta', 'active', 'Asia/Karachi');

    insert into public.global_user_roles (user_id, role) values
      ('${CHARLIE}', 'super_admin'),
      ('${INACTIVE_ADMIN}', 'super_admin'),
      ('${UNCONFIRMED_ADMIN}', 'super_admin'),
      ('${BANNED_ADMIN}', 'super_admin'),
      ('${DELETED_ADMIN}', 'super_admin');

    insert into public.branch_memberships (user_id, branch_id, role, is_active) values
      ('${ALICE}', '${BRANCH_ALPHA}', 'branch_manager', true),
      ('${BOB}', '${BRANCH_BETA}', 'branch_manager', true),
      ('${EVE}', '${BRANCH_ALPHA}', 'branch_operator', true);

    insert into public.audit_logs (branch_id, actor_type, action, resource_type, outcome, metadata) values
      ('${BRANCH_ALPHA}', 'system', 'security_fixture.alpha', 'system', 'success', '{}'::jsonb),
      ('${BRANCH_BETA}', 'system', 'security_fixture.beta', 'system', 'success', '{}'::jsonb);

    insert into public.branch_installations (
      id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash,
      suspended_at, suspension_reason
    ) values
      ('${INST_ALPHA}', '${BRANCH_ALPHA}', 'sec-alpha-main', 'Alpha Main', 'active',
       '${KEY_ALPHA.slice(0, 16)}', '${sha256Hex(KEY_ALPHA)}', null, null),
      ('${INST_ALPHA_ROTATE}', '${BRANCH_ALPHA}', 'sec-alpha-rotate', 'Alpha Rotate', 'active',
       '${KEY_ALPHA_ROTATE.slice(0, 16)}', '${sha256Hex(KEY_ALPHA_ROTATE)}', null, null),
      ('${INST_ALPHA_SUSPENDED}', '${BRANCH_ALPHA}', 'sec-alpha-susp', 'Alpha Suspended', 'suspended',
       '${KEY_ALPHA_SUSPENDED.slice(0, 16)}', '${sha256Hex(KEY_ALPHA_SUSPENDED)}', now(), 'Security fixture'),
      ('${INST_ALPHA_REVOKE}', '${BRANCH_ALPHA}', 'sec-alpha-revoke', 'Alpha Revoke', 'active',
       '${KEY_ALPHA_REVOKE.slice(0, 16)}', '${sha256Hex(KEY_ALPHA_REVOKE)}', null, null),
      ('${INST_BETA}', '${BRANCH_BETA}', 'sec-beta-main', 'Beta Main', 'active',
       '${KEY_BETA.slice(0, 16)}', '${sha256Hex(KEY_BETA)}', null, null);
  `);
}

function createLocalEdgeHandlers(pg: EphemeralLocalPostgres) {
  const findInstallation = async (apiKeyHash: string) =>
    pg.queryJsonWithPgError<WatermarkInstallationRecord | null>(`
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

  const runServiceRoleRpc = <T>(callSql: string) =>
    pg.queryJsonWithPgError<T>(`
      begin;
      set local role service_role;
      select set_config('request.jwt.claims', '{"role":"service_role"}', true);
      do $$
      declare v_res jsonb;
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

  const uuidOrNull = (v: string | null) => (v ? `${sqlLiteral(v)}::uuid` : 'NULL');
  const textOrNull = (v: string | null) => (v ? sqlLiteral(v) : 'NULL');

  const revokeClient: RevokeDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as RevokeInstallationRecord | null, error: res.error };
    },
    revokeInstallationByKeyHash: async (p) =>
      runServiceRoleRpc(`public.branch_revoke_installation_by_key_hash(
        ${sqlLiteral(p.p_api_key_hash)}, ${uuidOrNull(p.p_expected_branch_id)},
        ${uuidOrNull(p.p_expected_installation_id)}, ${textOrNull(p.p_reason)}, ${textOrNull(p.p_client_ip)})`),
  };

  const rotateClient: RotateDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as RotateInstallationRecord | null, error: res.error };
    },
    rotateInstallationKeyByHash: async (p) =>
      runServiceRoleRpc(`public.branch_rotate_installation_key_by_hash(
        ${sqlLiteral(p.p_api_key_hash)}, ${uuidOrNull(p.p_expected_branch_id)},
        ${uuidOrNull(p.p_expected_installation_id)}, ${textOrNull(p.p_reason)}, ${textOrNull(p.p_client_ip)})`),
  };

  const feedbackSyncClient: FeedbackSyncDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as FeedbackSyncInstallationRecord | null, error: res.error };
    },
    getFeedbackSyncPayload: async (p) =>
      runServiceRoleRpc(`public.get_branch_feedback_sync_payload(
        ${sqlLiteral(p.p_installation_id)}::uuid,
        ${p.p_templates_since ? `${sqlLiteral(p.p_templates_since)}::timestamptz` : 'NULL'},
        ${p.p_qr_since ? `${sqlLiteral(p.p_qr_since)}::timestamptz` : 'NULL'},
        ${Math.trunc(p.p_limit)})`),
  };

  const ingestClient: IngestDbClient = {
    findInstallationByKeyHash: async (hash) => {
      const res = await findInstallation(hash);
      return { data: res.data as IngestInstallationRecord | null, error: res.error };
    },
    rpc: async (fn, args) => {
      if (fn !== 'ingest_branch_event_batch' && fn !== 'record_branch_heartbeat') throw new Error(`Unexpected RPC ${fn}`);
      const proto = args.p_protocol_version === undefined ? '1' : String(Number(args.p_protocol_version));
      if (fn === 'record_branch_heartbeat') {
        return runServiceRoleRpc(`public.record_branch_heartbeat(
          ${sqlLiteral(String(args.p_installation_id))}::uuid,
          ${args.p_client_ip ? sqlLiteral(String(args.p_client_ip)) : 'NULL'},
          ${proto})`);
      }
      return runServiceRoleRpc(`public.ingest_branch_event_batch(
        ${sqlLiteral(String(args.p_installation_id))}::uuid,
        ${sqlLiteral(JSON.stringify(args.p_events ?? []))}::jsonb,
        ${args.p_client_ip ? sqlLiteral(String(args.p_client_ip)) : 'NULL'},
        ${proto})`);
    },
  };

  const watermarksClient: WatermarksDbClient = {
    findInstallationByKeyHash: findInstallation,
    getWatermarks: async (installationId) =>
      runServiceRoleRpc(`public.get_branch_sync_watermarks(${sqlLiteral(installationId)}::uuid)`),
  };

  const silentLogger = { error: () => {}, warn: () => {} };

  return {
    revoke: createBranchRevokeHandler({ createDbClient: () => revokeClient, logger: silentLogger }),
    rotate: createBranchRotateKeyHandler({
      supabaseUrl: LOCAL_GATEWAY,
      createDbClient: () => rotateClient,
      logger: silentLogger,
    }),
    feedbackSync: createBranchFeedbackSyncHandler({
      createDbClient: () => feedbackSyncClient,
      logger: silentLogger,
    }),
    ingest: createBranchSyncIngestHandler({ createDbClient: () => ingestClient }),
    watermarks: createBranchSyncWatermarksHandler({ createDbClient: () => watermarksClient }),
  };
}

type Endpoint = 'branch-revoke' | 'branch-rotate-key' | 'branch-feedback-sync' | 'branch-sync-ingest' | 'branch-sync-watermarks';

function makeReq(
  endpoint: Endpoint,
  opts: { method?: string; key?: string | null; headers?: Record<string, string>; body?: unknown; query?: string } = {},
): Request {
  const isGet = endpoint === 'branch-feedback-sync' || endpoint === 'branch-sync-watermarks';
  const method = opts.method ?? (isGet ? 'GET' : 'POST');
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.key) headers['x-branch-key'] = opts.key;
  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body ?? (endpoint === 'branch-sync-ingest' ? [] : {}));
  }
  return new Request(`${LOCAL_GATEWAY}/functions/v1/${endpoint}${opts.query ?? ''}`, { method, headers, body });
}

async function call(handler: (r: Request) => Promise<Response>, req: Request) {
  const res = await handler(req);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // non-JSON body (e.g. OPTIONS)
  }
  return { status: res.status, json, text };
}

async function runTestSuite() {
  console.log('\n============================================================');
  console.log('QMS HEAD OFFICE PORTAL — SECURITY VERIFICATION SUITE (LOCAL)');
  console.log('============================================================\n');

  const pg = await EphemeralLocalPostgres.create('qms_security_pg_');
  try {
    pg.start();
    bootstrapSupabaseShims(pg);
    const applied = replayMigrationChain(pg);
    console.log(`Isolated PostgreSQL on 127.0.0.1:${pg.port} — replayed ${applied.length} migrations.\n`);
    seedFixtures(pg);
    const edge = createLocalEdgeHandlers(pg);

    // -------------------------------------------------------------
    // SUITE 1: Function Ownership, Fail-Closed AAL & Active Account Enforcement
    // -------------------------------------------------------------
    console.log('SUITE 1: Function Ownership, Fail-Closed AAL & Active Account Enforcement');

    const fnMeta = pg.queryJson<Record<string, unknown>>(`
      select jsonb_build_object(
        'is_secdef', p.prosecdef,
        'owner_role', r.rolname,
        'owner_bypass', (coalesce(r.rolbypassrls, false) or coalesce(r.rolsuper, false)),
        'empty_search_path', coalesce(p.proconfig, '{}') && array['search_path=""', 'search_path=']::text[]
      )::text
      from pg_catalog.pg_proc p
      join pg_catalog.pg_roles r on r.oid = p.proowner
      where p.oid = 'private.is_aal_sufficient()'::regprocedure;
    `);
    record('Ownership', 'private.is_aal_sufficient() is SECURITY DEFINER', fnMeta.is_secdef === true);
    record('Ownership', 'private.is_aal_sufficient() is owned by postgres with BYPASSRLS', fnMeta.owner_role === 'postgres' && fnMeta.owner_bypass === true);
    record('Ownership', 'private.is_aal_sufficient() pins empty search_path', fnMeta.empty_search_path === true);

    const aal = (userId: string, opts: { aal?: string | null; roleClaim?: string } = {}) =>
      pg.queryJson<{ ok: boolean }>(
        asAuthenticated(userId, `select jsonb_build_object('ok', private.is_aal_sufficient())::text;`, { ...opts, iss: LOCAL_ISSUER }),
      ).ok;

    record('Auth', 'Active confirmed registered user accepts password-only AAL1 session', aal(CHARLIE, { aal: 'aal1' }) === true);
    record('Auth', 'Active confirmed registered user accepts AAL2 session', aal(CHARLIE, { aal: 'aal2' }) === true);
    record('Auth', 'Missing JWT aal claim fails closed (rejected)', aal(CHARLIE, { aal: null }) === false);
    record('Auth', 'Invalid JWT aal claim ("aal0") fails closed (rejected)', aal(CHARLIE, { aal: 'aal0' }) === false);
    record('Auth', 'Unregistered user UUID is rejected at AAL1', aal(UNKNOWN_USER) === false);
    record('Auth', 'Non-authenticated (anon) role claim is rejected', aal(CHARLIE, { roleClaim: 'anon' }) === false);
    const anonymousCall = pg.queryJson<{ ok: boolean }>(`
      begin;
      set local role authenticated;
      select set_config('request.jwt.claims', '', true);
      select jsonb_build_object('ok', private.is_aal_sufficient())::text;
      rollback;
    `);
    record('Auth', 'Anonymous / missing JWT claim is rejected', anonymousCall.ok === false);
    record('Auth', 'Inactive profile (is_active = false) is rejected', aal(INACTIVE_ADMIN) === false);
    record('Auth', 'Unconfirmed email account is rejected', aal(UNCONFIRMED_ADMIN) === false);
    record('Auth', 'Banned account is rejected', aal(BANNED_ADMIN) === false);
    record('Auth', 'Soft-deleted account is rejected', aal(DELETED_ADMIN) === false);
    const anonExec = pg.queryJson<{ ok: boolean }>(`
      select jsonb_build_object('ok', has_function_privilege('anon', 'private.is_aal_sufficient()', 'EXECUTE'))::text;
    `);
    record('Auth', 'anon cannot EXECUTE private.is_aal_sufficient()', anonExec.ok === false);

    // -------------------------------------------------------------
    // SUITE 2: Table Privileges, RLS Coverage, SECURITY DEFINER Hygiene & Immutability
    // -------------------------------------------------------------
    console.log('\nSUITE 2: Database Table Privileges, RLS Coverage & Immutability');

    const priv = pg.queryJson<Record<string, boolean>>(`
      select jsonb_build_object(
        'anon_cannot_read_branches', not has_table_privilege('anon', 'public.branches', 'SELECT'),
        'anon_cannot_read_profiles', not has_table_privilege('anon', 'public.profiles', 'SELECT'),
        'anon_cannot_read_audit', not has_table_privilege('anon', 'public.audit_logs', 'SELECT'),
        'auth_can_read_branches', has_table_privilege('authenticated', 'public.branches', 'SELECT'),
        'auth_cannot_insert_branches', not has_table_privilege('authenticated', 'public.branches', 'INSERT'),
        'auth_cannot_update_branches', not has_table_privilege('authenticated', 'public.branches', 'UPDATE'),
        'auth_cannot_delete_branches', not has_table_privilege('authenticated', 'public.branches', 'DELETE'),
        'auth_cannot_insert_roles', not has_table_privilege('authenticated', 'public.global_user_roles', 'INSERT')
      )::text;
    `);
    record('Privileges', 'Anonymous role cannot SELECT branches', priv.anon_cannot_read_branches === true);
    record('Privileges', 'Anonymous role cannot SELECT profiles', priv.anon_cannot_read_profiles === true);
    record('Privileges', 'Anonymous role cannot SELECT audit_logs', priv.anon_cannot_read_audit === true);
    record('Privileges', 'Authenticated role has SELECT on branches', priv.auth_can_read_branches === true);
    record('Privileges', 'Authenticated role cannot INSERT branches', priv.auth_cannot_insert_branches === true);
    record('Privileges', 'Authenticated role cannot UPDATE branches', priv.auth_cannot_update_branches === true);
    record('Privileges', 'Authenticated role cannot DELETE branches', priv.auth_cannot_delete_branches === true);
    record('Privileges', 'Authenticated role cannot INSERT global_user_roles', priv.auth_cannot_insert_roles === true);

    const catalog = pg.queryJson<Record<string, unknown>>(`
      select jsonb_build_object(
        'table_count', (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                        where n.nspname = 'public' and c.relkind in ('r', 'p')),
        'no_rls', coalesce((select jsonb_agg(c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                   where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity), '[]'::jsonb),
        'no_force', coalesce((select jsonb_agg(c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relforcerowsecurity), '[]'::jsonb),
        'anon_grants', coalesce((select jsonb_agg(distinct table_name || ':' || privilege_type)
                        from information_schema.role_table_grants
                        where grantee in ('anon', 'PUBLIC') and table_schema = 'public'), '[]'::jsonb),
        'auth_writes', coalesce((select jsonb_agg(distinct table_name || ':' || privilege_type)
                        from information_schema.role_table_grants
                        where grantee = 'authenticated' and table_schema = 'public'
                          and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')), '[]'::jsonb),
        'secdef_unpinned', coalesce((select jsonb_agg(n.nspname || '.' || p.proname)
                            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                            join pg_roles r on r.oid = p.proowner
                            where n.nspname in ('public', 'private') and p.prosecdef
                              and (r.rolname <> 'postgres'
                                   or not coalesce(p.proconfig, '{}') && array['search_path=""', 'search_path=']::text[])), '[]'::jsonb),
        'secdef_anon_exec', coalesce((select jsonb_agg(n.nspname || '.' || p.proname)
                             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                             where n.nspname in ('public', 'private') and p.prosecdef
                               and has_function_privilege('anon', p.oid, 'EXECUTE')), '[]'::jsonb),
        'service_rpc_user_exec', coalesce((select jsonb_agg(p.proname)
                                  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                  where n.nspname = 'public'
                                    and p.proname in (
                                      'branch_activate_installation',
                                      'branch_revoke_installation_by_key_hash',
                                      'branch_rotate_installation_key_by_hash',
                                      'get_branch_feedback_sync_payload',
                                      'get_branch_sync_watermarks',
                                      'ingest_branch_event_batch',
                                      'public_submit_branch_feedback',
                                      'public_submit_ticket_feedback')
                                    and (has_function_privilege('authenticated', p.oid, 'EXECUTE')
                                         or has_function_privilege('anon', p.oid, 'EXECUTE'))), '[]'::jsonb),
        'service_rpc_present', (select count(distinct p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                where n.nspname = 'public'
                                  and p.proname in (
                                    'branch_activate_installation',
                                    'branch_revoke_installation_by_key_hash',
                                    'branch_rotate_installation_key_by_hash',
                                    'get_branch_feedback_sync_payload',
                                    'get_branch_sync_watermarks',
                                    'ingest_branch_event_batch',
                                    'public_submit_branch_feedback',
                                    'public_submit_ticket_feedback')),
        'anon_private_usage', has_schema_privilege('anon', 'private', 'USAGE')
      )::text;
    `);
    const listMsg = (v: unknown) => `offenders: ${JSON.stringify(v)}`;
    await check('RLS', `RLS is ENABLED on every public table (${catalog.table_count} tables)`, () =>
      assertEq((catalog.no_rls as unknown[]).length, 0, listMsg(catalog.no_rls)));
    await check('RLS', 'RLS is FORCED on every public table', () =>
      assertEq((catalog.no_force as unknown[]).length, 0, listMsg(catalog.no_force)));
    await check('Privileges', 'anon / PUBLIC hold zero table privileges in schema public', () =>
      assertEq((catalog.anon_grants as unknown[]).length, 0, listMsg(catalog.anon_grants)));
    await check('Privileges', 'authenticated holds no INSERT/UPDATE/DELETE/TRUNCATE on any public table', () =>
      assertEq((catalog.auth_writes as unknown[]).length, 0, listMsg(catalog.auth_writes)));
    await check('SecDef', 'Every SECURITY DEFINER function (public/private) is owned by postgres and pins search_path', () =>
      assertEq((catalog.secdef_unpinned as unknown[]).length, 0, listMsg(catalog.secdef_unpinned)));
    await check('SecDef', 'anon cannot EXECUTE any SECURITY DEFINER function (public/private)', () =>
      assertEq((catalog.secdef_anon_exec as unknown[]).length, 0, listMsg(catalog.secdef_anon_exec)));
    await check('SecDef', 'Branch/public service RPCs are service_role-only (no anon/authenticated EXECUTE)', () => {
      assertEq(catalog.service_rpc_present, 8, 'expected all 8 service RPCs to exist');
      assertEq((catalog.service_rpc_user_exec as unknown[]).length, 0, listMsg(catalog.service_rpc_user_exec));
    });
    record('Privileges', 'anon has no USAGE on schema private', catalog.anon_private_usage === false);

    // Audit immutability — local only; the whole block is additionally rolled back.
    const auditErr = pg.tryExec(`
      begin;
      do $$
      declare test_log_id uuid;
      begin
        insert into public.audit_logs (actor_type, action, resource_type, outcome, metadata)
        values ('system', 'test.immutability', 'system', 'success', '{}'::jsonb)
        returning id into test_log_id;

        begin
          update public.audit_logs set action = 'tampered' where id = test_log_id;
          raise exception 'TEST FAILED: audit_logs allowed UPDATE';
        exception when others then
          if sqlerrm not like '%audit_logs is append-only%' then raise; end if;
        end;

        begin
          delete from public.audit_logs where id = test_log_id;
          raise exception 'TEST FAILED: audit_logs allowed DELETE';
        exception when others then
          if sqlerrm not like '%audit_logs is append-only%' then raise; end if;
        end;
      end;
      $$;
      rollback;
    `);
    record('Audit', 'Audit logs reject UPDATE and DELETE (append-only enforced)', auditErr === null, auditErr ?? undefined);

    // NOTE: the append-only guard is a row-level trigger, so TRUNCATE is bounded by
    // table privilege only (the owner/superuser can always truncate). Assert that
    // client-facing roles hold no TRUNCATE privilege.
    const truncPriv = pg.queryJson<Record<string, boolean>>(`
      select jsonb_build_object(
        'anon', has_table_privilege('anon', 'public.audit_logs', 'TRUNCATE'),
        'authenticated', has_table_privilege('authenticated', 'public.audit_logs', 'TRUNCATE')
      )::text;
    `);
    record('Audit', 'anon and authenticated hold no TRUNCATE privilege on audit_logs',
      truncPriv.anon === false && truncPriv.authenticated === false);
    const authTrunc = pg.tryExec(asAuthenticated(CHARLIE, `truncate public.audit_logs;`, { iss: LOCAL_ISSUER }));
    record('Audit', 'Authenticated super_admin cannot TRUNCATE audit_logs', authTrunc !== null && /permission denied/i.test(authTrunc), authTrunc ?? 'TRUNCATE succeeded');

    const authUpdateErr = pg.tryExec(asAuthenticated(CHARLIE, `update public.audit_logs set action = 'x';`));
    record('Audit', 'Authenticated super_admin cannot UPDATE audit_logs', authUpdateErr !== null, 'UPDATE as authenticated succeeded');

    // -------------------------------------------------------------
    // SUITE 3: RBAC & Cross-Branch Isolation under AAL1
    // -------------------------------------------------------------
    console.log('\nSUITE 3: RBAC & Cross-Branch Isolation (Password-only AAL1)');

    const countsFor = (userId: string, opts: { aal?: string | null } = {}) =>
      pg.queryJson<Record<string, number>>(
        asAuthenticated(
          userId,
          `select jsonb_build_object(
             'alpha', (select count(*) from public.branches where id = '${BRANCH_ALPHA}'),
             'beta', (select count(*) from public.branches where id = '${BRANCH_BETA}'),
             'alpha_audit', (select count(*) from public.audit_logs where branch_id = '${BRANCH_ALPHA}'),
             'beta_audit', (select count(*) from public.audit_logs where branch_id = '${BRANCH_BETA}'),
             'all_audit', (select count(*) from public.audit_logs),
             'installations', (select count(*) from public.branch_installations)
           )::text;`,
          { ...opts, iss: LOCAL_ISSUER },
        ),
      );

    const alice = countsFor(ALICE);
    record('Isolation', 'Branch Alpha Manager sees Branch Alpha', alice.alpha === 1);
    record('Isolation', 'Branch Alpha Manager CANNOT see Branch Beta (Cross-branch isolated)', alice.beta === 0);
    record('Isolation', 'Branch Alpha Manager sees Branch Alpha audit events', alice.alpha_audit >= 1);
    record('Isolation', 'Branch Alpha Manager CANNOT see Branch Beta audit events', alice.beta_audit === 0);

    const bob = countsFor(BOB);
    record('Isolation', 'Branch Beta Manager sees Branch Beta', bob.beta === 1);
    record('Isolation', 'Branch Beta Manager CANNOT see Branch Alpha (Cross-branch isolated)', bob.alpha === 0);
    record('Isolation', 'Branch Beta Manager sees Branch Beta audit events', bob.beta_audit >= 1);
    record('Isolation', 'Branch Beta Manager CANNOT see Branch Alpha audit events', bob.alpha_audit === 0);

    const eve = countsFor(EVE);
    record('Isolation', 'Branch Operator sees their assigned Branch Alpha', eve.alpha === 1);
    record('Isolation', 'Branch Operator CANNOT see Branch Beta', eve.beta === 0);
    record('RBAC', 'Branch Operator CANNOT read any audit logs', eve.all_audit === 0);

    const charlie = countsFor(CHARLIE);
    record('RBAC', 'Super Admin sees both branches (organization-wide scope)', charlie.alpha + charlie.beta === 2);
    record('RBAC', 'Super Admin sees both branch audit logs (organization-wide audit)', charlie.alpha_audit + charlie.beta_audit >= 2);

    const david = countsFor(DAVID);
    record('RBAC', 'Unassigned User sees 0 branches', david.alpha + david.beta === 0);
    record('RBAC', 'Unassigned User sees 0 audit logs', david.all_audit === 0);

    const charlieNoAal = countsFor(CHARLIE, { aal: null });
    record('RBAC', 'Super Admin without aal claim sees nothing (restrictive AAL policy fails closed)',
      charlieNoAal.alpha + charlieNoAal.beta + charlieNoAal.all_audit === 0);
    const inactive = countsFor(INACTIVE_ADMIN);
    record('RBAC', 'Inactive super_admin sees nothing', inactive.alpha + inactive.beta + inactive.all_audit === 0);
    const banned = countsFor(BANNED_ADMIN);
    record('RBAC', 'Banned super_admin sees nothing', banned.alpha + banned.beta + banned.all_audit === 0);

    const anonCounts = pg.tryExec(asAnon(`select count(*) from public.branches;`));
    record('RBAC', 'anon SELECT on branches is denied', anonCounts !== null && /permission denied/i.test(anonCounts), anonCounts ?? 'anon SELECT succeeded');

    const aliceWrite = pg.tryExec(asAuthenticated(ALICE, `update public.branches set name = 'pwned' where id = '${BRANCH_ALPHA}';`, { iss: LOCAL_ISSUER }));
    record('RBAC', 'Branch Manager cannot UPDATE branches directly', aliceWrite !== null, 'UPDATE succeeded');
    const escalate = pg.tryExec(asAuthenticated(DAVID, `insert into public.global_user_roles (user_id, role) values ('${DAVID}', 'super_admin');`, { iss: LOCAL_ISSUER }));
    record('RBAC', 'Unassigned user cannot self-grant super_admin', escalate !== null, 'INSERT succeeded');

    const userRpc = pg.tryExec(asAuthenticated(CHARLIE, `select public.get_branch_feedback_sync_payload('${INST_ALPHA}'::uuid);`, { iss: LOCAL_ISSUER }));
    record('RBAC', 'Even super_admin JWT cannot call service_role-only branch RPCs', userRpc !== null && /permission denied/i.test(userRpc), userRpc ?? 'RPC call succeeded');

    // -------------------------------------------------------------
    // SUITE 4: Local Edge Functions (real handlers ↔ isolated PostgreSQL)
    // -------------------------------------------------------------
    console.log('\nSUITE 4: Local Edge Functions — Branch Credential Security');

    const handlers: Record<Endpoint, (r: Request) => Promise<Response>> = {
      'branch-revoke': edge.revoke,
      'branch-rotate-key': edge.rotate,
      'branch-feedback-sync': edge.feedbackSync,
      'branch-sync-ingest': edge.ingest,
      'branch-sync-watermarks': edge.watermarks,
    };
    const endpoints = Object.keys(handlers) as Endpoint[];

    await check('Edge', 'All 5 branch endpoints reject requests with no x-branch-key (401)', async () => {
      for (const ep of endpoints) {
        const r = await call(handlers[ep], makeReq(ep, { key: null }));
        assertEq(r.status, 401, ep);
      }
    });

    await check('Edge', 'All 5 branch endpoints ignore Authorization: Bearer (service-role lookalike) without x-branch-key (401)', async () => {
      for (const ep of endpoints) {
        const r = await call(handlers[ep], makeReq(ep, { key: null, headers: { Authorization: `Bearer ${SERVICE_JWT_LOOKALIKE}`, apikey: SERVICE_JWT_LOOKALIKE } }));
        assertEq(r.status, 401, ep);
      }
    });

    await check('Edge', 'All 5 branch endpoints reject unknown installation keys (401)', async () => {
      for (const ep of endpoints) {
        const r = await call(handlers[ep], makeReq(ep, { key: KEY_UNKNOWN }));
        assertEq(r.status, 401, ep);
      }
    });

    await check('Edge', 'All 5 branch endpoints reject the wrong HTTP method (405)', async () => {
      for (const ep of endpoints) {
        const isGet = ep === 'branch-feedback-sync' || ep === 'branch-sync-watermarks';
        const r = await call(handlers[ep], makeReq(ep, { key: KEY_ALPHA, method: isGet ? 'POST' : 'GET' }));
        assertEq(r.status, 405, ep);
      }
    });

    await check('Edge', 'revoke / rotate-key retire Mode C: body carrying Supabase credentials is rejected (410)', async () => {
      for (const ep of ['branch-revoke', 'branch-rotate-key'] as const) {
        const r = await call(handlers[ep], makeReq(ep, { key: KEY_ALPHA, body: { supabaseServiceRoleKey: SERVICE_JWT_LOOKALIKE } }));
        assertEq(r.status, 410, ep);
        assertEq(r.json.code, 'QMS_MODE_C_RETIRED', `${ep} code`);
      }
    });

    await check('Edge', 'rotate-key rejects client-supplied replacement keys (400)', async () => {
      const r = await call(edge.rotate, makeReq('branch-rotate-key', { key: KEY_ALPHA, body: { new_api_key: 'inst_live_attacker_chosen_key_000000000000000000' } }));
      assertEq(r.status, 400, 'status');
      assertEq(r.json.code, 'CLIENT_SUPPLIED_KEY_FORBIDDEN', 'code');
    });

    await check('Edge', 'Cross-branch branch_id spoofing is rejected (403) on revoke, rotate-key and feedback-sync', async () => {
      const spoofQuery = `?branch_id=${BRANCH_BETA}`;
      for (const ep of ['branch-revoke', 'branch-rotate-key', 'branch-feedback-sync'] as const) {
        const r = await call(handlers[ep], makeReq(ep, { key: KEY_ALPHA, query: spoofQuery }));
        assertEq(r.status, 403, `${ep} query spoof`);
        assertEq(r.json.code, 'CROSS_BRANCH_ACCESS_REJECTED', `${ep} code`);
      }
      for (const ep of ['branch-revoke', 'branch-rotate-key'] as const) {
        const r = await call(handlers[ep], makeReq(ep, { key: KEY_ALPHA, body: { branch_id: BRANCH_BETA } }));
        assertEq(r.status, 403, `${ep} body spoof`);
      }
      const inst = await call(edge.feedbackSync, makeReq('branch-feedback-sync', { key: KEY_ALPHA, query: `?installation_id=${INST_BETA}` }));
      assertEq(inst.status, 403, 'feedback-sync installation spoof');
      assertEq(inst.json.code, 'INSTALLATION_MISMATCH', 'installation spoof code');
      // The spoof attempts must not have mutated either installation.
      const state = pg.queryJson<Record<string, string>>(`
        select jsonb_object_agg(id::text, status::text || ':' || api_key_hash)::text
        from public.branch_installations where id in ('${INST_ALPHA}', '${INST_BETA}');
      `);
      assertEq(state[INST_ALPHA], `active:${sha256Hex(KEY_ALPHA)}`, 'alpha unchanged');
      assertEq(state[INST_BETA], `active:${sha256Hex(KEY_BETA)}`, 'beta unchanged');
    });

    await check('Edge', 'feedback-sync never returns another branch\'s cloud QR submissions', async () => {
      pg.execSql(`
        insert into public.branch_feedback (branch_id, rating, channel, idempotency_key, comments)
        values
          ('${BRANCH_ALPHA}', 4, 'mobile_qr', '${randomUUID()}', 'alpha fixture'),
          ('${BRANCH_BETA}', 1, 'mobile_qr', '${randomUUID()}', 'beta fixture');
      `);
      const r = await call(edge.feedbackSync, makeReq('branch-feedback-sync', { key: KEY_ALPHA }));
      assertEq(r.status, 200, 'status');
      const subs = (r.json.qrSubmissions as Array<Record<string, unknown>>) ?? [];
      assertOk(subs.length >= 1, 'expected Alpha submissions');
      assertOk(subs.every((s) => String(s.branchId).toLowerCase() === BRANCH_ALPHA), `foreign branch leaked: ${JSON.stringify(subs.map((s) => s.branchId))}`);
      assertEq(r.json.branch_id, BRANCH_ALPHA, 'branch_id echo');
    });

    await check('Edge', 'Suspended installation is refused by feedback-sync, watermarks and rotate-key (403)', async () => {
      for (const ep of ['branch-feedback-sync', 'branch-sync-watermarks', 'branch-rotate-key'] as const) {
        const r = await call(handlers[ep], makeReq(ep, { key: KEY_ALPHA_SUSPENDED }));
        assertEq(r.status, 403, ep);
      }
    });

    await check('Edge', 'Key rotation returns a server-generated key, retires the old key permanently and audits without secrets', async () => {
      const before = await call(edge.watermarks, makeReq('branch-sync-watermarks', { key: KEY_ALPHA_ROTATE }));
      assertEq(before.status, 200, 'old key works before rotation');

      const r = await call(edge.rotate, makeReq('branch-rotate-key', { key: KEY_ALPHA_ROTATE, body: { reason: 'scheduled' } }));
      assertEq(r.status, 200, 'rotate status');
      const newKey = String(r.json.api_key ?? '');
      assertOk(newKey.startsWith('inst_live_') && newKey !== KEY_ALPHA_ROTATE, 'new key format');

      const oldAfter = await call(edge.watermarks, makeReq('branch-sync-watermarks', { key: KEY_ALPHA_ROTATE }));
      assertEq(oldAfter.status, 401, 'old key must be rejected after rotation');
      const newAfter = await call(edge.watermarks, makeReq('branch-sync-watermarks', { key: newKey }));
      assertEq(newAfter.status, 200, 'new key works');

      const db = pg.queryJson<Record<string, unknown>>(`
        select jsonb_build_object(
          'retired', exists (select 1 from private.revoked_branch_api_keys where api_key_hash = '${sha256Hex(KEY_ALPHA_ROTATE)}'),
          'audit_leaks', exists (select 1 from public.audit_logs
                                 where resource_id = '${INST_ALPHA_ROTATE}'
                                   and (metadata::text like '%${newKey}%' or metadata::text like '%${KEY_ALPHA_ROTATE}%')),
          'audited', exists (select 1 from public.audit_logs
                             where resource_id = '${INST_ALPHA_ROTATE}' and action = 'branch_installation.key_rotated_by_device')
        )::text;
      `);
      assertEq(db.retired, true, 'old hash recorded in private.revoked_branch_api_keys');
      assertEq(db.audited, true, 'rotation audited');
      assertEq(db.audit_leaks, false, 'audit log must not contain raw keys');

      const reuse = pg.tryExec(`
        update public.branch_installations set api_key_hash = '${sha256Hex(KEY_ALPHA_ROTATE)}' where id = '${INST_ALPHA_ROTATE}';
      `);
      assertOk(reuse !== null, 'DB must refuse to reinstate a retired key hash');
    });

    await check('Edge', 'Self-revocation is terminal: revoked key is refused by every endpoint and cannot be reactivated', async () => {
      const r = await call(edge.revoke, makeReq('branch-revoke', { key: KEY_ALPHA_REVOKE, body: { reason: 'decommissioned' } }));
      assertEq(r.status, 200, 'revoke status');
      assertEq(r.json.revoked, true, 'revoked flag');

      const again = await call(edge.revoke, makeReq('branch-revoke', { key: KEY_ALPHA_REVOKE }));
      assertEq(again.status, 200, 'idempotent revoke');
      assertEq(again.json.already_revoked, true, 'already_revoked');

      for (const ep of ['branch-rotate-key', 'branch-feedback-sync', 'branch-sync-watermarks'] as const) {
        const res = await call(handlers[ep], makeReq(ep, { key: KEY_ALPHA_REVOKE }));
        assertEq(res.status, 403, `${ep} after revoke`);
      }

      const ingestRes = await call(edge.ingest, makeReq('branch-sync-ingest', { key: KEY_ALPHA_REVOKE, body: [] }));
      assertOk(ingestRes.status === 401 || ingestRes.status === 403, `ingest after revoke returned ${ingestRes.status}`);

      const reactivate = pg.tryExec(`update public.branch_installations set status = 'active', revoked_at = null where id = '${INST_ALPHA_REVOKE}';`);
      assertOk(reactivate !== null, 'DB must refuse to un-revoke an installation');

      const sibling = await call(edge.watermarks, makeReq('branch-sync-watermarks', { key: KEY_ALPHA }));
      assertEq(sibling.status, 200, 'sibling installation on the same branch unaffected');
    });

    await check('Edge', 'Error responses never echo installation keys or internal SQL', async () => {
      const probes = [
        await call(edge.revoke, makeReq('branch-revoke', { key: KEY_UNKNOWN })),
        await call(edge.rotate, makeReq('branch-rotate-key', { key: KEY_ALPHA_REVOKE })),
        await call(edge.feedbackSync, makeReq('branch-feedback-sync', { key: KEY_ALPHA, query: '?qr_since=not-a-date' })),
      ];
      for (const p of probes) {
        assertOk(!p.text.includes('inst_live_'), `key echoed: ${p.text}`);
        assertOk(!/SQLSTATE|select |public\./i.test(p.text), `SQL leaked: ${p.text}`);
      }
    });
  } finally {
    pg.stop();
  }

  console.log('\n============================================================');
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) {
    console.log(`ALL ${results.length} SECURITY TESTS PASSED SUCCESSFULLY! ✓ (isolated local environment)`);
  } else {
    console.error(`${failed.length} of ${results.length} tests FAILED!`);
    for (const f of failed) console.error(`  - [${f.suite}] ${f.name}`);
    process.exitCode = 1;
  }
  console.log('============================================================\n');
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
