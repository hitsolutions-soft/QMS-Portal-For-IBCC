/**
 * QMS Head Office Portal — C-2 Poison-Pill Batch Handling Focused Verification Suite
 *
 * Runs 100% locally (zero remote SQL, zero production deployments).
 * Verifies `branch-sync-ingest` per-event validation, partial-batch isolation,
 * structured `accepted_ids` / `rejected_ids` with safe reason codes,
 * single-event rejection, duplicate replay idempotency, multiple invalid events,
 * FIFO-per-aggregate ordering preservation, recovery of unaffected aggregates,
 * and preservation of C-1 cross-branch spoofing rejection.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  processEventBatch,
  validateAndPartitionEventBatch,
  type BatchRpcClient,
  type InstallationContext,
  type RejectedBatchEvent,
} from '../supabase/functions/branch-sync-ingest/batchHandler.ts';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err: unknown) {
    failed++;
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    console.error(`  FAIL: ${name}\n    ${msg}`);
  }
}

const BRANCH_ALPHA_ID = '11111111-1111-4111-8111-111111111111';
const BRANCH_BETA_ID = '22222222-2222-4222-8222-222222222222';
const INSTALLATION: InstallationContext = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  branch_id: BRANCH_ALPHA_ID,
  installation_code: 'ibcc-lahore-main',
};

function makeTicketEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const aggregateId = (overrides.aggregate_id as string | undefined) ?? randomUUID();
  return {
    event_id: randomUUID(),
    branch_id: BRANCH_ALPHA_ID,
    installation_id: INSTALLATION.id,
    aggregate_type: 'ticket',
    aggregate_id: aggregateId,
    aggregate_sequence: 1,
    event_type: 'ticket.created',
    schema_version: '1.0.0',
    occurred_at: new Date().toISOString(),
    actor: { type: 'branch_device', id: 'dispenser_01' },
    payload: {
      ticket_id: aggregateId,
      ticket_number: 'A001',
      department_id: randomUUID(),
      priority: 'normal',
    },
    metadata: { timezone: 'Asia/Karachi' },
    ...overrides,
  };
}

function createMockIngestRpc() {
  const seenEventIds = new Set<string>();
  const storedEvents: Record<string, unknown>[] = [];
  const rpcCalls: Array<{ fn: string; events: Record<string, unknown>[] }> = [];

  const client: BatchRpcClient = {
    async rpc(fn, args) {
      const batch = Array.isArray(args.p_events) ? (args.p_events as Record<string, unknown>[]) : [];
      rpcCalls.push({ fn, events: batch });

      const acceptedIds: string[] = [];
      let acceptedCount = 0;
      let duplicateCount = 0;

      for (const ev of batch) {
        const id = String(ev.event_id);
        acceptedIds.push(id);
        if (seenEventIds.has(id)) {
          duplicateCount++;
        } else {
          seenEventIds.add(id);
          storedEvents.push(ev);
          acceptedCount++;
        }
      }

      return {
        data: {
          success: true,
          installation_id: args.p_installation_id,
          branch_id: INSTALLATION.branch_id,
          accepted_count: acceptedCount,
          duplicate_count: duplicateCount,
          accepted_ids: acceptedIds,
          server_time: new Date().toISOString(),
        },
        error: null,
      };
    },
  };

  return { client, seenEventIds, storedEvents, rpcCalls };
}

console.log('\n======================================================================');
console.log(' PORTAL branch-sync-ingest — C-2 POISON-PILL BATCH HANDLING TESTS');
console.log('======================================================================\n');

// 1. Mixed valid/invalid batch of 25 events (1 invalid PII + 24 valid)
await test('Mixed batch of 25 events: 1 PII poison pill isolated while 24 valid events ingest cleanly', async () => {
  const mock = createMockIngestRpc();
  const batch: Record<string, unknown>[] = [];
  const validIds: string[] = [];

  for (let i = 0; i < 25; i++) {
    if (i === 12) {
      batch.push(
        makeTicketEvent({
          payload: {
            ticket_number: 'A013',
            patient_name: 'Sensitive Patient Name',
            department_id: randomUUID(),
          },
        }),
      );
    } else {
      const ev = makeTicketEvent({ payload: { ticket_number: `A${String(i + 1).padStart(3, '0')}` } });
      validIds.push(String(ev.event_id));
      batch.push(ev);
    }
  }

  const poisonId = String(batch[12].event_id);
  const res = await processEventBatch(mock.client, INSTALLATION, batch, '127.0.0.1');

  assert.equal(res.status, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.accepted_count, 24);
  assert.equal(res.payload.duplicate_count, 0);
  assert.equal(res.payload.rejected_count, 1);

  const acceptedIds = res.payload.accepted_ids as string[];
  const rejectedIds = res.payload.rejected_ids as RejectedBatchEvent[];
  assert.deepEqual(acceptedIds, validIds);
  assert.equal(rejectedIds.length, 1);
  assert.equal(rejectedIds[0].event_id, poisonId);
  assert.equal(rejectedIds[0].index, 12);
  assert.equal(rejectedIds[0].code, 'PROHIBITED_PII_OR_SECRET');
  assert.equal(rejectedIds[0].permanent, true);
  assert.ok(!rejectedIds[0].reason.includes('Sensitive Patient Name'), 'Reason must never echo PII values');

  assert.equal(mock.rpcCalls.length, 1);
  assert.equal(mock.rpcCalls[0].events.length, 24);
  assert.equal(mock.seenEventIds.has(poisonId), false);
});

// 2. Single-event rejections (PII -> 422, contract/schema -> 400)
await test('Single-event PII rejection returns 422 with structured rejected_ids and never calls RPC', async () => {
  const mock = createMockIngestRpc();
  const badPii = makeTicketEvent({
    metadata: { session_token: 'tok_secret_value' },
  });

  const res = await processEventBatch(mock.client, INSTALLATION, [badPii], '127.0.0.1');
  assert.equal(res.status, 422);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.accepted_count, 0);
  assert.equal(res.payload.rejected_count, 1);
  assert.deepEqual(res.payload.accepted_ids, []);

  const rejectedIds = res.payload.rejected_ids as RejectedBatchEvent[];
  assert.equal(rejectedIds.length, 1);
  assert.equal(rejectedIds[0].event_id, badPii.event_id);
  assert.equal(rejectedIds[0].code, 'PROHIBITED_PII_OR_SECRET');
  assert.equal(rejectedIds[0].permanent, true);
  assert.ok(!JSON.stringify(res.payload).includes('tok_secret_value'));
  assert.equal(mock.rpcCalls.length, 0);
});

await test('Single-event schema/required-field rejection returns 400 with structured rejected_ids and never calls RPC', async () => {
  const mock = createMockIngestRpc();
  const missingFields = makeTicketEvent({ occurred_at: '' });

  const res = await processEventBatch(mock.client, INSTALLATION, [missingFields], '127.0.0.1');
  assert.equal(res.status, 400);
  assert.equal(res.payload.success, false);
  assert.deepEqual(res.payload.accepted_ids, []);

  const rejectedIds = res.payload.rejected_ids as RejectedBatchEvent[];
  assert.equal(rejectedIds.length, 1);
  assert.equal(rejectedIds[0].event_id, missingFields.event_id);
  assert.equal(rejectedIds[0].code, 'MISSING_REQUIRED_FIELDS');
  assert.equal(rejectedIds[0].permanent, true);
  assert.equal(mock.rpcCalls.length, 0);
});

// 3. Duplicate replay idempotency (alone and mixed with an invalid event)
await test('Duplicate replay preserves idempotency and still acknowledges replayed event IDs', async () => {
  const mock = createMockIngestRpc();
  const ev1 = makeTicketEvent();
  const ev2 = makeTicketEvent();
  const badEv = makeTicketEvent({ aggregate_type: 'unknown_aggregate' });

  const first = await processEventBatch(mock.client, INSTALLATION, [ev1, badEv, ev2], '127.0.0.1');
  assert.equal(first.status, 200);
  assert.equal(first.payload.accepted_count, 2);
  assert.equal(first.payload.duplicate_count, 0);
  assert.deepEqual(first.payload.accepted_ids, [ev1.event_id, ev2.event_id]);

  // Replay exact same mixed batch
  const replay = await processEventBatch(mock.client, INSTALLATION, [ev1, badEv, ev2], '127.0.0.1');
  assert.equal(replay.status, 200);
  assert.equal(replay.payload.accepted_count, 0);
  assert.equal(replay.payload.duplicate_count, 2);
  assert.deepEqual(replay.payload.accepted_ids, [ev1.event_id, ev2.event_id]);
  assert.equal(replay.payload.rejected_count, 1);
  assert.equal((replay.payload.rejected_ids as RejectedBatchEvent[])[0].code, 'INVALID_AGGREGATE_TYPE');
  assert.equal(mock.storedEvents.length, 2, 'Event store must contain only 2 physical records after replay');
});

// 4. Multiple invalid events in a 25-event batch (diverse validation failure codes)
await test('Multiple invalid events across a 25-event batch are all isolated while remaining valid events succeed', async () => {
  const mock = createMockIngestRpc();
  const batch: unknown[] = [];
  const expectedValidIds: string[] = [];

  for (let i = 0; i < 25; i++) {
    if (i === 0) {
      batch.push('not-an-object');
    } else if (i === 4) {
      batch.push(makeTicketEvent({ event_id: 'not-a-uuid' }));
    } else if (i === 9) {
      batch.push(makeTicketEvent({ aggregate_sequence: -3 }));
    } else if (i === 14) {
      batch.push(makeTicketEvent({ occurred_at: 'invalid-date-string' }));
    } else if (i === 19) {
      batch.push(makeTicketEvent({ payload: ['array-is-invalid'] }));
    } else if (i === 24) {
      batch.push(makeTicketEvent({ payload: { ticket_number: 'Z9', cnic: '35202-1234567-1' } }));
    } else {
      const valid = makeTicketEvent();
      expectedValidIds.push(String(valid.event_id));
      batch.push(valid);
    }
  }

  const res = await processEventBatch(mock.client, INSTALLATION, batch, '127.0.0.1');
  assert.equal(res.status, 200);
  assert.equal(res.payload.accepted_count, 19);
  assert.equal(res.payload.rejected_count, 6);
  assert.deepEqual(res.payload.accepted_ids, expectedValidIds);

  const rejectedIds = res.payload.rejected_ids as RejectedBatchEvent[];
  assert.deepEqual(
    rejectedIds.map((r) => [r.index, r.code, r.permanent]),
    [
      [0, 'INVALID_EVENT_OBJECT', true],
      [4, 'INVALID_EVENT_ID', true],
      [9, 'INVALID_AGGREGATE_SEQUENCE', true],
      [14, 'INVALID_OCCURRED_AT', true],
      [19, 'INVALID_EVENT_PAYLOAD', true],
      [24, 'PROHIBITED_PII_OR_SECRET', true],
    ],
  );
  assert.equal(mock.storedEvents.length, 19);
});

// 5. FIFO-per-aggregate ordering preservation & recovery of unaffected aggregates
await test('FIFO-per-aggregate ordering defers later same-aggregate event while unaffected aggregates succeed', async () => {
  const mock = createMockIngestRpc();
  const badTicketAgg = randomUUID();
  const healthyAgg1 = randomUUID();
  const healthyAgg2 = randomUUID();

  const badHead = makeTicketEvent({
    aggregate_id: badTicketAgg,
    aggregate_sequence: 1,
    payload: { ticket_number: 'T1', patient_phone: '03001234567' },
  });
  const validFollowerSameAgg = makeTicketEvent({
    aggregate_id: badTicketAgg,
    aggregate_sequence: 2,
    event_type: 'ticket.called',
    payload: { ticket_number: 'T1', counter_number: 1 },
  });
  const healthyEv1 = makeTicketEvent({ aggregate_id: healthyAgg1, aggregate_sequence: 1 });
  const healthyEv2 = makeTicketEvent({ aggregate_id: healthyAgg2, aggregate_sequence: 1 });

  const res = await processEventBatch(
    mock.client,
    INSTALLATION,
    [badHead, healthyEv1, validFollowerSameAgg, healthyEv2],
    '127.0.0.1',
  );

  assert.equal(res.status, 200);
  assert.equal(res.payload.accepted_count, 2);
  assert.deepEqual(res.payload.accepted_ids, [healthyEv1.event_id, healthyEv2.event_id]);

  const rejectedIds = res.payload.rejected_ids as RejectedBatchEvent[];
  assert.equal(rejectedIds.length, 2);
  assert.equal(rejectedIds[0].event_id, badHead.event_id);
  assert.equal(rejectedIds[0].code, 'PROHIBITED_PII_OR_SECRET');
  assert.equal(rejectedIds[0].permanent, true);

  assert.equal(rejectedIds[1].event_id, validFollowerSameAgg.event_id);
  assert.equal(rejectedIds[1].code, 'AGGREGATE_FIFO_DEFERRED');
  assert.equal(rejectedIds[1].permanent, false);

  assert.equal(mock.seenEventIds.has(String(validFollowerSameAgg.event_id)), false, 'Follower must NOT ingest before rejected head');
});

// 6. C-1 Security preservation: cross-branch spoofing rejects entire batch with 403
await test('C-1 cross-branch spoofing in a mixed batch rejects entire request with 403 and ingests nothing', async () => {
  const mock = createMockIngestRpc();
  const valid1 = makeTicketEvent();
  const spoofed = makeTicketEvent({ branch_id: BRANCH_BETA_ID });
  const valid2 = makeTicketEvent();

  const partition = validateAndPartitionEventBatch([valid1, spoofed, valid2], INSTALLATION);
  assert.equal(partition.spoofed, true);

  const res = await processEventBatch(mock.client, INSTALLATION, [valid1, spoofed, valid2], '127.0.0.1');
  assert.equal(res.status, 403);
  assert.equal(mock.rpcCalls.length, 0);
  assert.equal(mock.storedEvents.length, 0);
});

console.log('\n======================================================================');
if (failed === 0) {
  console.log(`ALL ${passed} PORTAL C-2 TESTS PASSED!`);
  console.log('======================================================================\n');
} else {
  console.error(`${failed} of ${passed + failed} PORTAL C-2 TESTS FAILED!`);
  console.log('======================================================================\n');
  process.exit(1);
}
