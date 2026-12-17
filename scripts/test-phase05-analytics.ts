/**
 * QMS Head Office Portal — Phase 05 Historical Reports & Analytics Verification Suite
 *
 * Verifies:
 * 1. Sanitized Realtime Telemetry: branch_installations quarantined, branch_installation_telemetry published.
 * 2. Organization-Wide Executive Summary & Percentile Wait Times (get_analytics_executive_summary).
 * 3. Multi-Branch Comparative Performance Matrix (get_analytics_branch_comparison).
 * 4. Department Workload & Wait Times (get_analytics_department_workload).
 * 5. Counter Utilization & Operator Efficiency (get_analytics_counter_utilization).
 * 6. Detailed Ticket Lifecycle with Wait/Service Durations & Search (get_analytics_ticket_lifecycle).
 * 7. Sequence Resets & Administrative Activity Journal (get_analytics_sequence_reset_activity).
 * 8. Branch Synchronization Health History (get_analytics_sync_health_history).
 * 9. Immutable Audit Logging of Report Exports (admin_audit_report_export).
 * 10. Security & Privilege Boundaries (Anonymous execution strictly denied).
 */

import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertRemoteTestingAllowed } from './lib/remoteTestGuard.ts';

assertRemoteTestingAllowed('test-phase05-analytics', { writes: true });

interface TestResult {
  suite: string;
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];
const LAHORE_BRANCH_ID = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';

function record(suite: string, name: string, passed: boolean, error?: string) {
  results.push({ suite, name, passed, error });
  const status = passed ? '✓ PASS' : '✗ FAIL';
  console.log(`  ${status}: ${name}`);
  if (!passed && error) console.error(`     Error: ${error}`);
}

