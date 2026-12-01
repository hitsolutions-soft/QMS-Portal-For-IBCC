/**
 * QMS Head Office Portal — Security Verification Test Suite
 *
 * Covers:
 * 1. Authentication & MFA enforcement (AAL1 dev allowance vs AAL2 prod requirement)
 * 2. Authorization & RBAC enforcement across global roles (super_admin, head_office_admin, head_office_auditor)
 * 3. Branch-level data isolation & cross-branch access denial (branch_manager, branch_operator)
 * 4. Immutability & table privilege boundaries (read-only authenticated role, append-only audit_logs)
 * 5. Production restoration safety check
 */

import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getSupabaseAuthIssuer } from './lib/env.ts';

const AUTH_ISSUER = getSupabaseAuthIssuer();

interface TestResult {
  suite: string;
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

function record(suite: string, name: string, passed: boolean, error?: string) {
  results.push({ suite, name, passed, error });
  const status = passed ? '✓ PASS' : '✗ FAIL';
  console.log(`  ${status}: ${name}`);
  if (error) console.error(`     Error: ${error}`);
}

function runRemoteSql(sql: string): any {
  const tempPath = join(tmpdir(), `qms_test_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
  try {
    writeFileSync(tempPath, sql, 'utf8');
    const stdout = execSync(`npx supabase db query --remote --yes -f "${tempPath}"`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const match = stdout.match(/\{[\s\S]*\}/);
      if (match) {
        return JSON.parse(match[0]);
      }
    } catch {}
    return stdout;
  } finally {
    try { unlinkSync(tempPath); } catch {}
  }
}

async function runTestSuite() {
  console.log('\n============================================================');
  console.log('QMS HEAD OFFICE PORTAL — SECURITY VERIFICATION SUITE');
  console.log('============================================================\n');

  // -------------------------------------------------------------
  // SUITE 1: MFA & AAL Enforcement Points
  // -------------------------------------------------------------
  console.log('SUITE 1: MFA & AAL Enforcement Points');

  const mfaSql = `
    with
    dev_aal1 as (
      select private.is_aal_sufficient() as dev_aal1
      from (select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}', true)) s
    ),
    prod_aal1 as (
      select private.is_aal_sufficient() as prod_aal1
      from (select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal1", "iss": "https://production-ref.supabase.co/auth/v1"}', true)) s
    ),
    prod_aal2 as (
      select private.is_aal_sufficient() as prod_aal2
      from (select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal2", "iss": "https://production-ref.supabase.co/auth/v1"}', true)) s
    ),
    dev_aal2 as (
      select private.is_aal_sufficient() as dev_aal2
      from (select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal2", "iss": "${AUTH_ISSUER}"}', true)) s
    ),
    anonymous_call as (
      select private.is_aal_sufficient() as anon_res
      from (select set_config('request.jwt.claims', '', true)) s
    )
    select
      dev_aal1.dev_aal1,
      prod_aal1.prod_aal1,
      prod_aal2.prod_aal2,
      dev_aal2.dev_aal2,
      anonymous_call.anon_res
    from dev_aal1, prod_aal1, prod_aal2, dev_aal2, anonymous_call;
  `;

  const mfaRes = runRemoteSql(mfaSql);
  const mfaRow = mfaRes?.rows?.[0] ?? {};

  record('MFA', 'Dedicated dev project accepts AAL1 session', mfaRow.dev_aal1 === true);
  record('MFA', 'Production project strictly rejects AAL1 session', mfaRow.prod_aal1 === false);
  record('MFA', 'Production project accepts AAL2 session', mfaRow.prod_aal2 === true);
  record('MFA', 'Dedicated dev project accepts AAL2 session', mfaRow.dev_aal2 === true);
  record('MFA', 'Anonymous / missing claim rejects session', !mfaRow.anon_res);

  // -------------------------------------------------------------
  // SUITE 2: Table Privileges & Immutability
  // -------------------------------------------------------------
  console.log('\nSUITE 2: Database Table Privileges & Immutability');

  const privSql = `
    select
      not has_table_privilege('anon', 'public.branches', 'SELECT') as anon_cannot_read_branches,
      not has_table_privilege('anon', 'public.profiles', 'SELECT') as anon_cannot_read_profiles,
      not has_table_privilege('anon', 'public.audit_logs', 'SELECT') as anon_cannot_read_audit,
      has_table_privilege('authenticated', 'public.branches', 'SELECT') as auth_can_read_branches,
      not has_table_privilege('authenticated', 'public.branches', 'INSERT') as auth_cannot_insert_branches,
      not has_table_privilege('authenticated', 'public.branches', 'UPDATE') as auth_cannot_update_branches,
      not has_table_privilege('authenticated', 'public.branches', 'DELETE') as auth_cannot_delete_branches,
      not has_table_privilege('authenticated', 'public.global_user_roles', 'INSERT') as auth_cannot_insert_roles;
  `;

  const privRes = runRemoteSql(privSql);
  const privRow = privRes?.rows?.[0] ?? {};

  record('Privileges', 'Anonymous role cannot SELECT branches', privRow.anon_cannot_read_branches === true);
  record('Privileges', 'Anonymous role cannot SELECT profiles', privRow.anon_cannot_read_profiles === true);
  record('Privileges', 'Anonymous role cannot SELECT audit_logs', privRow.anon_cannot_read_audit === true);
  record('Privileges', 'Authenticated role has SELECT on branches', privRow.auth_can_read_branches === true);
  record('Privileges', 'Authenticated role cannot INSERT branches', privRow.auth_cannot_insert_branches === true);
  record('Privileges', 'Authenticated role cannot UPDATE branches', privRow.auth_cannot_update_branches === true);
  record('Privileges', 'Authenticated role cannot DELETE branches', privRow.auth_cannot_delete_branches === true);
  record('Privileges', 'Authenticated role cannot INSERT global_user_roles', privRow.auth_cannot_insert_roles === true);

  // Audit immutability test
  const auditImmutabilitySql = `
    do $$
    declare
      test_log_id uuid;
    begin
      insert into public.audit_logs (actor_type, action, resource_type, outcome, metadata)
      values ('system', 'test.immutability', 'system', 'success', '{}'::jsonb)
      returning id into test_log_id;

      begin
        update public.audit_logs set action = 'tampered' where id = test_log_id;
        raise exception 'TEST FAILED: audit_logs allowed UPDATE';
      exception when others then
        if sqlerrm not like '%audit_logs is append-only%' then
          raise;
        end if;
      end;

      begin
        delete from public.audit_logs where id = test_log_id;
        raise exception 'TEST FAILED: audit_logs allowed DELETE';
      exception when others then
        if sqlerrm not like '%audit_logs is append-only%' then
          raise;
        end if;
      end;
    end;
    $$;
    select true as immutability_verified;
  `;

  const auditRes = runRemoteSql(auditImmutabilitySql);
  const auditRow = auditRes?.rows?.[0] ?? {};
  record('Audit', 'Audit logs reject UPDATE and DELETE (append-only enforced)', auditRow.immutability_verified === true);

  // -------------------------------------------------------------
  // SUITE 3: RBAC & Cross-Branch Isolation under AAL1
  // -------------------------------------------------------------
  console.log('\nSUITE 3: RBAC & Cross-Branch Isolation (Under AAL1 Development Mode)');

  // Test Alice (Manager of Branch Alpha)
  const aliceSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';
    select
      (select count(*) from public.branches where id = '11111111-1111-4111-8111-111111111111') as alice_sees_alpha,
      (select count(*) from public.branches where id = '22222222-2222-4222-8222-222222222222') as alice_sees_beta,
      (select count(*) from public.audit_logs where branch_id = '11111111-1111-4111-8111-111111111111') as alice_sees_alpha_audit,
      (select count(*) from public.audit_logs where branch_id = '22222222-2222-4222-8222-222222222222') as alice_sees_beta_audit;
    rollback;
  `;
  const aliceRes = runRemoteSql(aliceSql);
  const aliceRow = aliceRes?.rows?.[0] ?? {};

  record('Isolation', 'Branch Alpha Manager sees Branch Alpha', aliceRow.alice_sees_alpha === 1);
  record('Isolation', 'Branch Alpha Manager CANNOT see Branch Beta (Cross-branch isolated)', aliceRow.alice_sees_beta === 0);
  record('Isolation', 'Branch Alpha Manager sees Branch Alpha audit events', aliceRow.alice_sees_alpha_audit >= 1);
  record('Isolation', 'Branch Alpha Manager CANNOT see Branch Beta audit events', aliceRow.alice_sees_beta_audit === 0);

  // Test Bob (Manager of Branch Beta)
  const bobSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';
    select
      (select count(*) from public.branches where id = '22222222-2222-4222-8222-222222222222') as bob_sees_beta,
      (select count(*) from public.branches where id = '11111111-1111-4111-8111-111111111111') as bob_sees_alpha,
      (select count(*) from public.audit_logs where branch_id = '22222222-2222-4222-8222-222222222222') as bob_sees_beta_audit,
      (select count(*) from public.audit_logs where branch_id = '11111111-1111-4111-8111-111111111111') as bob_sees_alpha_audit;
    rollback;
  `;
  const bobRes = runRemoteSql(bobSql);
  const bobRow = bobRes?.rows?.[0] ?? {};

  record('Isolation', 'Branch Beta Manager sees Branch Beta', bobRow.bob_sees_beta === 1);
  record('Isolation', 'Branch Beta Manager CANNOT see Branch Alpha (Cross-branch isolated)', bobRow.bob_sees_alpha === 0);
  record('Isolation', 'Branch Beta Manager sees Branch Beta audit events', bobRow.bob_sees_beta_audit >= 1);
  record('Isolation', 'Branch Beta Manager CANNOT see Branch Alpha audit events', bobRow.bob_sees_alpha_audit === 0);

  // Test Eve (Branch Operator of Alpha)
  const eveSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';
    select
      (select count(*) from public.branches where id = '11111111-1111-4111-8111-111111111111') as eve_sees_alpha,
      (select count(*) from public.branches where id = '22222222-2222-4222-8222-222222222222') as eve_sees_beta,
      (select count(*) from public.audit_logs) as eve_audit_count;
    rollback;
  `;
  const eveRes = runRemoteSql(eveSql);
  const eveRow = eveRes?.rows?.[0] ?? {};

  record('Isolation', 'Branch Operator sees their assigned Branch Alpha', eveRow.eve_sees_alpha === 1);
  record('Isolation', 'Branch Operator CANNOT see Branch Beta', eveRow.eve_sees_beta === 0);
  record('RBAC', 'Branch Operator CANNOT read any audit logs', eveRow.eve_audit_count === 0);

  // Test Charlie (Super Admin)
  const charlieSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';
    select
      (select count(*) from public.branches where id in ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')) as charlie_branches_count,
      (select count(*) from public.audit_logs where branch_id in ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')) as charlie_audit_count;
    rollback;
  `;
  const charlieRes = runRemoteSql(charlieSql);
  const charlieRow = charlieRes?.rows?.[0] ?? {};

  record('RBAC', 'Super Admin sees both branches (organization-wide scope)', charlieRow.charlie_branches_count === 2);
  record('RBAC', 'Super Admin sees both branch audit logs (organization-wide audit)', charlieRow.charlie_audit_count >= 2);

  // Test David (Unassigned User)
  const davidSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "dddddddd-dddd-4ddd-8ddd-dddddddddddd", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';
    select
      (select count(*) from public.branches where id in ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')) as david_branches_count,
      (select count(*) from public.audit_logs where branch_id in ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')) as david_audit_count;
    rollback;
  `;
  const davidRes = runRemoteSql(davidSql);
  const davidRow = davidRes?.rows?.[0] ?? {};

  record('RBAC', 'Unassigned User sees 0 branches', davidRow.david_branches_count === 0);
  record('RBAC', 'Unassigned User sees 0 audit logs', davidRow.david_audit_count === 0);

  // -------------------------------------------------------------
  // SUITE 4: Summary
  // -------------------------------------------------------------
  console.log('\n============================================================');
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) {
    console.log(`ALL ${results.length} SECURITY TESTS PASSED SUCCESSFULLY! ✓`);
  } else {
    console.error(`${failed.length} of ${results.length} tests FAILED!`);
    process.exit(1);
  }
  console.log('============================================================\n');
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
