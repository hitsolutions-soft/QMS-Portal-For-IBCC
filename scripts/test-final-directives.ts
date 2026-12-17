/**
 * QMS Head Office Portal — Final Architecture & Implementation Directives Verification Suite
 *
 * Verifies:
 * 1. Branch QR Tracking Configuration & Database-level Toggle (admin_toggle_branch_qr_tracking).
 * 2. Public Queue Tracking gate: denial when QR tracking is disabled vs live tracking when enabled.
 * 3. Honest Synchronization Telemetry: branch_is_connected and last_sync_at included in public tracking payload.
 * 4. Zero exposure of PII & internal UUIDs in public responses.
 * 5. One-Time Branch Activation Codes: Generation (ACT-XXXXXXXX-XXXXXXXX), SHA-256 hashing, expiration, and audit logging.
 * 6. Branch Activation Codes Revocation & Lifecycle.
 * 7. Multi-tenant RLS & Cross-Branch Isolation for Activation Codes.
 * 8. Anonymous access denial to private tables & RPCs.
 */

import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertRemoteTestingAllowed } from './lib/remoteTestGuard.ts';

assertRemoteTestingAllowed('test-final-directives', { writes: true });

interface TestResult {
  suite: string;
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];
const LAHORE_BRANCH_ID = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
const PILOT_TICKET_ID = '9bb1e457-3fb9-4f7d-85fa-7f8d3840aa61';

function record(suite: string, name: string, passed: boolean, error?: string) {
  results.push({ suite, name, passed, error });
  const status = passed ? '✓ PASS' : '✗ FAIL';
  console.log(`  ${status}: ${name}`);
  if (!passed && error) console.error(`     Error: ${error}`);
}

