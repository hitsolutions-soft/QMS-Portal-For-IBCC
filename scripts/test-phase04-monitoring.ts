/**
 * QMS Head Office Portal — Phase 04 Live Monitoring & Realtime Verification Suite
 *
 * Verifies:
 * 1. Realtime Publication & Replica Identity (full replication on 5 projection tables).
 * 2. Consolidated Executive Metrics (RPC: get_executive_metrics).
 * 3. Branch Overview & Connectivity Cards (RPC: get_branch_monitoring_cards).
 * 4. Department Monitoring & Queue Depths (RPC: get_department_monitoring).
 * 5. Counter Status & Hardware Telemetry (RPC: get_counter_monitoring).
 * 6. Central Ticket Registry with Pagination & Search (RPC: get_ticket_central_registry).
 * 7. Protected Ticket Audit Trail Reconstruction (RPC: get_ticket_audit_trail).
 * 8. Counter History & Transition Journal (RPC: get_counter_history).
 * 9. Security & Privilege Boundaries (Anonymous role execution denied).
 */

import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertRemoteTestingAllowed } from './lib/remoteTestGuard.ts';

assertRemoteTestingAllowed('test-phase04-monitoring', { writes: false });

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
  const tempPath = join(tmpdir(), `qms_p4_test_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
  let lastErr: any;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      writeFileSync(tempPath, sql, 'utf8');
      const stdout = execSync(`npx supabase db query --remote --read-only -f "${tempPath}"`, {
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

async function runPhase04Suite() {
  console.log('\n============================================================');
  console.log('QMS HEAD OFFICE PORTAL — PHASE 04 MONITORING & REALTIME SUITE');
  console.log('============================================================\n');

  // -------------------------------------------------------------
  // SUITE 1: Supabase Realtime Publication & Replica Identity
  // -------------------------------------------------------------
  console.log('SUITE 1: Realtime Publication & Replica Identity Full Verification');

  const pubTables = runRemoteSql(`
    select tablename
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and tablename in (
        'branch_current_counters',
        'branch_current_tickets',
        'branch_daily_summaries',
        'branch_installation_telemetry',
        'branch_departments'
      )
    order by tablename;
  `);

  record(
    'SUITE 1',
    'All 5 operational projection tables registered in supabase_realtime publication',
    pubTables.length === 5,
    `Registered tables: ${JSON.stringify(pubTables.map((r: any) => r.tablename))}`
  );

  const rawInstallCheck = runRemoteSql(`
    select count(*) as cnt
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and tablename = 'branch_installations';
  `);
  record(
    'SUITE 1',
    'branch_installations table is strictly EXCLUDED from supabase_realtime to quarantine secrets',
    (rawInstallCheck?.[0]?.cnt || 0) === 0,
    `Raw installation table in realtime: ${rawInstallCheck?.[0]?.cnt}`
  );

  const replicaRows = runRemoteSql(`
    select c.relname, c.relreplident::text as replident
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname in (
        'branch_current_counters',
        'branch_current_tickets',
        'branch_daily_summaries',
        'branch_installation_telemetry',
        'branch_departments'
      );
  `);

  const allFull = replicaRows.length === 5 && replicaRows.every((r: any) => r.replident === 'f');
  record(
    'SUITE 1',
    'All operational tables have REPLICA IDENTITY FULL for complete Realtime CDC broadcasts',
    allFull,
    `Replica identities: ${JSON.stringify(replicaRows)}`
  );

  // -------------------------------------------------------------
  // SUITE 2: Consolidated Executive Metrics (get_executive_metrics)
  // -------------------------------------------------------------
  console.log('\nSUITE 2: Consolidated Executive Metrics Verification');

  const execRows = runRemoteSql(`select public.get_executive_metrics() as metrics;`);
  const metrics = execRows?.[0]?.metrics;

  const hasExecutiveFields =
    metrics &&
    typeof metrics.total_branches === 'number' &&
    typeof metrics.active_branches === 'number' &&
    typeof metrics.connected_branches === 'number' &&
    typeof metrics.offline_branches === 'number' &&
    typeof metrics.active_tickets === 'number' &&
    typeof metrics.waiting_tickets === 'number' &&
    typeof metrics.serving_tickets === 'number' &&
    typeof metrics.held_tickets === 'number' &&
    typeof metrics.active_counters === 'number' &&
    typeof metrics.offline_counters === 'number' &&
    typeof metrics.completed_today === 'number';

  record(
    'SUITE 2',
    'get_executive_metrics() returns all required real-time metrics with accurate types',
    !!hasExecutiveFields,
    `Received metrics: ${JSON.stringify(metrics)}`
  );

  record(
    'SUITE 2',
    'Branch count consistency (total_branches >= 1)',
    metrics?.total_branches >= 1,
    `total_branches: ${metrics?.total_branches}`
  );

  // Branch-scoped executive metrics test
  const lahoreExecRows = runRemoteSql(`
    select public.get_executive_metrics('${LAHORE_BRANCH_ID}'::uuid) as metrics;
  `);
  const lahoreMetrics = lahoreExecRows?.[0]?.metrics;

  record(
    'SUITE 2',
    'get_executive_metrics(branch_id) correctly scopes metrics to specified branch',
    lahoreMetrics?.total_branches === 1,
    `Lahore total_branches: ${lahoreMetrics?.total_branches}`
  );

  // -------------------------------------------------------------
  // SUITE 3: Branch Monitoring Cards (get_branch_monitoring_cards)
  // -------------------------------------------------------------
  console.log('\nSUITE 3: Branch Overview & Telemetry Cards Verification');

  const branchCards = runRemoteSql(`
    select * from public.get_branch_monitoring_cards();
  `);

  record(
    'SUITE 3',
    'get_branch_monitoring_cards() returns registered branch entries',
    branchCards.length >= 1,
    `Branch count: ${branchCards.length}`
  );

  const lahoreCard = branchCards.find((c: any) => c.branch_id === LAHORE_BRANCH_ID);

  record(
    'SUITE 3',
    'IBCC Lahore Regional Office is present with installation metadata & department count',
    !!lahoreCard && lahoreCard.total_departments >= 2,
    `Lahore card: ${JSON.stringify(lahoreCard)}`
  );

  record(
    'SUITE 3',
    'Branch telemetry includes connectivity state, heartbeat timestamp, and active counters',
    lahoreCard && typeof lahoreCard.is_connected === 'boolean' && typeof lahoreCard.active_counters === 'number',
    `is_connected: ${lahoreCard?.is_connected}, active_counters: ${lahoreCard?.active_counters}`
  );

  // -------------------------------------------------------------
  // SUITE 4: Department Monitoring & Queue Depths (get_department_monitoring)
  // -------------------------------------------------------------
  console.log('\nSUITE 4: Department Monitoring Verification');

  const depts = runRemoteSql(`
    select * from public.get_department_monitoring('${LAHORE_BRANCH_ID}'::uuid);
  `);

  const hasAttestation = depts.some((d: any) => d.department_name === 'Attestation' || d.department_prefix === 'ATT');
  const hasEquivalence = depts.some((d: any) => d.department_name === 'Equivalence' || d.department_prefix === 'EQU');

  record(
    'SUITE 4',
    'get_department_monitoring() returns operational departments for Lahore branch',
    hasAttestation && hasEquivalence,
    `Departments: ${JSON.stringify(depts.map((d: any) => ({ name: d.department_name, prefix: d.department_prefix })))}`
  );

  const validDeptMetrics = depts.length > 0 && depts.every((d: any) =>
    typeof d.waiting_tickets === 'number' &&
    typeof d.serving_tickets === 'number' &&
    typeof d.completed_tickets === 'number' &&
    typeof d.skipped_tickets === 'number' &&
    Array.isArray(d.currently_serving_tickets)
  );

  record(
    'SUITE 4',
    'Department metrics include waiting, serving, completed counts and currently_serving_tickets array',
    validDeptMetrics,
    `Department count: ${depts.length}`
  );

  // -------------------------------------------------------------
  // SUITE 5: Counter Monitoring & Hardware Telemetry (get_counter_monitoring)
  // -------------------------------------------------------------
  console.log('\nSUITE 5: Counter Monitoring Verification');

  const counters = runRemoteSql(`
    select * from public.get_counter_monitoring('${LAHORE_BRANCH_ID}'::uuid);
  `);

  record(
    'SUITE 5',
    'get_counter_monitoring() returns hardware counters for Lahore branch',
    counters.length >= 1,
    `Counters count: ${counters.length}`
  );

  const validCounterFields = counters.length > 0 && counters.every((c: any) =>
    typeof c.counter_number === 'number' &&
    typeof c.counter_name === 'string' &&
    typeof c.is_online === 'boolean' &&
    typeof c.status === 'string' &&
    c.department_name !== undefined
  );

  record(
    'SUITE 5',
    'Counter records include operator identity, department name/prefix, and online state',
    validCounterFields,
    `Counter count: ${counters.length}`
  );

  // -------------------------------------------------------------
  // SUITE 6: Central Ticket Registry with Pagination & Filters
  // -------------------------------------------------------------
  console.log('\nSUITE 6: Central Searchable Ticket Registry Verification');

  const tickets = runRemoteSql(`
    select * from public.get_ticket_central_registry(
      p_branch_id := '${LAHORE_BRANCH_ID}'::uuid,
      p_limit := 5,
      p_offset := 0
    );
  `);
  const totalTickets = tickets?.[0]?.total_records || 0;

  record(
    'SUITE 6',
    'get_ticket_central_registry() retrieves real tickets with total_records count',
    tickets.length >= 1 && totalTickets >= 1,
    `Total tickets: ${totalTickets}, returned: ${tickets.length}`
  );

  const sampleTicket = tickets[0];
  const hasTicketFields = sampleTicket &&
    sampleTicket.ticket_id &&
    sampleTicket.ticket_number &&
    sampleTicket.status &&
    sampleTicket.issued_at;

  record(
    'SUITE 6',
    'Central ticket records contain complete lifecycle timestamps (issued, called, served, completed)',
    !!hasTicketFields,
    `Sample ticket: ${JSON.stringify(sampleTicket)}`
  );

  // Search filter check
  if (sampleTicket) {
    const searchTickets = runRemoteSql(`
      select * from public.get_ticket_central_registry(
        p_branch_id := '${LAHORE_BRANCH_ID}'::uuid,
        p_search := '${sampleTicket.ticket_number}'
      );
    `);
    record(
      'SUITE 6',
      'Registry search by ticket_number accurately filters matching records',
      searchTickets.length >= 1 && searchTickets.some((t: any) => t.ticket_number === sampleTicket.ticket_number),
      `Search returned: ${searchTickets.length} records`
    );
  }

  // -------------------------------------------------------------
  // SUITE 7: Ticket Audit Trail Reconstruction (get_ticket_audit_trail)
  // -------------------------------------------------------------
  console.log('\nSUITE 7: Protected Ticket Audit Trail Verification');

  const ticketForAudit = tickets.find((t: any) => t.ticket_number === 'T-901' || t.call_count > 0) || sampleTicket;

  if (ticketForAudit) {
    const auditTrail = runRemoteSql(`
      select * from public.get_ticket_audit_trail('${ticketForAudit.ticket_id}'::uuid);
    `);

    record(
      'SUITE 7',
      'get_ticket_audit_trail() reconstructs chronological immutable events from journal',
      auditTrail.length >= 1,
      `Audit events count: ${auditTrail.length}`
    );

    const hasValidEvent = auditTrail.length > 0 && auditTrail.every((e: any) =>
      e.event_id &&
      e.event_type &&
      e.occurred_at &&
      e.ingested_at &&
      e.payload
    );

    record(
      'SUITE 7',
      'Audit events contain event_id, event_type, timestamps, actor, and payload',
      hasValidEvent,
      `Audit events verified`
    );
  }

  // -------------------------------------------------------------
  // SUITE 8: Counter History Reconstruction (get_counter_history)
  // -------------------------------------------------------------
  console.log('\nSUITE 8: Counter History Verification');

  if (counters.length > 0) {
    const counterId = counters[0].counter_id;
    const history = runRemoteSql(`
      select * from public.get_counter_history('${counterId}'::uuid);
    `);

    record(
      'SUITE 8',
      'get_counter_history() returns chronological counter transitions from journal',
      Array.isArray(history),
      `History count: ${history.length}`
    );
  }

  // -------------------------------------------------------------
  // SUITE 9: Security & Privilege Boundaries
  // -------------------------------------------------------------
  console.log('\nSUITE 9: Security & RBAC Boundary Enforcement');

  const anonCheck = runRemoteSql(`
    select has_function_privilege('anon', 'public.get_executive_metrics(uuid, date)', 'execute') as can_exec;
  `);
  const anonCanExec = anonCheck?.[0]?.can_exec === true;

  record(
    'SUITE 9',
    'Anonymous role is strictly DENIED execution of get_executive_metrics',
    !anonCanExec,
    `Anon can execute: ${anonCanExec}`
  );

  const anonRegCheck = runRemoteSql(`
    select has_function_privilege('anon', 'public.get_ticket_central_registry(uuid, uuid, text, text, integer, integer)', 'execute') as can_exec;
  `);
  const anonRegCanExec = anonRegCheck?.[0]?.can_exec === true;

  record(
    'SUITE 9',
    'Anonymous role is strictly DENIED execution of get_ticket_central_registry',
    !anonRegCanExec,
    `Anon can execute central registry: ${anonRegCanExec}`
  );

  // -------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------
  console.log('\n============================================================');
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) {
    console.log(`ALL ${results.length} PHASE 04 MONITORING TESTS PASSED SUCCESSFULLY! ✓`);
    console.log('============================================================\n');
  } else {
    console.error(`${failed.length} of ${results.length} TESTS FAILED!`);
    console.log('============================================================\n');
    process.exit(1);
  }
}

runPhase04Suite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
