/**
 * QMS Head Office Portal — Production Security Posture Check (STRICTLY READ-ONLY)
 *
 * Verifies the security posture of the linked hosted project WITHOUT changing it:
 *   - Every statement is a single SELECT over catalog metadata / pure functions.
 *   - Executed with `supabase db query --remote --read-only`, which runs inside a
 *     read-only transaction and whose CLI rejects anything other than
 *     SELECT/WITH/VALUES/TABLE/SHOW/EXPLAIN before sending it.
 *   - `--yes` is never passed, no fixtures or production user data are required,
 *     and no row data is read (only catalog facts and counts of offenders).
 *
 * Opt-in only: it never runs as part of `npm test`.
 *   QMS_VERIFY_PROD_READONLY=1 npm run verify:prod:security
 *
 * Note: `set_config(..., true)` inside a SELECT only sets a transaction-local GUC,
 * which is permitted in a read-only transaction and discarded at its end.
 */

import { execSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FORBIDDEN_SQL = /\b(insert|update|delete|truncate|merge|create|alter|drop|grant|revoke|comment|vacuum|analyze|reindex|cluster|refresh|lock|copy|call|do|begin|commit|rollback|savepoint|prepare|execute|listen|notify|security\s+label|set\s+(?!config))\b/i;

interface Check {
  name: string;
  sql: string;
  /** Returns null when the row is acceptable, otherwise a failure description. */
  verify: (row: Record<string, unknown>) => string | null;
}

const MIGRATIONS_DIR = resolve(import.meta.dirname, '..', 'supabase', 'migrations');
const REPO_MIGRATION_VERSIONS = readdirSync(MIGRATIONS_DIR)
  .filter((f) => /^\d{14}_.+\.sql$/.test(f))
  .map((f) => f.slice(0, 14))
  .sort();

const SERVICE_RPCS = [
  'branch_activate_installation',
  'branch_revoke_installation_by_key_hash',
  'branch_rotate_installation_key_by_hash',
  'get_branch_feedback_sync_payload',
  'get_branch_sync_watermarks',
  'ingest_branch_event_batch',
  'public_submit_branch_feedback',
  'public_submit_ticket_feedback',
];

const emptyList = (key: string) => (row: Record<string, unknown>) => {
  const list = (row[key] as unknown[] | null) ?? [];
  return list.length === 0 ? null : `offenders: ${JSON.stringify(list)}`;
};

const CHECKS: Check[] = [
  {
    name: 'private.is_aal_sufficient() is SECURITY DEFINER, owned by postgres (BYPASSRLS), empty search_path',
    sql: `
      select p.prosecdef as secdef, r.rolname as owner,
             (r.rolbypassrls or r.rolsuper) as bypass,
             coalesce(p.proconfig, '{}') && array['search_path=""', 'search_path=']::text[] as pinned
      from pg_catalog.pg_proc p join pg_catalog.pg_roles r on r.oid = p.proowner
      where p.oid = 'private.is_aal_sufficient()'::regprocedure`,
    verify: (r) =>
      r.secdef === true && r.owner === 'postgres' && r.bypass === true && r.pinned === true
        ? null
        : JSON.stringify(r),
  },
  {
    // The read-only role (supabase_read_only_user) has no EXECUTE on private.is_aal_sufficient(),
    // so its fail-closed behaviour is proven by the local suite; here we verify the deployed
    // definition still contains every fail-closed predicate.
    name: 'is_aal_sufficient() definition keeps every fail-closed predicate (behaviour proven locally)',
    sql: `
      select
        d like '%coalesce(%' and d like '%false%' as coalesces_to_false,
        d like '%auth.uid()) is not null%' as requires_uid,
        d like '%->> ''role'') = ''authenticated''%' as requires_authenticated_role,
        d like '%->> ''aal'') in (''aal1'', ''aal2'')%' as requires_aal1_or_aal2,
        d like '%email_confirmed_at is not null%' as requires_confirmed,
        d like '%deleted_at is null%' as rejects_deleted,
        d like '%banned_until is null or%' as rejects_banned,
        d like '%is_active = true%' as requires_active_profile
      from (
        select lower(regexp_replace(p.prosrc, '\\s+', ' ', 'g')) as d
        from pg_catalog.pg_proc p
        where p.oid = 'private.is_aal_sufficient()'::regprocedure
      ) f`,
    verify: (r) =>
      Object.keys(r).length > 0 && Object.values(r).every((v) => v === true) ? null : JSON.stringify(r),
  },
  {
    name: 'Table privileges: anon has no access; authenticated read-only on core tables',
    sql: `
      select
        not has_table_privilege('anon', 'public.branches', 'SELECT') as anon_no_branches,
        not has_table_privilege('anon', 'public.profiles', 'SELECT') as anon_no_profiles,
        not has_table_privilege('anon', 'public.audit_logs', 'SELECT') as anon_no_audit,
        has_table_privilege('authenticated', 'public.branches', 'SELECT') as auth_reads_branches,
        not has_table_privilege('authenticated', 'public.branches', 'INSERT') as auth_no_insert,
        not has_table_privilege('authenticated', 'public.branches', 'UPDATE') as auth_no_update,
        not has_table_privilege('authenticated', 'public.branches', 'DELETE') as auth_no_delete,
        not has_table_privilege('authenticated', 'public.global_user_roles', 'INSERT') as auth_no_role_insert`,
    verify: (r) => (Object.values(r).every((v) => v === true) ? null : JSON.stringify(r)),
  },
  {
    name: 'RLS is enabled AND forced on every public table',
    sql: `
      select coalesce(jsonb_agg(c.relname order by c.relname), '[]'::jsonb) as offenders
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and (not c.relrowsecurity or not c.relforcerowsecurity)`,
    verify: emptyList('offenders'),
  },
  {
    name: 'anon / PUBLIC hold zero table privileges in schema public',
    sql: `
      select coalesce(jsonb_agg(distinct table_name || ':' || privilege_type), '[]'::jsonb) as offenders
      from information_schema.role_table_grants
      where grantee in ('anon', 'PUBLIC') and table_schema = 'public'`,
    verify: emptyList('offenders'),
  },
  {
    name: 'authenticated holds no INSERT/UPDATE/DELETE/TRUNCATE on any public table',
    sql: `
      select coalesce(jsonb_agg(distinct table_name || ':' || privilege_type), '[]'::jsonb) as offenders
      from information_schema.role_table_grants
      where grantee = 'authenticated' and table_schema = 'public'
        and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')`,
    verify: emptyList('offenders'),
  },
  {
    name: 'Every SECURITY DEFINER function in public/private is owned by postgres and pins search_path (platform event triggers may pin pg_catalog)',
    sql: `
      select coalesce(jsonb_agg(n.nspname || '.' || p.proname order by 1), '[]'::jsonb) as offenders
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_roles r on r.oid = p.proowner
      where n.nspname in ('public', 'private') and p.prosecdef
        and (
          r.rolname <> 'postgres'
          or (p.prorettype = 'event_trigger'::regtype
              and not coalesce(p.proconfig, '{}') && array['search_path=""', 'search_path=', 'search_path=pg_catalog']::text[])
          or (p.prorettype <> 'event_trigger'::regtype
              and not coalesce(p.proconfig, '{}') && array['search_path=""', 'search_path=']::text[])
        )`,
    verify: emptyList('offenders'),
  },
  {
    name: 'anon cannot EXECUTE any directly-callable SECURITY DEFINER function in public/private',
    sql: `
      select coalesce(jsonb_agg(n.nspname || '.' || p.proname order by 1), '[]'::jsonb) as offenders
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'private') and p.prosecdef
        and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
        and has_function_privilege('anon', p.oid, 'EXECUTE')`,
    verify: emptyList('offenders'),
  },
  {
    name: 'Deployed branch/public service RPCs are service_role-only',
    sql: `
      select
        coalesce(jsonb_agg(distinct p.proname), '[]'::jsonb) as present,
        coalesce(jsonb_agg(distinct p.proname) filter (
          where has_function_privilege('anon', p.oid, 'EXECUTE')
             or has_function_privilege('authenticated', p.oid, 'EXECUTE')
             or not has_function_privilege('service_role', p.oid, 'EXECUTE')
        ), '[]'::jsonb) as offenders
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = any (array[${SERVICE_RPCS.map((n) => `'${n}'`).join(', ')}])`,
    verify: emptyList('offenders'),
  },
  {
    name: 'anon has no USAGE on schema private',
    sql: `select has_schema_privilege('anon', 'private', 'USAGE') as anon_usage`,
    verify: (r) => (r.anon_usage === false ? null : JSON.stringify(r)),
  },
  {
    name: 'audit_logs append-only trigger is present and enabled',
    sql: `
      select count(*) filter (where t.tgenabled <> 'D') as enabled_row_triggers
      from pg_trigger t
      where t.tgrelid = 'public.audit_logs'::regclass and not t.tgisinternal
        and (t.tgtype & 1) = 1
        and (t.tgtype & (8 | 16)) <> 0`,
    verify: (r) => (Number(r.enabled_row_triggers) >= 1 ? null : JSON.stringify(r)),
  },
  {
    name: '[info] Roles holding TRUNCATE on audit_logs (row trigger does not cover TRUNCATE)',
    sql: `
      select coalesce(jsonb_agg(r.rolname order by r.rolname), '[]'::jsonb) as roles
      from pg_roles r
      where r.rolname in ('anon', 'authenticated', 'service_role')
        and has_table_privilege(r.oid, 'public.audit_logs', 'TRUNCATE')`,
    verify: (r) => {
      const roles = (r.roles as string[] | null) ?? [];
      return roles.some((x) => x === 'anon' || x === 'authenticated')
        ? `client role can TRUNCATE: ${JSON.stringify(roles)}`
        : null;
    },
  },
  {
    name: 'Migration drift: every repository migration is recorded as applied',
    sql: `select coalesce(jsonb_agg(version order by version), '[]'::jsonb) as applied from supabase_migrations.schema_migrations`,
    verify: (r) => {
      const applied = new Set(((r.applied as string[] | null) ?? []).map(String));
      const missing = REPO_MIGRATION_VERSIONS.filter((v) => !applied.has(v));
      return missing.length === 0 ? null : `${missing.length} not applied: ${missing.join(', ')}`;
    },
  },
];

function runReadOnlyQuery(sql: string, workDir: string): Record<string, unknown> {
  if (FORBIDDEN_SQL.test(sql.replace(/'[^']*'/g, "''"))) {
    throw new Error('Refusing to send a non-SELECT statement to production.');
  }
  const file = join(workDir, `q_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
  writeFileSync(file, `${sql.trim()};\n`, 'utf8');
  // Fixed command; the only interpolated value is our own temp-file path (quoted).
  const stdout = execSync(`npx supabase db query --remote --read-only --output-format json -f "${file}"`, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 90_000,
  });
  const start = stdout.indexOf('{');
  if (start < 0) throw new Error(`Unexpected CLI output: ${stdout.slice(0, 300)}`);
  const parsed = JSON.parse(stdout.slice(start)) as { rows?: Record<string, unknown>[]; error?: { code?: string; message?: string } };
  if (parsed.error) throw new Error(`${parsed.error.code ?? 'Error'}: ${parsed.error.message ?? ''}`);
  return parsed.rows?.[0] ?? {};
}

async function main() {
  if (process.env.QMS_VERIFY_PROD_READONLY !== '1') {
    console.error(
      'This script queries the LINKED HOSTED project (read-only).\n' +
        'Re-run with QMS_VERIFY_PROD_READONLY=1 to confirm you intend to contact it.',
    );
    process.exit(2);
  }

  console.log('\n============================================================');
  console.log('QMS PORTAL — PRODUCTION SECURITY POSTURE (READ-ONLY)');
  console.log('============================================================\n');

  const workDir = mkdtempSync(join(tmpdir(), 'qms_prod_ro_'));
  let failed = 0;
  let errored = 0;
  try {
    for (const check of CHECKS) {
      try {
        const row = runReadOnlyQuery(check.sql, workDir);
        const problem = check.verify(row);
        if (problem) {
          failed++;
          console.log(`  ✗ FAIL: ${check.name}\n         ${problem}`);
        } else {
          console.log(`  ✓ PASS: ${check.name}${check.name.startsWith('[info]') || check.name.includes('informational') ? `  ${JSON.stringify(row)}` : ''}`);
        }
      } catch (err) {
        errored++;
        const text =
          err && typeof err === 'object' && 'stdout' in err && String((err as { stdout?: unknown }).stdout ?? '').trim()
            ? String((err as { stdout?: unknown }).stdout)
            : err instanceof Error
              ? err.message
              : String(err);
        console.log(`  ! ERROR: ${check.name}\n         ${text.replace(/\s+/g, ' ').slice(0, 400)}`);
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  console.log('\n============================================================');
  console.log(`${CHECKS.length - failed - errored} passed, ${failed} failed, ${errored} could not be checked (transport/CLI).`);
  console.log('============================================================\n');
  if (failed > 0 || errored > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