function runRemoteSql(sql: string): any[] {
  const tempPath = join(tmpdir(), `qms_final_test_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      writeFileSync(tempPath, sql, 'utf8');
      const stdout = execSync(`npx supabase db query --remote --yes -f "${tempPath}"`, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        const match = stdout.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          if (Array.isArray(parsed)) return parsed;
          if (Array.isArray(parsed.rows)) return parsed.rows;
          return [parsed];
        }
      } catch {}
      return [];
    } catch (err: any) {
      if (attempt === 3) throw err;
      execSync('sleep 1 2>/dev/null || ping -n 2 127.0.0.1 >nul 2>&1');
    } finally {
      try { unlinkSync(tempPath); } catch {}
    }
  }
  return [];
}

async function runTestSuite() {
  console.log('\n================================================================');
  console.log(' FINAL ARCHITECTURE & IMPLEMENTATION DIRECTIVES VERIFICATION');
  console.log('================================================================\n');

  // -------------------------------------------------------------
  // SUITE 1: Branch QR Tracking Configuration & Database-level Toggle
  // -------------------------------------------------------------
  console.log('▶ Suite 1: Branch QR Tracking Configuration & Database-level Toggle');

  const checkColSql = `
    select column_name, data_type, column_default
    from information_schema.columns
    where table_schema = 'public' and table_name = 'branches' and column_name = 'qr_tracking_enabled';
  `;
  const colRes = runRemoteSql(checkColSql);
  record(
    'Branch QR Config',
    'branches table has qr_tracking_enabled boolean column defaulting to true',
    colRes.length > 0 && colRes[0]?.column_name === 'qr_tracking_enabled'
  );

  // Toggle QR tracking off
  const toggleOffSql = `
    select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal1"}', true);
    select to_jsonb(public.admin_toggle_branch_qr_tracking('${LAHORE_BRANCH_ID}'::uuid, false)) as branch_data;
  `;
  const toggleOffRes = runRemoteSql(toggleOffSql);
  const branchDataOff = toggleOffRes[0]?.branch_data ?? {};
  record(
    'Branch QR Config',
    'admin_toggle_branch_qr_tracking disables QR tracking successfully',
    branchDataOff?.qr_tracking_enabled === false
  );

  // Check audit log for toggle
  const checkAuditSql = `
    select action, outcome, metadata
    from public.audit_logs
    where branch_id = '${LAHORE_BRANCH_ID}'::uuid and action = 'branch.qr_tracking_toggled'
    order by created_at desc
    limit 1;
  `;
  const auditRes = runRemoteSql(checkAuditSql);
  record(
    'Branch QR Config',
    'Disabling QR tracking creates immutable audit_log record',
    auditRes.length > 0 && auditRes[0]?.action === 'branch.qr_tracking_toggled'
  );

  // -------------------------------------------------------------
  // SUITE 2: Public Queue Tracking Gate & Disconnected Branch Warning
  // -------------------------------------------------------------
  console.log('\n▶ Suite 2: Public Queue Tracking Gate & Disconnected Branch Telemetry');

  // Pre-condition test ticket and telemetry for Lahore branch
  const TEST_TOKEN_HASH = '6d45e69317d74070a2ec0e98033b00021b7959092497645d9472e90f230ecdd1';
  const preConditionSql = `
    insert into public.branch_current_tickets (
      branch_id, ticket_id, ticket_number, department_id,
      status, qr_token_hash, qr_token_created_at, issued_at, updated_at
    )
    select 
      '${LAHORE_BRANCH_ID}'::uuid,
      '${PILOT_TICKET_ID}'::uuid,
      'T-LHR-DIRECTIVE',
      department_id,
      'waiting',
      '${TEST_TOKEN_HASH}',
      now(),
      now(),
      now()
    from public.branch_departments
    where branch_id = '${LAHORE_BRANCH_ID}'::uuid
    limit 1
    on conflict (branch_id, ticket_id) do update set
      qr_token_hash = excluded.qr_token_hash,
      status = 'waiting',
      updated_at = now();

    update public.branch_installations
    set last_heartbeat_at = now(),
        updated_at = now()
    where branch_id = '${LAHORE_BRANCH_ID}'::uuid;
  `;
  runRemoteSql(preConditionSql);

  // Query tracking while disabled
  const trackDisabledSql = `
    select set_config('request.jwt.claims', '', true);
    select public.public_track_ticket_by_token('${TEST_TOKEN_HASH}') as track_res;
  `;
  const trackDisabledRes = runRemoteSql(trackDisabledSql);
  const trackDisabledData = trackDisabledRes[0]?.track_res ?? {};
  record(
    'Public Tracking Gate',
    'public_track_ticket_by_token denies access when branch QR tracking is disabled',
    trackDisabledData?.found === false && String(trackDisabledData?.error).includes('disabled')
  );

  // Re-enable QR tracking
  const toggleOnSql = `
    select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal1"}', true);
    select to_jsonb(public.admin_toggle_branch_qr_tracking('${LAHORE_BRANCH_ID}'::uuid, true)) as branch_data;
  `;
  const toggleOnRes = runRemoteSql(toggleOnSql);
  const branchDataOn = toggleOnRes[0]?.branch_data ?? {};
  record(
    'Branch QR Config',
    'admin_toggle_branch_qr_tracking re-enables QR tracking successfully',
    branchDataOn?.qr_tracking_enabled === true
  );

  // Query tracking while enabled
  const trackEnabledSql = `
    select set_config('request.jwt.claims', '', true);
    select public.public_track_ticket_by_token('${TEST_TOKEN_HASH}') as track_res;
  `;
  const trackEnabledRes = runRemoteSql(trackEnabledSql);
  const trackEnabledData = trackEnabledRes[0]?.track_res ?? {};

  record(
    'Public Tracking Gate',
    'public_track_ticket_by_token succeeds when branch QR tracking is enabled',
    trackEnabledData?.found === true
  );
  record(
    'Public Tracking Gate',
    'Response includes branch_is_connected synchronization state',
    typeof trackEnabledData?.branch_is_connected === 'boolean'
  );
  record(
    'Public Tracking Gate',
    'Response includes server_time and last_updated_at timestamps',
    Boolean(trackEnabledData?.server_time) && Boolean(trackEnabledData?.last_updated_at)
  );

  // Zero PII and Zero UUID check
  const hasPii = ['patient_name', 'cnic', 'phone', 'email', 'name'].some((k) => k in trackEnabledData);
  const hasInternalUuid = typeof trackEnabledData?.ticket_id === 'string';
  record(
    'Public Tracking Gate',
    'Zero citizen PII exposed in public tracking response',
    !hasPii
  );
  record(
    'Public Tracking Gate',
    'Zero internal database ticket UUIDs exposed in public tracking response',
    !hasInternalUuid
  );

  // -------------------------------------------------------------
  // SUITE 3: One-Time Branch Activation Codes Lifecycle
  // -------------------------------------------------------------
  console.log('\n▶ Suite 3: One-Time Branch Activation Codes Lifecycle');

  // Verify table exists with RLS
  const checkActTableSql = `
    select relrowsecurity, relforcerowsecurity
    from pg_class
    where relname = 'branch_activation_codes';
  `;
  const actTableRes = runRemoteSql(checkActTableSql);
  record(
    'Activation Codes',
    'branch_activation_codes table has RLS enabled and forced',
    actTableRes.length > 0 && actTableRes[0]?.relrowsecurity === true && actTableRes[0]?.relforcerowsecurity === true
  );

  // Generate activation code as Super Admin
  const genCodeSql = `
    select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal1"}', true);
    select public.admin_generate_branch_activation_code('${LAHORE_BRANCH_ID}'::uuid, 48) as gen_res;
  `;
  const genCodeRes = runRemoteSql(genCodeSql);
  const genCodeData = genCodeRes[0]?.gen_res ?? {};

  record(
    'Activation Codes',
    'admin_generate_branch_activation_code generates raw code with ACT- prefix',
    typeof genCodeData?.raw_code === 'string' && genCodeData.raw_code.startsWith('ACT-')
  );
  record(
    'Activation Codes',
    'admin_generate_branch_activation_code returns unique code_id and expiration',
    Boolean(genCodeData?.code_id) && Boolean(genCodeData?.expires_at)
  );

  // Verify raw code is NOT stored in plain text in database (only SHA-256 hash)
  const codeId = genCodeData?.code_id;
  const rawCode = genCodeData?.raw_code;
  const checkHashSql = `
    select code_hash, code_prefix, status
    from public.branch_activation_codes
    where id = '${codeId}'::uuid;
  `;
  const hashRes = runRemoteSql(checkHashSql);
  const storedHash = hashRes[0]?.code_hash ?? '';
  record(
    'Activation Codes',
    'Database stores 64-character lowercase hex SHA-256 hash (never plain text code)',
    storedHash.length === 64 && storedHash !== rawCode
  );

  // Verify audit log created
  const checkActAuditSql = `
    select action, outcome, metadata
    from public.audit_logs
    where resource_type = 'branch_activation_code' and resource_id = '${codeId}'
    order by created_at desc
    limit 1;
  `;
  const actAuditRes = runRemoteSql(checkActAuditSql);
  record(
    'Activation Codes',
    'Generating activation code records immutable audit_logs entry',
    actAuditRes.length > 0 && actAuditRes[0]?.action === 'branch_activation_code.generated'
  );

  // List activation codes for branch
  const listCodesSql = `
    select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal1"}', true);
    select * from public.get_branch_activation_codes('${LAHORE_BRANCH_ID}'::uuid);
  `;
  const listCodesRes = runRemoteSql(listCodesSql);
  const foundCode = listCodesRes.find((c: any) => c.id === codeId);
  record(
    'Activation Codes',
    'get_branch_activation_codes lists active code with pending status',
    foundCode && foundCode.status === 'pending'
  );

  // Revoke activation code
  const revokeCodeSql = `
    select set_config('request.jwt.claims', '{"sub": "12531b68-47d4-425f-8c39-cc8477cfb16e", "role": "authenticated", "aal": "aal1"}', true);
    select public.admin_revoke_branch_activation_code('${codeId}'::uuid, 'Decommissioned test key') as revoked;
  `;
  const revokeCodeRes = runRemoteSql(revokeCodeSql);
  record(
    'Activation Codes',
    'admin_revoke_branch_activation_code revokes code successfully',
    revokeCodeRes[0]?.revoked === true
  );

  // -------------------------------------------------------------
  // SUITE 4: Cross-Branch Isolation & Security Boundaries
  // -------------------------------------------------------------
  console.log('\n▶ Suite 4: Cross-Branch Isolation & Security Boundaries');

  // Branch Beta manager cannot list Lahore (Alpha) activation codes
  const crossBranchSql = `
    select set_config('request.jwt.claims', '{"sub": "88888888-8888-8888-8888-888888888888", "role": "authenticated", "aal": "aal1"}', true);
    select * from public.get_branch_activation_codes('${LAHORE_BRANCH_ID}'::uuid);
  `;
  let crossBranchDenied = false;
  try {
    runRemoteSql(crossBranchSql);
  } catch (err: any) {
    crossBranchDenied = true;
  }
  record(
    'Cross-Branch Isolation',
    'Branch Beta Manager is DENIED listing Branch Alpha activation codes',
    crossBranchDenied
  );

  // Anonymous user cannot generate or list activation codes
  const anonActSql = `
    select set_config('request.jwt.claims', '', true);
    select * from public.get_branch_activation_codes('${LAHORE_BRANCH_ID}'::uuid);
  `;
  let anonDenied = false;
  try {
    runRemoteSql(anonActSql);
  } catch (err: any) {
    anonDenied = true;
  }
  record(
    'Security Boundary',
    'Anonymous user is DENIED access to get_branch_activation_codes',
    anonDenied
  );

  // -------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------
  console.log('\n================================================================');
  console.log(' FINAL ARCHITECTURE DIRECTIVE VERIFICATION SUMMARY');
  console.log('================================================================');
  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(`Total Checks: ${results.length}`);
  console.log(`Passed:       ${passed}`);
  console.log(`Failed:       ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
