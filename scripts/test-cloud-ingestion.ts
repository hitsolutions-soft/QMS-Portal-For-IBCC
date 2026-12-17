/**
 * QMS Head Office Portal — Cloud Ingestion & Branch Synchronization Verification Suite
 *
 * Verifies:
 * 1. Branch installation lifecycle (register, rotate, revoke, activate, audit trail).
 * 2. Gateway authentication & status enforcement (valid key, invalid key, revoked key).
 * 3. Cross-branch spoofing prevention (installation identity decoupling).
 * 4. PII & secret quarantine enforcement (rejection of restricted patient data and credentials).
 * 5. Idempotent deduplication (duplicate event_id acknowledgment without re-insert).
 * 6. Aggregate sequence validation (older sequence cannot overwrite newer projection).
 * 7. Event store immutability (rejection of UPDATE / DELETE via trigger).
 * 8. Multi-tenant Row Level Security (RLS) isolation between branches.
 * 9. Two-way delivery ACK contract (accepted_ids array returned).
 */

import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { getSupabaseAuthIssuer, getSupabaseFunctionUrl } from './lib/env.ts';
import { assertRemoteTestingAllowed } from './lib/remoteTestGuard.ts';

assertRemoteTestingAllowed('test-cloud-ingestion', { writes: true });

interface TestResult {
  suite: string;
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];
const FUNCTION_URL = getSupabaseFunctionUrl('branch-sync-ingest');
const AUTH_ISSUER = getSupabaseAuthIssuer();
const BRANCH_ALPHA_ID = '11111111-1111-4111-8111-111111111111';
const BRANCH_BETA_ID = '22222222-2222-4222-8222-222222222222';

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

async function callIngestionApi(key: string | null, body: any): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (key) {
    headers['x-branch-key'] = key;
  }

  const response = await fetch(FUNCTION_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  let data: any;
  try {
    data = await response.json();
  } catch {
    data = await response.text();
  }

  return { status: response.status, data };
}