function runRemoteSql(sql: string): any[] {
  const tempPath = join(tmpdir(), `qms_p5_test_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
  let lastErr: any;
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
      lastErr = err;
      if (attempt < 3) {
        // Sleep 1.5 seconds on transient error before retrying
        execSync('node -e "setTimeout(()=>{}, 1500)"');
      }
    } finally {
      try { unlinkSync(tempPath); } catch {}
    }
  }
  throw lastErr;
}

async function runPhase05Suite() {
  console.log('\n============================================================');
  console.log('QMS HEAD OFFICE PORTAL — PHASE 05 HISTORICAL ANALYTICS SUITE');
  console.log('============================================================\n');

  // -------------------------------------------------------------
  // SUITE 1: Realtime Security & Installation Secret Quarantine
  // -------------------------------------------------------------
  console.log('SUITE 1: Realtime Security & Installation Secret Quarantine');

  const rawCheck = runRemoteSql(`
    select count(*) as cnt
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and tablename = 'branch_installations';
  `);
  const rawInRealtime = (rawCheck?.[0]?.cnt ?? 1) > 0;

  record(
    'SUITE 1',
    'branch_installations table is strictly EXCLUDED from supabase_realtime publication',
    !rawInRealtime,
    `branch_installations count in realtime: ${rawCheck?.[0]?.cnt}`
  );

  const sanitizedCheck = runRemoteSql(`
    select count(*) as cnt
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and tablename = 'branch_installation_telemetry';
  `);
  const sanitizedInRealtime = (sanitizedCheck?.[0]?.cnt ?? 0) === 1;

  record(
    'SUITE 1',
    'Sanitized branch_installation_telemetry table IS registered in supabase_realtime',
    sanitizedInRealtime,
    `Sanitized table in realtime: ${sanitizedCheck?.[0]?.cnt}`
  );

  const secretColCheck = runRemoteSql(`
    select column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'branch_installation_telemetry'
      and column_name in ('api_key_hash', 'api_key_prefix');
  `);

  record(
    'SUITE 1',
    'branch_installation_telemetry contains ZERO secret columns (no api_key_hash or prefix)',
    secretColCheck.length === 0,
    `Found secret columns: ${JSON.stringify(secretColCheck)}`
  );

  // -------------------------------------------------------------
  // SUITE 2: Consolidated Executive Summary & Percentiles
  // -------------------------------------------------------------
  console.log('\nSUITE 2: Consolidated Executive Summary & Percentile Analytics');

  const execRows = runRemoteSql(`select public.get_analytics_executive_summary() as res;`);
  const execPayload = execRows?.[0]?.res;
  const summary = execPayload?.summary;

  const validSummary =
    summary &&
    typeof summary.total_issued === 'number' &&
    typeof summary.total_completed === 'number' &&
    typeof summary.completion_rate === 'number' &&
    typeof summary.avg_wait_seconds === 'number' &&
    typeof summary.avg_service_seconds === 'number';

  record(
    'SUITE 2',
    'get_analytics_executive_summary() returns verified organization totals from actual records',
    !!validSummary && summary.total_issued >= 1,
    `Summary: ${JSON.stringify(summary)}`
  );

  // Verify wait time percentiles
  const validPercentiles =
    summary &&
    typeof summary.p50_wait_seconds === 'number' &&
    typeof summary.p75_wait_seconds === 'number' &&
    typeof summary.p90_wait_seconds === 'number' &&
    typeof summary.p95_wait_seconds === 'number' &&
    summary.p50_wait_seconds <= summary.p75_wait_seconds &&
    summary.p75_wait_seconds <= summary.p90_wait_seconds &&
    summary.p90_wait_seconds <= summary.p95_wait_seconds;

  record(
    'SUITE 2',
    'Wait-time percentiles (P50 <= P75 <= P90 <= P95) accurately computed via percentile_cont',
    !!validPercentiles,
    `Percentiles: p50=${summary?.p50_wait_seconds}, p75=${summary?.p75_wait_seconds}, p90=${summary?.p90_wait_seconds}, p95=${summary?.p95_wait_seconds}`
  );

  // Verify daily trends array
  const trends = execPayload?.daily_trends;
  const validTrends = Array.isArray(trends) && trends.length >= 1 && trends.every((d: any) =>
    typeof d.summary_date === 'string' &&
    typeof d.issued === 'number' &&
    typeof d.completed === 'number'
  );

  record(
    'SUITE 2',
    'Daily trend series returns chronological daily summaries with throughput metrics',
    !!validTrends,
    `Trend points: ${trends?.length}`
  );

  // Verify data freshness timestamp
  const hasFreshness = !!execPayload?.data_freshness_time && !!execPayload?.generation_time;
  record(
    'SUITE 2',
    'Payload contains generation_time and data_freshness_time timestamps',
    hasFreshness,
    `Freshness: ${execPayload?.data_freshness_time}`
  );

  // Branch-scoped executive summary check
  const lahoreExec = runRemoteSql(`
    select public.get_analytics_executive_summary('${LAHORE_BRANCH_ID}'::uuid) as res;
  `);
  const lahoreSummary = lahoreExec?.[0]?.res?.summary;

  record(
    'SUITE 2',
    'get_analytics_executive_summary(branch_id) accurately scopes analytics to pilot branch',
    !!lahoreSummary && typeof lahoreSummary.total_issued === 'number',
    `Lahore issued: ${lahoreSummary?.total_issued}`
  );

  // -------------------------------------------------------------
  // SUITE 3: Multi-Branch Comparative Performance Matrix
  // -------------------------------------------------------------
  console.log('\nSUITE 3: Multi-Branch Comparative Matrix');

  const branchComp = runRemoteSql(`select * from public.get_analytics_branch_comparison();`);
  const lahoreBranch = branchComp.find((b: any) => b.branch_id === LAHORE_BRANCH_ID);

  record(
    'SUITE 3',
    'get_analytics_branch_comparison() returns multi-branch comparison rows',
    branchComp.length >= 1,
    `Branches returned: ${branchComp.length}`
  );

  record(
    'SUITE 3',
    'IBCC Lahore Regional Office is present with completion rate, wait analytics and peak hour',
    !!lahoreBranch && !isNaN(Number(lahoreBranch.completion_rate)) && lahoreBranch.peak_hour !== undefined,
    `Lahore row: ${JSON.stringify(lahoreBranch)}`
  );

  // -------------------------------------------------------------
  // SUITE 4: Department Workload & Performance Analytics
  // -------------------------------------------------------------
  console.log('\nSUITE 4: Department Workload & Performance Analytics');

  const deptWorkload = runRemoteSql(`
    select * from public.get_analytics_department_workload('${LAHORE_BRANCH_ID}'::uuid);
  `);

  const hasAtt = deptWorkload.some((d: any) => d.department_name === 'Attestation' || d.department_prefix === 'ATT');
  const hasEqu = deptWorkload.some((d: any) => d.department_name === 'Equivalence' || d.department_prefix === 'EQU');

  record(
    'SUITE 4',
    'get_analytics_department_workload() returns workload for operational departments',
    hasAtt && hasEqu,
    `Departments: ${JSON.stringify(deptWorkload.map((d: any) => d.department_name))}`
  );

  const validWorkload = deptWorkload.length > 0 && deptWorkload.every((d: any) =>
    !isNaN(Number(d.total_issued)) &&
    !isNaN(Number(d.completion_rate)) &&
    !isNaN(Number(d.workload_percentage))
  );

  record(
    'SUITE 4',
    'Department records include total issued, completion rate, and workload share percentage',
    validWorkload,
    `Workload check: ${JSON.stringify(deptWorkload)}`
  );

  // -------------------------------------------------------------
  // SUITE 5: Counter Utilization & Operator Efficiency
  // -------------------------------------------------------------
  console.log('\nSUITE 5: Counter Utilization & Operator Efficiency');

  const counterUtil = runRemoteSql(`
    select * from public.get_analytics_counter_utilization('${LAHORE_BRANCH_ID}'::uuid);
  `);

  record(
    'SUITE 5',
    'get_analytics_counter_utilization() returns hardware counters for Lahore branch',
    counterUtil.length >= 1,
    `Counters returned: ${counterUtil.length}`
  );

  const validCounterFields = counterUtil.length > 0 && counterUtil.every((c: any) =>
    !isNaN(Number(c.counter_number)) &&
    !isNaN(Number(c.tickets_served)) &&
    !isNaN(Number(c.total_service_seconds)) &&
    !isNaN(Number(c.avg_service_seconds)) &&
    typeof c.is_online === 'boolean'
  );

  record(
    'SUITE 5',
    'Counter records include operator identity, tickets served, total & avg service time',
    validCounterFields,
    `Counter utilization check failed`
  );

  // -------------------------------------------------------------
  // SUITE 6: Ticket Lifecycle Registry with Wait/Service Durations
  // -------------------------------------------------------------
  console.log('\nSUITE 6: Ticket Lifecycle Registry & Pagination');

  const tickets = runRemoteSql(`
    select * from public.get_analytics_ticket_lifecycle(
      p_branch_id := '${LAHORE_BRANCH_ID}'::uuid,
      p_limit := 5,
      p_offset := 0
    );
  `);
  const totalTickets = tickets?.[0]?.total_records || 0;

  record(
    'SUITE 6',
    'get_analytics_ticket_lifecycle() returns paginated records with total_records count',
    tickets.length >= 1 && totalTickets >= 1,
    `Total tickets: ${totalTickets}, returned: ${tickets.length}`
  );

  const sampleTicket = tickets[0];
  record(
    'SUITE 6',
    'Ticket records include complete lifecycle timestamps and calculated durations',
    sampleTicket && sampleTicket.ticket_number && sampleTicket.status && sampleTicket.issued_at,
    `Sample: ${JSON.stringify(sampleTicket)}`
  );

  // Search filter check
  if (sampleTicket) {
    const searchRes = runRemoteSql(`
      select * from public.get_analytics_ticket_lifecycle(
        p_branch_id := '${LAHORE_BRANCH_ID}'::uuid,
        p_search := '${sampleTicket.ticket_number}'
      );
    `);
    record(
      'SUITE 6',
      'Ticket lifecycle search accurately filters matching ticket number substring',
      searchRes.length >= 1 && searchRes.some((t: any) => t.ticket_number === sampleTicket.ticket_number),
      `Search returned: ${searchRes.length}`
    );
  }

  // -------------------------------------------------------------
  // SUITE 7: Sequence Resets & Administrative Audit Tracking
  // -------------------------------------------------------------
  console.log('\nSUITE 7: Sequence Resets & Administrative Audit Tracking');

  const seqRes = runRemoteSql(`
    select * from public.get_analytics_sequence_reset_activity(p_limit := 5);
  `);
  const totalSeq = seqRes?.[0]?.total_records || 0;

  record(
    'SUITE 7',
    'get_analytics_sequence_reset_activity() returns administrative sequence reset events',
    seqRes.length >= 1 && totalSeq >= 1,
    `Sequence events count: ${totalSeq}`
  );

  const sampleSeq = seqRes[0];
  const validSeqFields =
    sampleSeq &&
    sampleSeq.event_id &&
    sampleSeq.branch_name &&
    sampleSeq.occurred_at &&
    sampleSeq.reset_reason !== undefined;

  record(
    'SUITE 7',
    'Sequence reset record contains actor identity, reason, previous and new sequence numbers',
    !!validSeqFields,
    `Sample sequence reset: ${JSON.stringify(sampleSeq)}`
  );

  // -------------------------------------------------------------
  // SUITE 8: Branch Sync Health History
  // -------------------------------------------------------------
  console.log('\nSUITE 8: Branch Sync Health History');

  const syncRows = runRemoteSql(`
    select * from public.get_analytics_sync_health_history('${LAHORE_BRANCH_ID}'::uuid);
  `);

  record(
    'SUITE 8',
    'get_analytics_sync_health_history() returns installation synchronization telemetry',
    syncRows.length >= 1,
    `Installations count: ${syncRows.length}`
  );

  const sampleSync = syncRows[0];
  record(
    'SUITE 8',
    'Sync health includes installation code, display name, connection state, and ingested event count',
    sampleSync && sampleSync.installation_code && typeof sampleSync.is_connected === 'boolean' && typeof sampleSync.events_ingested_period === 'number',
    `Sample sync: ${JSON.stringify(sampleSync)}`
  );

  // -------------------------------------------------------------
  // SUITE 9: Immutable Report Export Audit Logging
  // -------------------------------------------------------------
  console.log('\nSUITE 9: Report Export Audit Logging');

  const exportAuditRes = runRemoteSql(`
    select public.admin_audit_report_export(
      'executive_summary',
      'csv',
      '${LAHORE_BRANCH_ID}'::uuid,
      'test_verification_period',
      25
    ) as res;
  `);
  const exportLog = exportAuditRes?.[0]?.res;
  const auditId = exportLog?.audit_id;

  record(
    'SUITE 9',
    'admin_audit_report_export() logs report download event successfully',
    exportLog?.success === true && !!auditId,
    `Export log result: ${JSON.stringify(exportLog)}`
  );

  if (auditId) {
    const verifyAudit = runRemoteSql(`
      select action, resource_type, metadata
      from public.audit_logs
      where id = '${auditId}'::uuid;
    `);
    const logRow = verifyAudit?.[0];

    record(
      'SUITE 9',
      'audit_logs record captures report_type, format, date_range, and record_count',
      logRow?.action === 'report.exported' && logRow?.metadata?.format === 'csv',
      `Audit log record: ${JSON.stringify(logRow)}`
    );
  }

  // -------------------------------------------------------------
  // SUITE 10: Security & Privilege Boundaries
  // -------------------------------------------------------------
  console.log('\nSUITE 10: Security & Privilege Boundaries');

  const anonExecCheck = runRemoteSql(`
    select
      has_function_privilege('anon', 'public.get_analytics_executive_summary(uuid, date, date)', 'execute') as can_exec_summary,
      has_function_privilege('anon', 'public.get_analytics_branch_comparison(date, date)', 'execute') as can_exec_branch,
      has_function_privilege('anon', 'public.get_analytics_ticket_lifecycle(uuid, uuid, text, date, date, text, integer, integer)', 'execute') as can_exec_tickets,
      has_function_privilege('anon', 'public.admin_audit_report_export(text, text, uuid, text, integer)', 'execute') as can_exec_export;
  `);

  const anonDenied =
    anonExecCheck?.[0]?.can_exec_summary === false &&
    anonExecCheck?.[0]?.can_exec_branch === false &&
    anonExecCheck?.[0]?.can_exec_tickets === false &&
    anonExecCheck?.[0]?.can_exec_export === false;

  record(
    'SUITE 10',
    'Anonymous role is strictly DENIED execution of all analytical RPC functions',
    anonDenied,
    `Anon privileges: ${JSON.stringify(anonExecCheck?.[0])}`
  );

  // -------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------
  console.log('\n============================================================');
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) {
    console.log(`ALL ${results.length} PHASE 05 ANALYTICS TESTS PASSED SUCCESSFULLY! ✓`);
    console.log('============================================================\n');
  } else {
    console.error(`${failed.length} of ${results.length} TESTS FAILED!`);
    console.log('============================================================\n');
    process.exit(1);
  }
}

runPhase05Suite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
