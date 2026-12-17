/**
 * QMS Head Office Portal — Branch Heartbeat & Daily Operations PG Suite
 *
 * Strictly local (ephemeral PostgreSQL, full migration replay). Verifies:
 *   1. `record_branch_heartbeat` is service_role-only, updates only heartbeat
 *      telemetry (never `updated_at`, events, projections or summaries), and
 *      enforces revoked / suspended / downgrade / unknown-installation checks
 *      with the same SQLSTATEs as `ingest_branch_event_batch`.
 *   2. A v1 -> v2 heartbeat still ratchets the protocol (delegated path).
 *   3. A heartbeat never blocks behind an in-flight sync batch holding the
 *      installation row lock (SKIP LOCKED => coalesced, immediate return).
 *   4. Branch connectivity uses the 45-second heartbeat window.
 *   5. Daily summaries are duplicate-proof (repeated / re-ordered completion
 *      events, skip -> complete) and keyed by Asia/Karachi midnight.
 *   6. Executive metrics, monitoring cards and department monitoring report
 *      the selected Karachi day only (no lifetime totals), with branch isolation.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import {
  EphemeralLocalPostgres,
  asAuthenticated,
  bootstrapSupabaseShims,
  createRecorder,
  replayMigrationChain,
  sqlLiteral,
} from './lib/localSupabase.ts';

const BRANCH_A = '11111111-aaaa-4aaa-8aaa-000000000001';
const BRANCH_B = '11111111-bbbb-4bbb-8bbb-000000000002';
const INST_A = '22222222-aaaa-4aaa-8aaa-000000000001';
const INST_B = '22222222-bbbb-4bbb-8bbb-000000000002';
const INST_REVOKED = '22222222-cccc-4ccc-8ccc-000000000003';
const INST_SUSPENDED = '22222222-dddd-4ddd-8ddd-000000000004';
const INST_V2 = '22222222-eeee-4eee-8eee-000000000005';
const DEPT_A = '33333333-aaaa-4aaa-8aaa-000000000001';
const ADMIN = '44444444-aaaa-4aaa-8aaa-000000000001';
const MEMBER_B = '44444444-bbbb-4bbb-8bbb-000000000002';

type RpcResult = { data: Record<string, unknown> | null; error: { message: string; code?: string } | null };

function serviceRpc(pg: EphemeralLocalPostgres, callSql: string): RpcResult {
  return pg.queryJsonWithPgError<Record<string, unknown>>(`
    begin;
    set local role service_role;
    select set_config('request.jwt.claims', '{"role":"service_role"}', true);
    do $$
    declare v_res jsonb;
    begin
      v_res := ${callSql};
      perform set_config('app.last_rpc_result', v_res::text, true);
    exception when others then
      raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
    end;
    $$;
    select current_setting('app.last_rpc_result');
    commit;
  `);
}

function heartbeat(pg: EphemeralLocalPostgres, inst: string, proto = 1): RpcResult {
  return serviceRpc(pg, `public.record_branch_heartbeat(${sqlLiteral(inst)}::uuid, '10.0.0.9', ${proto})`);
}

function ingest(pg: EphemeralLocalPostgres, inst: string, events: unknown[], proto = 1): RpcResult {
  return serviceRpc(
    pg,
    `public.ingest_branch_event_batch(${sqlLiteral(inst)}::uuid, ${sqlLiteral(JSON.stringify(events))}::jsonb, '10.0.0.9', ${proto})`,
  );
}

let seqCounter = 0;
function ticketEvent(
  ticketId: string,
  seq: number,
  eventType: string,
  occurredAt: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  seqCounter += 1;
  return {
    event_id: randomUUID(),
    branch_id: BRANCH_A,
    installation_id: INST_A,
    aggregate_type: 'ticket',
    aggregate_id: ticketId,
    aggregate_sequence: seq,
    event_type: eventType,
    schema_version: '1.0.0',
    occurred_at: occurredAt,
    actor: { type: 'user', username: 'operator1' },
    metadata: { timezone: 'Asia/Karachi' },
    payload: {
      ticket_id: ticketId,
      ticket_number: `A${String(seqCounter).padStart(3, '0')}`,
      department_id: DEPT_A,
      ...extra,
    },
  };
}

function summary(pg: EphemeralLocalPostgres, branch: string, date: string) {
  return pg.queryJson<Record<string, number> | null>(`
    select coalesce((
      select jsonb_build_object(
        'issued', total_tickets_issued,
        'called', total_tickets_called,
        'completed', total_tickets_completed,
        'skipped', total_tickets_skipped,
        'wait_total', total_wait_duration_seconds,
        'avg_wait', avg_wait_duration_seconds
      )
      from public.branch_daily_summaries
      where branch_id = ${sqlLiteral(branch)}::uuid and summary_date = ${sqlLiteral(date)}::date
    ), 'null'::jsonb)::text;
  `);
}

function karachiDate(offsetDays = 0): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
}

/** ISO instant at a Karachi wall-clock time on a Karachi date. */
function pkt(date: string, time: string): string {
  return new Date(`${date}T${time}+05:00`).toISOString();
}