async function runTestSuite() {
  console.log('\n============================================================');
  console.log('QMS HEAD OFFICE PORTAL — CLOUD INGESTION & SYNC SUITE');
  console.log('============================================================\n');

  const testInstallationCode = `test-node-${Date.now().toString(36)}`;
  const testRawApiKey = `inst_live_${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
  const testRotatedApiKey = `inst_live_rotated_${randomUUID().replace(/-/g, '')}`;
  let testInstallationId: string = '';

  // -------------------------------------------------------------
  // SUITE 1: Branch Installation Lifecycle & Management
  // -------------------------------------------------------------
  console.log('SUITE 1: Branch Installation Lifecycle & Admin Management');

  // 1.1 Register installation under Super Admin (Charlie)
  const registerSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';

    select
      id,
      branch_id,
      installation_code,
      status,
      api_key_prefix,
      api_key_hash
    from public.admin_register_branch_installation(
      '${BRANCH_ALPHA_ID}'::uuid,
      '${testInstallationCode}',
      'Test Node Alpha Main',
      '${testRawApiKey}'
    );
    commit;
  `;

  const regRes = runRemoteSql(registerSql);
  const regRow = regRes?.rows?.[0];
  testInstallationId = regRow?.id;

  record('Lifecycle', 'Super Admin registers branch installation successfully', !!testInstallationId);
  record('Lifecycle', 'Status is active upon initial registration', regRow?.status === 'active');
  record('Lifecycle', 'Key prefix matches raw key prefix', regRow?.api_key_prefix === testRawApiKey.slice(0, 16));
  record('Lifecycle', 'Key hash is stored as a 64-char hex SHA-256', /^[0-9a-f]{64}$/.test(regRow?.api_key_hash ?? ''));

  // 1.2 Verify audit log created
  const auditCheckSql = `
    select count(*) as cnt
    from public.audit_logs
    where resource_type = 'branch_installation'
      and resource_id = '${testInstallationId}'
      and action = 'branch_installation.registered';
  `;
  const auditRes = runRemoteSql(auditCheckSql);
  record('Lifecycle', 'Registration generates immutable audit log record', auditRes?.rows?.[0]?.cnt >= 1);

  // 1.3 Key Rotation
  const rotateSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';

    select
      id,
      api_key_prefix,
      api_key_hash
    from public.admin_rotate_installation_key(
      '${testInstallationId}'::uuid,
      '${testRotatedApiKey}'
    );
    commit;
  `;
  const rotRes = runRemoteSql(rotateSql);
  const rotRow = rotRes?.rows?.[0];
  record('Lifecycle', 'Key rotation updates api_key_hash', rotRow?.api_key_hash !== regRow?.api_key_hash);

  // Rotate back to testRawApiKey for subsequent gateway tests
  const rotateBackSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';

    select id from public.admin_rotate_installation_key(
      '${testInstallationId}'::uuid,
      '${testRawApiKey}'
    );
    commit;
  `;
  runRemoteSql(rotateBackSql);

  // 1.4 Unauthorized user cannot register installation
  const unauthSql = `
    do $$
    begin
      perform set_config('request.jwt.claims', '{"sub": "dddddddd-dddd-4ddd-8ddd-dddddddddddd", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}', true);
      begin
        perform public.admin_register_branch_installation(
          '${BRANCH_ALPHA_ID}'::uuid,
          'unauth-test',
          'Unauth',
          '${testRawApiKey}'
        );
        raise exception 'TEST FAILED: Unassigned user was allowed to register installation';
      exception when others then
        if sqlerrm not like '%Permission denied%' then
          raise;
        end if;
      end;
    end;
    $$;
    select true as unauth_denied;
  `;
  const unauthRes = runRemoteSql(unauthSql);
  record('Lifecycle', 'Unassigned user is denied installation registration', unauthRes?.rows?.[0]?.unauth_denied === true);

  // -------------------------------------------------------------
  // SUITE 2: Gateway Authentication & Status Enforcement
  // -------------------------------------------------------------
  console.log('\nSUITE 2: Gateway Authentication & Status Enforcement');

  // 2.1 Missing x-branch-key
  const noKeyRes = await callIngestionApi(null, []);
  record('Auth', 'Missing x-branch-key header returns 401 Unauthorized', noKeyRes.status === 401);

  // 2.2 Invalid key
  const invalidKeyRes = await callIngestionApi('inst_live_invalid_key_that_does_not_exist_00000', []);
  record('Auth', 'Unrecognized installation key returns 401 Unauthorized', invalidKeyRes.status === 401);

  // 2.3 Active valid key (heartbeat)
  const validPingRes = await callIngestionApi(testRawApiKey, []);
  if (validPingRes.status !== 200) {
    console.log('     [DEBUG validPingRes]:', validPingRes.status, JSON.stringify(validPingRes.data));
  }
  record('Auth', 'Valid active key accepted with 200 OK (heartbeat ping)', validPingRes.status === 200 && validPingRes.data?.success === true);

  // 2.4 Revoked installation rejection
  const revokeSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';
    select public.admin_revoke_branch_installation('${testInstallationId}'::uuid, 'Test revocation');
    commit;
  `;
  runRemoteSql(revokeSql);

  const revokedReqRes = await callIngestionApi(testRawApiKey, []);
  record('Auth', 'Revoked installation key returns 403 Forbidden', revokedReqRes.status === 403);

  // 2.5 Reactivate installation
  const reactivateSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';
    select public.admin_activate_branch_installation('${testInstallationId}'::uuid);
    commit;
  `;
  runRemoteSql(reactivateSql);

  const reactivatedReqRes = await callIngestionApi(testRawApiKey, []);
  record('Auth', 'Reactivated installation key returns 200 OK', reactivatedReqRes.status === 200);

  // -------------------------------------------------------------
  // SUITE 3: Cross-Branch Spoofing Prevention
  // -------------------------------------------------------------
  console.log('\nSUITE 3: Cross-Branch Spoofing Prevention');

  const spoofedEventId = randomUUID();
  const spoofedEvent = {
    event_id: spoofedEventId,
    branch_id: BRANCH_BETA_ID, // Node Alpha attempting to inject into Branch Beta!
    aggregate_type: 'ticket',
    aggregate_id: randomUUID(),
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    payload: {
      ticket_number: 'B999',
      department_id: randomUUID(),
    },
  };

  const spoofRes = await callIngestionApi(testRawApiKey, [spoofedEvent]);
  record('Anti-Spoofing', 'Cross-branch event injection rejected with 403 Forbidden', spoofRes.status === 403);

  // -------------------------------------------------------------
  // SUITE 4: PII & Secret Quarantine Gate
  // -------------------------------------------------------------
  console.log('\nSUITE 4: PII & Secret Quarantine Gate');

  // 4.1 Rejection of patient_name
  const piiNameEvent = {
    event_id: randomUUID(),
    branch_id: BRANCH_ALPHA_ID,
    aggregate_type: 'ticket',
    aggregate_id: randomUUID(),
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    payload: {
      ticket_number: 'A100',
      patient_name: 'Muhammad Ali', // Prohibited Direct PII
      department_id: randomUUID(),
    },
  };
  const piiNameRes = await callIngestionApi(testRawApiKey, [piiNameEvent]);
  record('PII Gate', 'Payload containing patient_name rejected with 422 Unprocessable', piiNameRes.status === 422);

  // 4.2 Rejection of patient_phone
  const piiPhoneEvent = {
    event_id: randomUUID(),
    branch_id: BRANCH_ALPHA_ID,
    aggregate_type: 'ticket',
    aggregate_id: randomUUID(),
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    payload: {
      ticket_number: 'A101',
      patient_phone: '03001234567', // Prohibited Phone PII
      department_id: randomUUID(),
    },
  };
  const piiPhoneRes = await callIngestionApi(testRawApiKey, [piiPhoneEvent]);
  record('PII Gate', 'Payload containing patient_phone rejected with 422 Unprocessable', piiPhoneRes.status === 422);

  // 4.3 Rejection of passwords / secrets
  const secretEvent = {
    event_id: randomUUID(),
    branch_id: BRANCH_ALPHA_ID,
    aggregate_type: 'counter',
    aggregate_id: randomUUID(),
    aggregate_sequence: 1,
    event_type: 'counter.status_changed',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    payload: {
      counter_number: 1,
      password: '$2b$10$secretHashBcrypt', // Prohibited Credential
    },
  };
  const secretRes = await callIngestionApi(testRawApiKey, [secretEvent]);
  record('PII Gate', 'Payload containing password/secret rejected with 422 Unprocessable', secretRes.status === 422);

  // -------------------------------------------------------------
  // SUITE 5: Idempotency & Deduplication
  // -------------------------------------------------------------
  console.log('\nSUITE 5: Idempotency & Deduplication');

  const ticket1Id = randomUUID();
  const ticket1EventId = randomUUID();
  const deptId = randomUUID();

  const validTicketEvent = {
    event_id: ticket1EventId,
    branch_id: BRANCH_ALPHA_ID,
    aggregate_type: 'ticket',
    aggregate_id: ticket1Id,
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    actor: { type: 'branch_device', id: 'dispenser_01' },
    payload: {
      ticket_number: 'A001',
      department_id: deptId,
      priority: 'normal',
    },
  };

  // First Ingestion
  const ingest1Res = await callIngestionApi(testRawApiKey, [validTicketEvent]);
  record('Idempotency', 'Initial event ingestion succeeds with accepted_count = 1',
    ingest1Res.status === 200 && ingest1Res.data?.accepted_count === 1 && ingest1Res.data?.duplicate_count === 0);

  // Second (Duplicate) Ingestion
  const ingest2Res = await callIngestionApi(testRawApiKey, [validTicketEvent]);
  record('Idempotency', 'Replayed identical event_id succeeds with duplicate_count = 1 and accepted_count = 0',
    ingest2Res.status === 200 && ingest2Res.data?.accepted_count === 0 && ingest2Res.data?.duplicate_count === 1);
  record('Idempotency', 'Replayed event_id is still returned in accepted_ids for branch ACK',
    Array.isArray(ingest2Res.data?.accepted_ids) && ingest2Res.data.accepted_ids.includes(ticket1EventId));

  // Verify exactly 1 row exists in ingested_events
  const countSql = `
    select count(*) as row_count
    from public.ingested_events
    where event_id = '${ticket1EventId}';
  `;
  const countRes = runRemoteSql(countSql);
  record('Idempotency', 'Event store contains exactly 1 physical record despite replay', countRes?.rows?.[0]?.row_count === 1);

  // -------------------------------------------------------------
  // SUITE 6: Aggregate Sequence Ordering & Read Models
  // -------------------------------------------------------------
  console.log('\nSUITE 6: Aggregate Sequence Ordering & Read Projections');

  const counterId = randomUUID();

  // 6.1 Call Ticket (Sequence 2)
  const callEventId = randomUUID();
  const callEvent = {
    event_id: callEventId,
    branch_id: BRANCH_ALPHA_ID,
    aggregate_type: 'ticket',
    aggregate_id: ticket1Id,
    aggregate_sequence: 2,
    event_type: 'ticket.called',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    actor: { type: 'user', username: 'op_zahra' },
    payload: {
      ticket_id: ticket1Id,
      counter_id: counterId,
      counter_number: 1,
      call_count: 1,
    },
  };
  const callRes = await callIngestionApi(testRawApiKey, [callEvent]);
  record('Sequence', 'Sequence 2 ticket.called accepted successfully', callRes.status === 200 && callRes.data?.accepted_count === 1);

  // Verify projection updated to 'called' with sequence = 2
  const projCheck1 = runRemoteSql(`
    select status, aggregate_sequence, call_count
    from public.branch_current_tickets
    where branch_id = '${BRANCH_ALPHA_ID}' and ticket_id = '${ticket1Id}';
  `);
  record('Sequence', 'Projection updated to status = called and sequence = 2',
    projCheck1?.rows?.[0]?.status === 'called' && projCheck1?.rows?.[0]?.aggregate_sequence === 2);

  // 6.2 Simulate Out-of-Order / Delayed Event Arrival (Sequence 1 arrives AFTER Sequence 2)
  const delayedEventId = randomUUID();
  const delayedEvent = {
    event_id: delayedEventId,
    branch_id: BRANCH_ALPHA_ID,
    aggregate_type: 'ticket',
    aggregate_id: ticket1Id,
    aggregate_sequence: 1, // Stale sequence!
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: new Date(Date.now() - 60000).toISOString(),
    actor: { type: 'branch_device', id: 'dispenser_01' },
    payload: {
      ticket_number: 'A001',
      department_id: deptId,
      priority: 'normal',
    },
  };
  const delayedRes = await callIngestionApi(testRawApiKey, [delayedEvent]);
  record('Sequence', 'Stale sequence event accepted into journal with 200 OK', delayedRes.status === 200 && delayedRes.data?.accepted_count === 1);

  // Verify projection did NOT regress to waiting
  const projCheck2 = runRemoteSql(`
    select status, aggregate_sequence
    from public.branch_current_tickets
    where branch_id = '${BRANCH_ALPHA_ID}' and ticket_id = '${ticket1Id}';
  `);
  record('Sequence', 'Projection protected against regression (status remains called, sequence remains 2)',
    projCheck2?.rows?.[0]?.status === 'called' && projCheck2?.rows?.[0]?.aggregate_sequence === 2);

  // 6.3 Complete Ticket (Sequence 3)
  const completeEventId = randomUUID();
  const completeEvent = {
    event_id: completeEventId,
    branch_id: BRANCH_ALPHA_ID,
    aggregate_type: 'ticket',
    aggregate_id: ticket1Id,
    aggregate_sequence: 3,
    event_type: 'ticket.completed',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    actor: { type: 'user', username: 'op_zahra' },
    payload: {
      ticket_id: ticket1Id,
      counter_id: counterId,
      wait_duration_seconds: 180,
      service_duration_seconds: 300,
    },
  };
  await callIngestionApi(testRawApiKey, [completeEvent]);

  const projCheck3 = runRemoteSql(`
    select status, aggregate_sequence
    from public.branch_current_tickets
    where branch_id = '${BRANCH_ALPHA_ID}' and ticket_id = '${ticket1Id}';
  `);
  record('Sequence', 'Projection updated to status = completed with sequence = 3',
    projCheck3?.rows?.[0]?.status === 'completed' && projCheck3?.rows?.[0]?.aggregate_sequence === 3);

  // Daily Summary Verification
  const summaryRes = runRemoteSql(`
    select total_tickets_issued, total_tickets_called, total_tickets_completed
    from public.branch_daily_summaries
    where branch_id = '${BRANCH_ALPHA_ID}' and summary_date = current_date;
  `);
  record('Analytics', 'Daily summary metrics aggregated in real-time',
    summaryRes?.rows?.[0]?.total_tickets_completed >= 1);

  // -------------------------------------------------------------
  // SUITE 7: Event Store Immutability
  // -------------------------------------------------------------
  console.log('\nSUITE 7: Event Store Immutability');

  const immutabilitySql = `
    do $$
    declare
      v_test_event_id uuid := gen_random_uuid();
    begin
      -- Seed an event directly
      insert into public.ingested_events (
        event_id, branch_id, installation_id, aggregate_type, aggregate_id,
        aggregate_sequence, event_type, occurred_at
      ) values (
        v_test_event_id, '${BRANCH_ALPHA_ID}'::uuid, '${testInstallationId}'::uuid,
        'ticket', gen_random_uuid(), 1, 'ticket.created', now()
      );

      -- Test UPDATE rejection
      begin
        update public.ingested_events
        set event_type = 'tampered'
        where event_id = v_test_event_id;
        raise exception 'TEST FAILED: ingested_events allowed UPDATE';
      exception when others then
        if sqlerrm not like '%strictly append-only%' then
          raise;
        end if;
      end;

      -- Test DELETE rejection
      begin
        delete from public.ingested_events
        where event_id = v_test_event_id;
        raise exception 'TEST FAILED: ingested_events allowed DELETE';
      exception when others then
        if sqlerrm not like '%strictly append-only%' then
          raise;
        end if;
      end;
    end;
    $$;
    select true as immutability_enforced;
  `;
  const immutabilityRes = runRemoteSql(immutabilitySql);
  record('Immutability', 'ingested_events trigger strictly rejects UPDATE and DELETE',
    immutabilityRes?.rows?.[0]?.immutability_enforced === true);

  // -------------------------------------------------------------
  // SUITE 8: Multi-Tenant RLS Scoping
  // -------------------------------------------------------------
  console.log('\nSUITE 8: Multi-Tenant Row Level Security (RLS) Isolation');

  // Alice (Manager of Branch Alpha)
  const aliceSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';

    select
      (select count(*) from public.ingested_events where branch_id = '${BRANCH_ALPHA_ID}') as alpha_events,
      (select count(*) from public.ingested_events where branch_id = '${BRANCH_BETA_ID}') as beta_events,
      (select count(*) from public.branch_current_tickets where branch_id = '${BRANCH_ALPHA_ID}') as alpha_tickets,
      (select count(*) from public.branch_current_tickets where branch_id = '${BRANCH_BETA_ID}') as beta_tickets,
      (select count(*) from public.branch_installations where branch_id = '${BRANCH_ALPHA_ID}') as alpha_inst,
      (select count(*) from public.branch_installations where branch_id = '${BRANCH_BETA_ID}') as beta_inst;
    rollback;
  `;
  const aliceRes = runRemoteSql(aliceSql);
  const aliceRow = aliceRes?.rows?.[0] ?? {};

  record('RLS Isolation', 'Branch Alpha Manager reads Alpha ingested events', aliceRow.alpha_events >= 1);
  record('RLS Isolation', 'Branch Alpha Manager CANNOT read Beta ingested events (0 visible)', aliceRow.beta_events === 0);
  record('RLS Isolation', 'Branch Alpha Manager reads Alpha current tickets', aliceRow.alpha_tickets >= 1);
  record('RLS Isolation', 'Branch Alpha Manager CANNOT read Beta current tickets (0 visible)', aliceRow.beta_tickets === 0);
  record('RLS Isolation', 'Branch Alpha Manager reads Alpha installations', aliceRow.alpha_inst >= 1);
  record('RLS Isolation', 'Branch Alpha Manager CANNOT read Beta installations (0 visible)', aliceRow.beta_inst === 0);

  // Bob (Manager of Branch Beta)
  const bobSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';

    select
      (select count(*) from public.ingested_events where branch_id = '${BRANCH_ALPHA_ID}') as alpha_events,
      (select count(*) from public.branch_current_tickets where branch_id = '${BRANCH_ALPHA_ID}') as alpha_tickets,
      (select count(*) from public.branch_installations where branch_id = '${BRANCH_ALPHA_ID}') as alpha_inst;
    rollback;
  `;
  const bobRes = runRemoteSql(bobSql);
  const bobRow = bobRes?.rows?.[0] ?? {};

  record('RLS Isolation', 'Branch Beta Manager CANNOT read Alpha ingested events (0 visible)', bobRow.alpha_events === 0);
  record('RLS Isolation', 'Branch Beta Manager CANNOT read Alpha current tickets (0 visible)', bobRow.alpha_tickets === 0);
  record('RLS Isolation', 'Branch Beta Manager CANNOT read Alpha installations (0 visible)', bobRow.alpha_inst === 0);

  // Super Admin (Charlie)
  const charlieSql = `
    begin;
    set local role authenticated;
    set local "request.jwt.claims" = '{"sub": "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "role": "authenticated", "aal": "aal1", "iss": "${AUTH_ISSUER}"}';

    select
      (select count(*) from public.ingested_events) as total_events,
      (select count(*) from public.branch_installations) as total_inst;
    rollback;
  `;
  const charlieRes = runRemoteSql(charlieSql);
  const charlieRow = charlieRes?.rows?.[0] ?? {};
  record('RLS Isolation', 'Super Admin has global visibility across all branch events', charlieRow.total_events >= 1);
  record('RLS Isolation', 'Super Admin has global visibility across all installations', charlieRow.total_inst >= 1);

  // -------------------------------------------------------------
  // SUITE 9: Two-Way Delivery ACK Contract
  // -------------------------------------------------------------
  console.log('\nSUITE 9: Two-Way Delivery ACK Contract');

  const batchEvent1 = randomUUID();
  const batchEvent2 = randomUUID();

  const batchPayload = [
    {
      event_id: batchEvent1,
      branch_id: BRANCH_ALPHA_ID,
      aggregate_type: 'counter',
      aggregate_id: counterId,
      aggregate_sequence: 1,
      event_type: 'counter.status_changed',
      schema_version: '1.0.0',
      occurred_at: new Date().toISOString(),
      payload: { counter_number: 1, status: 'online' },
    },
    {
      event_id: batchEvent2,
      branch_id: BRANCH_ALPHA_ID,
      aggregate_type: 'counter',
      aggregate_id: counterId,
      aggregate_sequence: 2,
      event_type: 'counter.status_changed',
      schema_version: '1.0.0',
      occurred_at: new Date().toISOString(),
      payload: { counter_number: 1, status: 'serving' },
    },
  ];

  const batchRes = await callIngestionApi(testRawApiKey, batchPayload);
  const ackIds = batchRes.data?.accepted_ids ?? [];
  const bothAcked = ackIds.includes(batchEvent1) && ackIds.includes(batchEvent2);

  record('Delivery ACK', 'Cloud response contains accepted_count = 2', batchRes.data?.accepted_count === 2);
  record('Delivery ACK', 'Cloud returns two-way accepted_ids array matching sent batch', bothAcked);
  record('Delivery ACK', 'Cloud response includes server_time timestamp', !!batchRes.data?.server_time);

  // -------------------------------------------------------------
  // SUITE 10: Summary & Cleanup
  // -------------------------------------------------------------
  console.log('\n============================================================');
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) {
    console.log(`ALL ${results.length} INGESTION & SECURITY TESTS PASSED! ✓`);
  } else {
    console.error(`${failed.length} of ${results.length} tests FAILED!`);
    process.exit(1);
  }
  console.log('============================================================\n');
}

runTestSuite().catch((err) => {
  console.error('Fatal test execution error:', err);
  process.exit(1);
});
