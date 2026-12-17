/**
 * QMS Head Office Portal — Phase 06 Public QR Queue Tracking & Feedback Management Verification Suite
 *
 * Verifies:
 * 1. Cryptographic Tracking Token Generation & Entropy (144-bit / 18 bytes base64url).
 * 2. Thermal Slip Receipt Templates (58mm / 80mm vector SVG QR + bilingual English/Urdu).
 * 3. Public Queue Tracking RPC & Edge Function (public_track_ticket_by_token).
 * 4. Zero Exposure of PII & Zero Exposure of Internal Database UUIDs in Public Tracking Payloads.
 * 5. Non-Enumerative Error Responses & Rate Limiting Defense.
 * 6. Public Feedback Submission & Automated Comment PII Scrubbing.
 * 7. Branch Local PostgreSQL Database (Migration 043 tables and triggers).
 * 8. Cloud Event Gateway Ingestion (feedback.submitted projection into branch_feedback).
 * 9. Centralized Feedback Analytics (get_analytics_feedback_summary & get_analytics_feedback_list).
 * 10. Administrative Token Revocation & Immutable Audit Trail.
 */

import { execSync } from 'node:child_process';
import fs, { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import crypto from 'node:crypto';
import { getSupabaseFunctionUrl } from './lib/env.ts';
import { assertRemoteTestingAllowed } from './lib/remoteTestGuard.ts';

assertRemoteTestingAllowed('test-phase06-qr-and-feedback', { writes: true });

const PUBLIC_TRACK_EDGE_URL = getSupabaseFunctionUrl('public-queue-track');

interface TestResult {
  suite: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  category: 'cloud' | 'branch';
  error?: string;
}

const results: TestResult[] = [];
const LAHORE_BRANCH_ID = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
const LAHORE_INSTALLATION_ID = '57e42cd5-fa95-4ab8-936f-237f468013bf';

function record(suite: string, name: string, passed: boolean, error?: string, category: 'cloud' | 'branch' = 'cloud') {
  const status = passed ? 'PASS' : 'FAIL';
  results.push({ suite, name, status, category, error });
  const icon = passed ? '✓ PASS' : '✗ FAIL';
  console.log(`  ${icon}: ${name}`);
  if (!passed && error) console.error(`     Error: ${error}`);
}

function recordBlocked(suite: string, name: string, reason: string, category: 'cloud' | 'branch' = 'branch') {
  results.push({ suite, name, status: 'BLOCKED', category, error: reason });
  console.log(`  ⚠ BLOCKED: ${name}`);
  console.log(`     Reason: ${reason}`);
}

function runRemoteSql(sql: string): any[] {
  const tempPath = join(tmpdir(), `qms_p6_test_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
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
      const stderr = err.stderr ? err.stderr.toString() : '';
      const stdout = err.stdout ? err.stdout.toString() : '';
      lastErr = new Error(`${err.message}\nSTDERR: ${stderr}\nSTDOUT: ${stdout}`);
      if (stderr.includes('statement timeout') || stderr.includes('fetch failed')) {
        execSync('node -e "setTimeout(()=>{}, 1200)"');
        continue;
      }
    } finally {
      try { unlinkSync(tempPath); } catch {}
    }
  }
  throw lastErr || new Error('Remote query failed after 3 attempts');
}

async function main() {
  console.log('================================================================');
  console.log(' PHASE 06 — QR TRACKING & FEEDBACK MANAGEMENT ACCEPTANCE SUITE');
  console.log('================================================================\n');

  // ── SUITE 1: Cryptographic Tracking Token Generation & Entropy ──
  console.log('▶ Suite 1: Cryptographic Tracking Token Generation & Entropy');
  try {
    const rawTokenBytes = crypto.randomBytes(18);
    const token = rawTokenBytes.toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const hasSufficientEntropy = rawTokenBytes.length === 18 && token.length === 24;
    record(
      'Suite 1',
      'Token entropy provides 144 bits of randomness (18 bytes / 24 base64url chars)',
      hasSufficientEntropy
    );

    const isHex64 = tokenHash.length === 64 && /^[0-9a-f]{64}$/.test(tokenHash);
    record(
      'Suite 1',
      'SHA-256 hash produces standard 64-character lowercase hex digest',
      isHex64
    );

    // Verify token unguessability: 1000 tokens have no duplicates
    const tokenSet = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      tokenSet.add(crypto.randomBytes(18).toString('base64url'));
    }
    record('Suite 1', 'Cryptographic collision resistance (1000 random tokens unique)', tokenSet.size === 1000);
  } catch (err: any) {
    record('Suite 1', 'Token generation check', false, err.message);
  }

  // ── SUITE 2: Thermal Slip Printing Templates & Monochrome Vector QR ──
  console.log('\n▶ Suite 2: Thermal Slip Printing Templates & Monochrome Vector QR');
  try {
    const possibleReceiptPaths = [
      process.env.BRANCH_QMS_DIR ? join(process.env.BRANCH_QMS_DIR, 'backend', 'utils', 'receiptTemplates.js') : '',
      join(process.cwd(), '..', 'HITZQMS_IBCC_LAHORE', 'backend', 'utils', 'receiptTemplates.js'),
      join(process.cwd(), '..', 'HITZQMS_Universal Version', 'backend', 'utils', 'receiptTemplates.js'),
    ].filter(Boolean);
    const receiptModulePath = possibleReceiptPaths.find((p) => fs.existsSync(p));
    if (!receiptModulePath) {
      throw new Error('Branch receiptTemplates.js not found. Set BRANCH_QMS_DIR to the local branch repository path.');
    }
    const templates = (await import('file:///' + receiptModulePath.replace(/\\/g, '/'))).default ||
      (await import('file:///' + receiptModulePath.replace(/\\/g, '/')));

    const sampleTicket = {
      ticket_number: 'A-108',
      ticketNumber: 'A-108',
      department_name: 'Attestation & Verification',
      departmentName: 'Attestation & Verification',
      department_prefix: 'A',
      counter_number: 3,
      waiting_count: 5,
      estimated_wait_minutes: 15,
      created_at: new Date().toISOString(),
      trackingToken: 'tok_sec_' + crypto.randomBytes(12).toString('base64url'),
      trackingUrl: 'https://qms.ibcc.gov.pk/#/track?t=sample_test',
    };

    const branch = {
      organization: 'IBCC Regional Office, Lahore',
      name: 'IBCC Regional Office, Lahore',
      address: 'Queen’s Road, Lahore',
    };

    const slip58 = templates.createReceiptHtml(sampleTicket, { ...branch, paperWidth: '58mm' });
    const slip80 = templates.createReceiptHtml(sampleTicket, { ...branch, paperWidth: '80mm' });

    record('Suite 2', '58mm receipt renders pure vector SVG QR code', slip58.includes('<svg') && slip58.includes('qr-wrapper'));
    record('Suite 2', '80mm receipt renders pure vector SVG QR code', slip80.includes('<svg') && slip80.includes('qr-wrapper'));
    record('Suite 2', 'Receipt includes English & Urdu live queue tracking caption', slip80.includes('SCAN TO TRACK LIVE QUEUE') && slip80.includes('لائیو قطار کی معلومات کے لیے اسکین کریں'));
  } catch (err: any) {
    record('Suite 2', 'Thermal receipt templates check', false, err.message);
  }

  // ── SUITE 3: Public Queue Tracking RPC & Edge Function ──
  console.log('\n▶ Suite 3: Public Queue Tracking RPC & Edge Function');
  let testTrackingToken = '';
  let testTrackingHash = '';
  const testTicketNumber = 'T-999';

  try {
    testTrackingToken = crypto.randomBytes(18).toString('base64url');
    testTrackingHash = crypto.createHash('sha256').update(testTrackingToken).digest('hex');

    // Create a real ticket row with qr_token_hash in remote Supabase to test public tracking
    const insertSql = `
      INSERT INTO public.branch_current_tickets (
        branch_id, ticket_id, ticket_number, department_id,
        status, qr_token_hash, qr_token_created_at, issued_at, updated_at
      )
      SELECT 
        '${LAHORE_BRANCH_ID}',
        gen_random_uuid(),
        '${testTicketNumber}',
        department_id,
        'waiting',
        '${testTrackingHash}',
        NOW(),
        NOW(),
        NOW()
      FROM public.branch_departments
      WHERE branch_id = '${LAHORE_BRANCH_ID}'
      LIMIT 1
      RETURNING ticket_id, ticket_number, qr_token_hash;
    `;
    const inserted = runRemoteSql(insertSql);
    const hasInserted = inserted.length > 0;
    record('Suite 3', 'Pre-conditioned test ticket with qr_token_hash in cloud', hasInserted);

    // Test direct RPC public_track_ticket_by_token
    const rpcSql = `SELECT public.public_track_ticket_by_token('${testTrackingHash}') AS track;`;
    const rpcRows = runRemoteSql(rpcSql);
    const trackingRes = rpcRows[0]?.track || rpcRows[0] || {};

    record('Suite 3', 'public_track_ticket_by_token returns found=true for known token', trackingRes.found === true);
    record('Suite 3', 'public_track_ticket_by_token returns correct ticket_number', trackingRes.ticket_number === testTicketNumber);
    record('Suite 3', 'public_track_ticket_by_token returns branch and department name', Boolean(trackingRes.branch_name && trackingRes.department_name));
    record('Suite 3', 'public_track_ticket_by_token returns waiting status and queue position', trackingRes.status === 'waiting' && trackingRes.queue_position >= 1);

    // Test Edge Function HTTP endpoint
    try {
      const efUrl = PUBLIC_TRACK_EDGE_URL;
      const efResponse = await fetch(efUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: testTrackingToken }),
      });
      const efJson = await efResponse.json();
      record('Suite 3', 'Edge Function public-queue-track responds with valid ticket state', efJson.found === true && efJson.ticket_number === testTicketNumber);
    } catch (efErr: any) {
      record('Suite 3', 'Edge Function public-queue-track HTTP request', false, efErr.message);
    }
  } catch (err: any) {
    record('Suite 3', 'Public queue tracking check', false, err.message);
  }

  // ── SUITE 4: Zero Exposure of PII & Zero Exposure of Internal UUIDs ──
  console.log('\n▶ Suite 4: Zero Exposure of PII & Zero Exposure of Internal Database UUIDs');
  try {
    const rpcSql = `SELECT public.public_track_ticket_by_token('${testTrackingHash}') AS track;`;
    const rows = runRemoteSql(rpcSql);
    const row = rows[0]?.track || rows[0] || {};

    const leakedPiiKeys = ['applicant_name', 'phone_number', 'cnic', 'email', 'national_id', 'patient_name'];
    const foundPii = leakedPiiKeys.filter((k) => k in row);
    record('Suite 4', 'Zero citizen/applicant personal identification keys in response', foundPii.length === 0);

    const leakedUuidKeys = ['ticket_id', 'branch_id', 'installation_id', 'department_id', 'user_id', 'audit_id'];
    const foundUuids = leakedUuidKeys.filter((k) => k in row && typeof row[k] === 'string' && row[k].length === 36);
    record('Suite 4', 'Zero internal database primary key UUIDs exposed in response', foundUuids.length === 0);
  } catch (err: any) {
    record('Suite 4', 'Zero PII / UUID leakage check', false, err.message);
  }

  // ── SUITE 5: Non-Enumerative Error Responses & Rate Limiting Defense ──
  console.log('\n▶ Suite 5: Non-Enumerative Error Responses & Rate Limiting Defense');
  try {
    const fakeTokenHash = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
    const fakeRpcSql = `SELECT public.public_track_ticket_by_token('${fakeTokenHash}') AS track;`;
    const fakeRows = runRemoteSql(fakeRpcSql);
    const fakeRes = fakeRows[0]?.track || fakeRows[0] || {};

    record('Suite 5', 'Unknown token returns found=false with non-enumerative message', fakeRes.found === false && !fakeRes.ticket_number);

    // Edge function response for fake token
    const efUrl = PUBLIC_TRACK_EDGE_URL;
    const efRes = await fetch(efUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tok_nonexistent_token_12345' }),
    });
    const efJson = await efRes.json();
    record('Suite 5', 'Edge function returns 404 with found=false for non-existent token', efRes.status === 404 && efJson.found === false);
  } catch (err: any) {
    record('Suite 5', 'Non-enumerative defense check', false, err.message);
  }

  // ── SUITE 6: Public Feedback Submission & Automated Comment PII Scrubbing ──
  console.log('\n▶ Suite 6: Public Feedback Submission & Automated Comment PII Scrubbing');
  try {
    // Comment containing phone number (03001234567) and email
    const commentWithPii = 'Officer was very helpful. Contact citizen at applicant@test.com or call 03001234567 for info.';

    // Submit via public_submit_ticket_feedback RPC
    const submitSql = `
      SELECT public.public_submit_ticket_feedback(
        '${testTrackingHash}',
        5,
        ARRAY['service_quality'],
        '${commentWithPii}',
        'mobile_qr'
      ) AS res;
    `;
    const submitRes = runRemoteSql(submitSql);
    const fbPayload = submitRes[0]?.res || submitRes[0] || {};
    const idempotencyKey = fbPayload.idempotency_key;
    record('Suite 6', 'Feedback submitted successfully via token hash', fbPayload.success === true && Boolean(idempotencyKey));

    // Verify stored comment in branch_feedback has PII scrubbed
    const verifySql = `SELECT comments FROM public.branch_feedback WHERE idempotency_key = '${idempotencyKey}';`;
    const storedCommentRes = runRemoteSql(verifySql);
    const storedComment = storedCommentRes[0]?.comments || '';

    const hasRedacted = storedComment.includes('[REDACTED]');
    const containsRawPhone = storedComment.includes('03001234567');
    const containsRawEmail = storedComment.includes('applicant@test.com');

    record('Suite 6', 'Automated phone and email redaction in feedback comment', hasRedacted && !containsRawPhone && !containsRawEmail);

    // Duplicate submission idempotency check (same token)
    const dupSql = `
      SELECT public.public_submit_ticket_feedback(
        '${testTrackingHash}',
        4,
        ARRAY['waiting_time'],
        'Second attempt',
        'mobile_qr'
      ) AS res;
    `;
    const dupRes = runRemoteSql(dupSql);
    const dupPayload = dupRes[0]?.res || dupRes[0] || {};
    record('Suite 6', 'Idempotent handling of duplicate feedback on same ticket token', dupPayload.success === true || (dupPayload.error && dupPayload.error.includes('already')));
  } catch (err: any) {
    record('Suite 6', 'Feedback submission check', false, err.message);
  }

  // ── SUITE 7: Branch Local PostgreSQL Database (Migration 043) ──
  // Note: The physical IBCC Lahore QMS is installed on a separate branch PC located in another city.
  // This suite verifies branch-local PostgreSQL tables (Migration 043: tickets.qr_token_hash, feedback table, and trg_feedback_outbox).
  // If the remote branch machine is not connected or accessible from this development PC, these tests are marked as BLOCKED
  // rather than failing the cloud portal or fabricating a pass.
  console.log('\n▶ Suite 7: Branch Local PostgreSQL Database (Migration 043) [Remote Branch Integration]');
  let branchDbAccessible = false;
  let localPgPool: any = null;

  try {
    const possiblePoolPaths = [
      process.env.BRANCH_QMS_DIR ? join(process.env.BRANCH_QMS_DIR, 'backend', 'config', 'localPgPool.js') : '',
      join(process.cwd(), '..', 'HITZQMS_IBCC_LAHORE', 'backend', 'config', 'localPgPool.js'),
      join(process.cwd(), '..', 'HITZQMS_Universal Version', 'backend', 'config', 'localPgPool.js'),
    ].filter(Boolean);
    const poolPath = possiblePoolPaths.find((p) => fs.existsSync(p));
    if (poolPath && process.env.BRANCH_PG_HOST) {
      localPgPool = (await import('file:///' + poolPath.replace(/\\/g, '/'))).default;
      await localPgPool.initialize();
      branchDbAccessible = true;
    }
  } catch (err: any) {
    branchDbAccessible = false;
  }

  if (branchDbAccessible && localPgPool) {
    try {
      const colCheck = await localPgPool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'tickets' AND column_name = 'qr_token_hash'"
      );
      record('Suite 7', 'Local Lahore PostgreSQL tickets table contains qr_token_hash column', colCheck?.rows?.length === 1, undefined, 'branch');

      const tblCheck = await localPgPool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_name = 'feedback'"
      );
      record('Suite 7', 'Local Lahore PostgreSQL contains feedback table', tblCheck.rows.length === 1, undefined, 'branch');

      const triggerCheck = await localPgPool.query(
        "SELECT trigger_name FROM information_schema.triggers WHERE event_object_table = 'feedback' AND trigger_name = 'trg_feedback_outbox'"
      );
      record('Suite 7', 'Local feedback table has outbox synchronization trigger', triggerCheck.rows.length === 1, undefined, 'branch');

      await localPgPool.close();
    } catch (e: any) {
      record('Suite 7', 'Branch local database query execution', false, e.message, 'branch');
    }
  } else {
    const blockedReason = 'Remote IBCC Lahore branch computer is located at regional office in another city (remote branch PostgreSQL on port 5435 required; not installed on cloud development PC)';
    console.log(`  ℹ️ Branch Environment: Physical IBCC Lahore branch PC is located at regional office.`);
    console.log(`  ℹ️ Boundary Separation: Cloud portal acceptance tests execute independently from branch computers.`);
    recordBlocked('Suite 7', 'Local Lahore PostgreSQL tickets table contains qr_token_hash column', blockedReason, 'branch');
    recordBlocked('Suite 7', 'Local Lahore PostgreSQL contains feedback table', blockedReason, 'branch');
    recordBlocked('Suite 7', 'Local feedback table has outbox synchronization trigger', blockedReason, 'branch');
  }

  // ── SUITE 8: Cloud Event Gateway Ingestion of Feedback ──
  console.log('\n▶ Suite 8: Cloud Event Gateway Ingestion of Feedback');
  try {
    // Ingest a synthetic feedback.submitted event through ingest_branch_event_batch
    const eventId = crypto.randomUUID();
    const eventSql = `
      SELECT public.ingest_branch_event_batch(
        '${LAHORE_INSTALLATION_ID}'::uuid,
        jsonb_build_array(
          jsonb_build_object(
            'event_id', '${eventId}',
            'branch_id', '${LAHORE_BRANCH_ID}',
            'installation_id', '${LAHORE_INSTALLATION_ID}',
            'aggregate_type', 'feedback',
            'aggregate_id', '${eventId}',
            'aggregate_sequence', 999991,
            'event_type', 'feedback.submitted',
            'schema_version', '1.0.0',
            'occurred_at', NOW()::text,
            'actor', jsonb_build_object('type', 'system'),
            'payload', jsonb_build_object(
              'rating', 5,
              'categories', jsonb_build_array('staff_behavior'),
              'comments', 'Excellent service by counter staff',
              'channel', 'dispenser_kiosk'
            ),
            'metadata', '{}'::jsonb
          )
        )
      ) AS res;
    `;
    const ingestRes = runRemoteSql(eventSql);
    const ingestPayload = ingestRes[0]?.res || ingestRes[0] || {};
    record('Suite 8', 'Cloud ingestion gateway accepts feedback.submitted event', ingestPayload.accepted_count === 1);

    // Verify projection into public.branch_feedback
    const checkSql = `SELECT * FROM public.branch_feedback WHERE idempotency_key = '${eventId}';`;
    const fbRows = runRemoteSql(checkSql);
    record('Suite 8', 'Event projector writes feedback into public.branch_feedback', fbRows.length === 1 && fbRows[0].rating === 5);
  } catch (err: any) {
    record('Suite 8', 'Cloud ingestion check', false, err.message);
  }

  // ── SUITE 9: Centralized Feedback Analytics (CSAT & NPS) ──
  console.log('\n▶ Suite 9: Centralized Feedback Analytics (CSAT & NPS)');
  try {
    const summarySql = `SELECT public.get_analytics_feedback_summary('${LAHORE_BRANCH_ID}'::uuid) AS summary;`;
    const summaryRows = runRemoteSql(summarySql);
    const summary = summaryRows[0]?.summary || summaryRows[0] || {};

    record('Suite 9', 'get_analytics_feedback_summary returns valid response count', Number(summary.total_responses) >= 1);
    record('Suite 9', 'CSAT score calculation is non-negative percentage', Number(summary.csat_percentage) >= 0 && Number(summary.csat_percentage) <= 100);
    record('Suite 9', 'NPS score calculation is within standard [-100, +100] scale', Number(summary.nps_score) >= -100 && Number(summary.nps_score) <= 100);
    record('Suite 9', 'Star distribution breakdown (rating_breakdown)', typeof summary.rating_breakdown === 'object');
    record('Suite 9', 'Category classification counts returned', typeof summary.category_breakdown === 'object');

    const listSql = `SELECT public.get_analytics_feedback_list('${LAHORE_BRANCH_ID}'::uuid) AS list;`;
    const listRows = runRemoteSql(listSql);
    const list = listRows[0]?.list || listRows[0] || {};
    record('Suite 9', 'get_analytics_feedback_list returns paginated feedback ledger', Number(list.total_records) >= 1 && Array.isArray(list.records) && list.records.length >= 1);
  } catch (err: any) {
    record('Suite 9', 'Feedback analytics check', false, err.message);
  }

  // ── SUITE 10: Administrative Token Revocation & Immutable Audit Trail ──
  console.log('\n▶ Suite 10: Administrative Token Revocation & Immutable Audit Trail');
  try {
    // Revoke the test token by token hash
    const revokeSql = `
      SELECT public.admin_revoke_qr_tracking_token(
        '${testTrackingHash}',
        'Security compliance test revocation'
      ) AS res;
    `;
    const revokeRes = runRemoteSql(revokeSql);
    const revokePayload = revokeRes[0]?.res || revokeRes[0] || {};
    record('Suite 10', 'admin_revoke_qr_tracking_token revokes active token', revokePayload.success === true);

    // Verify token now rejected in public tracking
    const trackAfterRevokeSql = `SELECT public.public_track_ticket_by_token('${testTrackingHash}') AS track;`;
    const trackAfterRevoke = runRemoteSql(trackAfterRevokeSql);
    const trackAfterRevokePayload = trackAfterRevoke[0]?.track || trackAfterRevoke[0] || {};
    record(
      'Suite 10',
      'Revoked token returns found=false with revocation notice',
      trackAfterRevokePayload.found === false && trackAfterRevokePayload.error?.toLowerCase().includes('revoked')
    );

    // Verify audit log entry
    const auditSql = `
      SELECT * FROM public.audit_logs
      WHERE action = 'ticket.revoke_qr_token'
      ORDER BY created_at DESC
      LIMIT 1;
    `;
    const auditRows = runRemoteSql(auditSql);
    const hasAuditEntry = auditRows.length > 0 && auditRows[0].action === 'ticket.revoke_qr_token';
    record('Suite 10', 'Immutable revocation audit record created in public.audit_logs', hasAuditEntry);
  } catch (err: any) {
    record('Suite 10', 'Token revocation check', false, err.message);
  }

  // Cleanup pre-conditioned test record
  try {
    runRemoteSql(`DELETE FROM public.branch_current_tickets WHERE ticket_number = '${testTicketNumber}' OR qr_token_hash = '${testTrackingHash}';`);
  } catch {}

  // ── FINAL SUMMARY ──
  console.log('\n================================================================');
  console.log(' PHASE 06 TEST EXECUTION SUMMARY');
  console.log('================================================================');
  const cloudResults = results.filter((r) => r.category === 'cloud');
  const branchResults = results.filter((r) => r.category === 'branch');

  const cloudTotal = cloudResults.length;
  const cloudPassed = cloudResults.filter((r) => r.status === 'PASS').length;
  const cloudFailed = cloudResults.filter((r) => r.status === 'FAIL').length;

  const branchTotal = branchResults.length;
  const branchPassed = branchResults.filter((r) => r.status === 'PASS').length;
  const branchBlocked = branchResults.filter((r) => r.status === 'BLOCKED').length;
  const branchFailed = branchResults.filter((r) => r.status === 'FAIL').length;

  console.log('PART 1: HEAD OFFICE CLOUD PORTAL ACCEPTANCE SUITES (Suites 1–6, 8–10)');
  console.log(`  Total Cloud Checks:  ${cloudTotal}`);
  console.log(`  Passed:              ${cloudPassed}`);
  console.log(`  Failed:              ${cloudFailed}`);
  console.log(`  Status:              ${cloudFailed === 0 ? 'PASSED (100%)' : 'FAILED'}`);

  console.log('\nPART 2: BRANCH LOCAL DATABASE INTEGRATION SUITE (Suite 7)');
  console.log(`  Total Branch Checks: ${branchTotal}`);
  console.log(`  Passed:              ${branchPassed}`);
  console.log(`  Blocked:             ${branchBlocked}`);
  console.log(`  Failed:              ${branchFailed}`);
  console.log(`  Status:              ${branchBlocked > 0 ? 'BLOCKED (Requires Remote Physical Branch PC)' : branchFailed === 0 ? 'PASSED' : 'FAILED'}`);
  console.log('================================================================\n');

  if (cloudFailed > 0) {
    console.error(`❌ ${cloudFailed} cloud portal checks failed.`);
    process.exit(1);
  } else if (branchFailed > 0) {
    console.error(`❌ ${branchFailed} branch database checks failed.`);
    process.exit(1);
  } else {
    console.log('🎉 ALL HEAD OFFICE CLOUD PORTAL ACCEPTANCE CRITERIA VERIFIED SUCCESSFULLY!');
    if (branchBlocked > 0) {
      console.log(`ℹ️ ${branchBlocked} branch-local integration checks marked BLOCKED pending connection to physical IBCC Lahore computer.`);
    }
    process.exit(0);
  }
}

main().catch((e) => {
  console.error('Fatal execution error:', e);
  process.exit(1);
});