async function main() {
  console.log('\n======================================================================');
  console.log(' HEAD OFFICE PORTAL — BRANCH HEARTBEAT & DAILY OPERATIONS PG SUITE');
  console.log('======================================================================\n');

  const pg = await EphemeralLocalPostgres.create('qms-heartbeat-daily-');
  const { results, check } = createRecorder();
  const SUITE = 'heartbeat-daily';

  try {
    pg.start();
    bootstrapSupabaseShims(pg);
    replayMigrationChain(pg);

    pg.execSql(`
      insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
        ('${ADMIN}', 'admin@example.test', now(), '{}'::jsonb),
        ('${MEMBER_B}', 'member-b@example.test', now(), '{}'::jsonb)
      on conflict (id) do nothing;
      insert into public.branches (id, code, name, status, timezone) values
        ('${BRANCH_A}', 'HB_A', 'Heartbeat Alpha', 'active', 'Asia/Karachi'),
        ('${BRANCH_B}', 'HB_B', 'Heartbeat Beta', 'active', 'Asia/Karachi');
      insert into public.global_user_roles (user_id, role) values ('${ADMIN}', 'super_admin')
      on conflict do nothing;
      insert into public.branch_memberships (user_id, branch_id, role, is_active)
      values ('${MEMBER_B}', '${BRANCH_B}', 'branch_operator', true)
      on conflict do nothing;
      insert into public.branch_installations (
        id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash, revoked_at, sync_protocol_version
      ) values
        ('${INST_A}', '${BRANCH_A}', 'hb-a', 'Alpha Server', 'active', 'inst_live_hba', repeat('1', 64), null, 1),
        ('${INST_B}', '${BRANCH_B}', 'hb-b', 'Beta Server', 'active', 'inst_live_hbb', repeat('2', 64), null, 1),
        ('${INST_REVOKED}', '${BRANCH_B}', 'hb-r', 'Revoked', 'revoked', 'inst_live_hbr', repeat('3', 64), now(), 1),
        ('${INST_SUSPENDED}', '${BRANCH_B}', 'hb-s', 'Suspended', 'suspended', 'inst_live_hbs', repeat('4', 64), null, 1),
        ('${INST_V2}', '${BRANCH_A}', 'hb-v2', 'V2 Server', 'active', 'inst_live_hbv', repeat('5', 64), null, 2);
      insert into public.branch_departments (branch_id, department_id, name, code, prefix, active)
      values ('${BRANCH_A}', '${DEPT_A}', 'Attestation', 'ATT', 'A', true);
    `);

    // ------------------------------------------------------------------
    await check(SUITE, '1. record_branch_heartbeat is service_role-only and SECURITY DEFINER', () => {
      const acl = pg.queryJson<Record<string, boolean>>(`
        select jsonb_build_object(
          'anon', has_function_privilege('anon', 'public.record_branch_heartbeat(uuid,text,integer,jsonb)', 'EXECUTE'),
          'auth', has_function_privilege('authenticated', 'public.record_branch_heartbeat(uuid,text,integer,jsonb)', 'EXECUTE'),
          'service', has_function_privilege('service_role', 'public.record_branch_heartbeat(uuid,text,integer,jsonb)', 'EXECUTE'),
          'secdef', (select prosecdef from pg_proc where oid = 'public.record_branch_heartbeat(uuid,text,integer,jsonb)'::regprocedure)
        )::text;
      `);
      assert.deepEqual(acl, { anon: false, auth: false, service: true, secdef: true });
    });

    await check(SUITE, '2. Heartbeat updates only last_heartbeat_at / IP (no updated_at, events, summaries)', () => {
      pg.execSql(`update public.branch_installations set updated_at = '2026-01-01T00:00:00Z', last_heartbeat_at = null where id = '${INST_A}';`);
      const before = pg.queryJson<Record<string, number>>(`
        select jsonb_build_object(
          'events', (select count(*) from public.ingested_events),
          'summaries', (select count(*) from public.branch_daily_summaries)
        )::text;
      `);
      const res = heartbeat(pg, INST_A);
      assert.equal(res.error, null, res.error?.message);
      assert.equal(res.data?.success, true);
      assert.equal(res.data?.heartbeat_recorded, true);
      assert.equal(res.data?.heartbeat_mode, 'recorded');
      const row = pg.queryJson<Record<string, unknown>>(`
        select jsonb_build_object(
          'hb_set', last_heartbeat_at is not null,
          'updated_at_unchanged', updated_at = '2026-01-01T00:00:00Z'::timestamptz,
          'ip', last_ip_address,
          'telemetry_hb', (select last_heartbeat_at is not null from public.branch_installation_telemetry where installation_id = '${INST_A}'),
          'events', (select count(*) from public.ingested_events),
          'summaries', (select count(*) from public.branch_daily_summaries)
        )::text
        from public.branch_installations where id = '${INST_A}';
      `);
      assert.equal(row.hb_set, true);
      assert.equal(row.updated_at_unchanged, true);
      assert.equal(row.ip, '10.0.0.9');
      assert.equal(row.telemetry_hb, true, 'Sanitized realtime telemetry must mirror the heartbeat');
      assert.equal(row.events, before.events);
      assert.equal(row.summaries, before.summaries);
    });

    await check(SUITE, '3. Heartbeat lifecycle & ratchet errors match ingest SQLSTATEs', () => {
      assert.equal(heartbeat(pg, randomUUID()).error?.code, '40100');
      assert.equal(heartbeat(pg, INST_REVOKED).error?.code, '40300');
      assert.equal(heartbeat(pg, INST_SUSPENDED).error?.code, '40301');
      const downgrade = heartbeat(pg, INST_V2, 1);
      assert.equal(downgrade.error?.code, '40303');
      assert.match(downgrade.error?.message ?? '', /SYNC_PROTOCOL_DOWNGRADE_REJECTED/);
      assert.equal(heartbeat(pg, INST_A, 3).error?.code, '22023');
    });

    await check(SUITE, '4. v1 -> v2 heartbeat ratchets protocol via the canonical batch path', () => {
      const res = heartbeat(pg, INST_B, 2);
      assert.equal(res.error, null, res.error?.message);
      assert.equal(res.data?.heartbeat_mode, 'protocol_upgrade');
      const v = pg.queryJson<{ v: number }>(`select jsonb_build_object('v', sync_protocol_version)::text from public.branch_installations where id = '${INST_B}';`);
      assert.equal(v.v, 2);
      // Subsequent v2 heartbeats use the fast path; v1 is now rejected.
      assert.equal(heartbeat(pg, INST_B, 2).data?.heartbeat_mode, 'recorded');
      assert.equal(heartbeat(pg, INST_B, 1).error?.code, '40303');
    });

    await check(SUITE, '5. Heartbeat never blocks behind an in-flight sync batch (SKIP LOCKED)', async () => {
      // Simulate an in-flight batch: hold FOR UPDATE on the installation row in another session.
      const psqlBin = join(pg.binDir, process.platform === 'win32' ? 'psql.exe' : 'psql');
      const holder = spawn(psqlBin, ['-h', '127.0.0.1', '-p', String(pg.port), '-U', 'postgres', '-d', 'postgres', '-q'], {
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      holder.stdin.write(`begin; select 1 from public.branch_installations where id = '${INST_A}' for update; select pg_sleep(20); commit;\n`);
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const lockHeld = pg.queryJson<{ held: boolean }>(`
          select jsonb_build_object('held', exists (
            select 1 from pg_locks l join pg_class c on c.oid = l.relation
            where c.relname = 'branch_installations' and l.mode = 'RowShareLock' and l.granted
          ))::text;
        `);
        assert.equal(lockHeld.held, true, 'Lock holder session must be active');
        const started = Date.now();
        const res = heartbeat(pg, INST_A);
        const elapsed = Date.now() - started;
        assert.equal(res.error, null, res.error?.message);
        assert.equal(res.data?.success, true);
        assert.equal(res.data?.heartbeat_mode, 'coalesced_with_inflight_sync');
        assert.ok(elapsed < 8000, `Heartbeat must not wait for the batch lock (took ${elapsed} ms)`);
      } finally {
        holder.kill();
        pg.execSql(`select pg_terminate_backend(pid) from pg_stat_activity where query like '%pg_sleep(20)%' and pid <> pg_backend_pid();`);
      }
    });

    await check(SUITE, '6. Connectivity uses the 45-second heartbeat window', () => {
      pg.execSql(`
        update public.branch_installations set last_heartbeat_at = now() - interval '20 seconds' where id = '${INST_A}';
        update public.branch_installations set last_heartbeat_at = now() - interval '90 seconds' where id = '${INST_B}';
      `);
      const cards = pg.queryJson<Array<{ branch_id: string; is_connected: boolean }>>(asAuthenticated(
        ADMIN,
        `select coalesce(jsonb_agg(jsonb_build_object('branch_id', branch_id, 'is_connected', is_connected)), '[]'::jsonb)::text
         from public.get_branch_monitoring_cards() where branch_id in ('${BRANCH_A}', '${BRANCH_B}');`,
      ));
      const byId = new Map(cards.map((c) => [c.branch_id, c.is_connected]));
      assert.equal(byId.get(BRANCH_A), true);
      assert.equal(byId.get(BRANCH_B), false, '90 s without heartbeat must be offline');
      const m = pg.queryJson<{ connected_branches: number }>(asAuthenticated(
        ADMIN,
        `select public.get_executive_metrics('${BRANCH_B}'::uuid, null)::text;`,
      ));
      assert.equal(m.connected_branches, 0);
    });

    const today = karachiDate(0);
    const yesterday = karachiDate(-1);
    const tDup = randomUUID();
    const tSkipThenDone = randomUUID();
    const tLate = randomUUID();
    const tToday = randomUUID();

    await check(SUITE, '7. Repeated / out-of-order completion events never double count', () => {
      const created = pkt(today, '09:00:00');
      const called = pkt(today, '09:05:00');
      const done = pkt(today, '09:10:00');
      let r = ingest(pg, INST_A, [
        ticketEvent(tDup, 1, 'ticket.created', created, { issued_at: created }),
        ticketEvent(tDup, 2, 'ticket.called', called, { issued_at: created, called_at: called, call_count: 1 }),
        ticketEvent(tDup, 3, 'ticket.completed', done, { issued_at: created, called_at: called, completed_at: done, wait_duration_seconds: 300 }),
      ]);
      assert.equal(r.error, null, r.error?.message);
      // A second, distinct completion event for the same ticket (replay with new event_id).
      r = ingest(pg, INST_A, [
        ticketEvent(tDup, 4, 'ticket.completed', done, { issued_at: created, called_at: called, completed_at: done, wait_duration_seconds: 300 }),
      ]);
      assert.equal(r.error, null, r.error?.message);
      // Exact duplicate event_id replay (offline resend) is idempotent too.
      const replay = ticketEvent(tDup, 5, 'ticket.completed', done, { issued_at: created, called_at: called, completed_at: done });
      ingest(pg, INST_A, [replay]);
      ingest(pg, INST_A, [replay]);
      const s = summary(pg, BRANCH_A, today);
      assert.ok(s);
      assert.equal(s.issued, 1);
      assert.equal(s.called, 1);
      assert.equal(s.completed, 1);
      assert.equal(Number(s.wait_total), 300);
      assert.equal(Number(s.avg_wait), 300);
    });

    await check(SUITE, '8. Skipped then completed ticket counts only as completed', () => {
      const created = pkt(today, '10:00:00');
      const r = ingest(pg, INST_A, [
        ticketEvent(tSkipThenDone, 1, 'ticket.created', created, { issued_at: created }),
        ticketEvent(tSkipThenDone, 2, 'ticket.skipped', pkt(today, '10:05:00'), { issued_at: created }),
        ticketEvent(tSkipThenDone, 3, 'ticket.completed', pkt(today, '10:20:00'), {
          issued_at: created, called_at: pkt(today, '10:15:00'), completed_at: pkt(today, '10:20:00'),
        }),
      ]);
      assert.equal(r.error, null, r.error?.message);
      const s = summary(pg, BRANCH_A, today);
      assert.ok(s);
      assert.equal(s.issued, 2);
      assert.equal(s.completed, 2);
      assert.equal(s.skipped, 0);
    });

    await check(SUITE, '9. Asia/Karachi midnight rollover and late offline sync land on the right day', () => {
      // Issued 23:59:30 PKT yesterday, completed 00:00:30 PKT today, synced late (offline buffer).
      const created = pkt(yesterday, '23:59:30');
      const done = pkt(today, '00:00:30');
      const r = ingest(pg, INST_A, [
        ticketEvent(tLate, 1, 'ticket.created', created, { issued_at: created }),
        ticketEvent(tLate, 2, 'ticket.completed', done, { issued_at: created, called_at: pkt(today, '00:00:10'), completed_at: done }),
      ]);
      assert.equal(r.error, null, r.error?.message);
      const y = summary(pg, BRANCH_A, yesterday);
      const t = summary(pg, BRANCH_A, today);
      assert.ok(y && t);
      assert.equal(y.issued, 1, 'Printed yesterday (PKT)');
      assert.equal(y.completed, 0);
      assert.equal(t.issued, 2, 'Today issued unchanged by the late ticket');
      assert.equal(t.completed, 3, 'Served today (PKT) after midnight');
    });

    await check(SUITE, '10. Executive metrics are per selected Karachi day (no lifetime totals)', () => {
      const created = pkt(today, '11:00:00');
      ingest(pg, INST_A, [ticketEvent(tToday, 1, 'ticket.created', created, { issued_at: created })]);
      const mToday = pg.queryJson<Record<string, number>>(asAuthenticated(
        ADMIN, `select public.get_executive_metrics('${BRANCH_A}'::uuid, '${today}'::date)::text;`,
      ));
      const mYesterday = pg.queryJson<Record<string, number>>(asAuthenticated(
        ADMIN, `select public.get_executive_metrics('${BRANCH_A}'::uuid, '${yesterday}'::date)::text;`,
      ));
      const mDefault = pg.queryJson<Record<string, number>>(asAuthenticated(
        ADMIN, `select public.get_executive_metrics('${BRANCH_A}'::uuid, null)::text;`,
      ));
      assert.equal(mToday.issued_today, 3);
      assert.equal(mToday.completed_today, 3);
      assert.equal(mToday.waiting_tickets, 1);
      assert.equal(mYesterday.issued_today, 1);
      assert.equal(mYesterday.completed_today, 0);
      assert.equal(mDefault.issued_today, mToday.issued_today, 'Default date must be today (PKT)');
      assert.equal(String(mToday.summary_date), today);
    });

    await check(SUITE, '11. Department monitoring counts only the selected Karachi day', () => {
      const rows = (date: string) => pg.queryJson<Array<Record<string, number>>>(asAuthenticated(
        ADMIN,
        `select coalesce(jsonb_agg(jsonb_build_object('waiting', waiting_tickets, 'completed', completed_tickets)), '[]'::jsonb)::text
         from public.get_department_monitoring('${BRANCH_A}'::uuid, '${date}'::date);`,
      ));
      const t = rows(today)[0];
      const y = rows(yesterday)[0];
      const old = rows(karachiDate(-30))[0];
      assert.deepEqual(t, { waiting: 1, completed: 3 });
      assert.deepEqual(y, { waiting: 0, completed: 0 });
      assert.deepEqual(old, { waiting: 0, completed: 0 }, 'Historical empty day must not show lifetime totals');
    });

    await check(SUITE, '12. Branch isolation: a branch member cannot read another branch\'s daily data', () => {
      const m = pg.queryJson<Record<string, number>>(asAuthenticated(
        MEMBER_B, `select public.get_executive_metrics('${BRANCH_A}'::uuid, '${today}'::date)::text;`,
      ));
      assert.equal(m.total_branches, 0);
      assert.equal(m.issued_today, 0);
      const d = pg.queryJson<unknown[]>(asAuthenticated(
        MEMBER_B,
        `select coalesce(jsonb_agg(t), '[]'::jsonb)::text from public.get_department_monitoring('${BRANCH_A}'::uuid, '${today}'::date) t;`,
      ));
      assert.equal(d.length, 0);
    });

    // ------------------------------------------------------------------
    // Cross-date consistency, delayed synchronization and replay
    // ------------------------------------------------------------------
    const d3 = karachiDate(-3);
    const d2 = karachiDate(-2);
    const d4 = karachiDate(-4);
    const tCross = randomUUID();
    const tOutOfOrder = randomUUID();
    const crossBatch1 = [
      ticketEvent(tCross, 1, 'ticket.created', pkt(d3, '10:00:00'), { issued_at: pkt(d3, '10:00:00') }),
      ticketEvent(tCross, 2, 'ticket.skipped', pkt(d3, '10:30:00'), { issued_at: pkt(d3, '10:00:00') }),
    ];
    const crossBatch2 = [
      ticketEvent(tCross, 3, 'ticket.completed', pkt(d2, '09:00:00'), {
        issued_at: pkt(d3, '10:00:00'),
        called_at: pkt(d2, '08:55:00'),
        completed_at: pkt(d2, '09:00:00'),
      }),
    ];

    await check(SUITE, '13a. Skipped on one Karachi day, completed the next: both days refresh', () => {
      let r = ingest(pg, INST_A, crossBatch1);
      assert.equal(r.error, null, r.error?.message);
      const before = summary(pg, BRANCH_A, d3);
      assert.ok(before);
      assert.equal(before.issued, 1);
      assert.equal(before.skipped, 1);

      // Next-day sync: the ticket is recalled and served on d2.
      r = ingest(pg, INST_A, crossBatch2);
      assert.equal(r.error, null, r.error?.message);
      const day3 = summary(pg, BRANCH_A, d3);
      const day2 = summary(pg, BRANCH_A, d2);
      assert.ok(day3 && day2);
      assert.equal(day3.issued, 1, 'Printed day keeps the ticket as issued');
      assert.equal(day3.skipped, 0, 'Historical day must drop the stale skipped count');
      assert.equal(day3.completed, 0);
      assert.equal(day2.issued, 0);
      assert.equal(day2.called, 1);
      assert.equal(day2.completed, 1, 'Served day counts the completion');
    });

    await check(SUITE, '13b. Delayed, out-of-order offline replay lands on the right day once', () => {
      // Offline outbox delivers the completion first, then the older create/call events.
      let r = ingest(pg, INST_A, [
        ticketEvent(tOutOfOrder, 3, 'ticket.completed', pkt(d4, '12:10:00'), {
          issued_at: pkt(d4, '12:00:00'),
          called_at: pkt(d4, '12:05:00'),
          completed_at: pkt(d4, '12:10:00'),
        }),
      ]);
      assert.equal(r.error, null, r.error?.message);
      r = ingest(pg, INST_A, [
        ticketEvent(tOutOfOrder, 1, 'ticket.created', pkt(d4, '12:00:00'), { issued_at: pkt(d4, '12:00:00') }),
        ticketEvent(tOutOfOrder, 2, 'ticket.called', pkt(d4, '12:05:00'), {
          issued_at: pkt(d4, '12:00:00'), called_at: pkt(d4, '12:05:00'), call_count: 1,
        }),
      ]);
      assert.equal(r.error, null, r.error?.message);
      const day4 = summary(pg, BRANCH_A, d4);
      assert.ok(day4);
      assert.equal(day4.issued, 1);
      assert.equal(day4.called, 1);
      assert.equal(day4.completed, 1);
      assert.equal(day4.skipped, 0);
      const status = pg.queryJson<{ status: string }>(`
        select jsonb_build_object('status', status)::text from public.branch_current_tickets
        where branch_id = '${BRANCH_A}' and ticket_id = '${tOutOfOrder}';
      `);
      assert.equal(status.status, 'completed', 'Stale older events must not regress the ticket');
    });

    await check(SUITE, '13c. Full replay of already-synced events changes no historical day', () => {
      const snapshot = () => [d4, d3, d2, yesterday, today].map((d) => summary(pg, BRANCH_A, d));
      const before = snapshot();
      ingest(pg, INST_A, crossBatch1);
      ingest(pg, INST_A, crossBatch2);
      ingest(pg, INST_A, [...crossBatch1, ...crossBatch2]);
      assert.deepEqual(snapshot(), before);
    });

    await check(SUITE, '13d. Historical days are isolated per branch', () => {
      assert.equal(summary(pg, BRANCH_B, d3), null, 'Branch B must have no summary for Branch A activity');
      const m = pg.queryJson<Record<string, number>>(asAuthenticated(
        MEMBER_B, `select public.get_executive_metrics(null, '${d2}'::date)::text;`,
      ));
      assert.equal(m.completed_today, 0);
    });

    await check(SUITE, '13. Summary rebuild is idempotent', () => {
      const before = summary(pg, BRANCH_A, today);
      pg.execSql(`select private.rebuild_branch_daily_summaries(null, null, null);`);
      pg.execSql(`select private.rebuild_branch_daily_summaries('${BRANCH_A}'::uuid, null, null);`);
      assert.deepEqual(summary(pg, BRANCH_A, today), before);
      for (const d of [d4, d3, d2]) {
        const s = summary(pg, BRANCH_A, d);
        pg.execSql(`select private.rebuild_branch_daily_summaries(null, '${d}'::date, '${d}'::date);`);
        assert.deepEqual(summary(pg, BRANCH_A, d), s, `Rebuild must not change ${d}`);
      }
    });
  } finally {
    pg.stop();
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\nSummary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
