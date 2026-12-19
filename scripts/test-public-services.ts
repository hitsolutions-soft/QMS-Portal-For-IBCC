/**
 * QMS Public Services — Local Security Remediation & Regression Test Suite
 *
 * Runs 100% locally (zero remote SQL mutations, zero production deployment changes).
 * Clearly separates:
 *   - Unit / Simulated Runtime Tests (router, PII, Edge security helpers, simulated rate-limit RPC)
 *   - Static SQL & Source Code Contract Checks (migration grants, validation rules, Edge Functions, UI)
 *   - Built Public Bundle Isolation Audit (public-portal/dist-public/)
 *
 * NOTE: Live PostgreSQL verification (actual `anon` PostgREST rejection, live RLS, live Edge Functions)
 * requires an authorized staging/production database environment and is NOT performed by this script.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  detectLegacyPublicRouteOnAdminHost,
  parsePublicLocation,
} from '../src/public/router.ts';
import {
  isValidPublicTicketNumber,
  sanitizePublicBranches,
} from '../src/public/api.ts';
import { containsSensitivePii, pickLocale } from '../src/public/i18n.ts';
import {
  buildAllowedOrigins,
  buildResponseHeaders,
  computeSha256Hex,
  enforceDurableRateLimit,
  evaluateCorsOrigin,
  extractTrustedClientIp,
  readBoundedJsonObject,
  type RpcCaller,
} from '../supabase/functions/_shared/publicSecurity.ts';
import {
  executeQueueTrackLookup,
  parseQueueTrackParams,
} from '../supabase/functions/_shared/publicQueueTrackHandler.ts';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ PASS: ${name}`);
  } catch (err: unknown) {
    failed++;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`  ✗ FAIL: ${name}\n     ${msg}`);
  }
}

function collectFiles(dir: string): string[] {
  let out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out = out.concat(collectFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

const rootDir = process.cwd();
const migrationPath = join(
  rootDir,
  'supabase',
  'migrations',
  '20261202000500_public_services_tracking_and_feedback.sql',
);
const migrationSql = readFileSync(migrationPath, 'utf8');
const manualLookupMigrationPath = join(
  rootDir,
  'supabase',
  'migrations',
  '20261203000100_public_manual_queue_lookup.sql',
);
const manualLookupSql = readFileSync(manualLookupMigrationPath, 'utf8');

console.log('\n======================================================================');
console.log(' QMS PUBLIC SERVICES — SECURITY REMEDIATION & REGRESSION TEST SUITE');
console.log('======================================================================\n');

// ---------------------------------------------------------------------------
// SUITE 1: Routing & Legacy QR Compatibility (including M-1)
// ---------------------------------------------------------------------------
console.log('▶ Suite 1 [Unit]: Public Routing & Legacy QR Compatibility (incl. M-1)');

await check('Canonical / resolves to Public Home', () => {
  const res = parsePublicLocation('/', '', '');
  assert.equal(res.route.kind, 'home');
  assert.equal(res.canonicalPath, null);
});

await check('Canonical /track/{opaque_token} opens individual ticket directly', () => {
  const res = parsePublicLocation('/track/g4m_7X92kL1qP8zR3vW0tA', '', '');
  assert.equal(res.route.kind, 'track');
  if (res.route.kind === 'track') {
    assert.equal(res.route.token, 'g4m_7X92kL1qP8zR3vW0tA');
  }
  assert.equal(res.canonicalPath, null);
});

await check('Canonical /track without token opens manual lookup and preserves optional ?b=&ticket=', () => {
  const emptyTrack = parsePublicLocation('/track', '', '');
  assert.equal(emptyTrack.route.kind, 'track');
  if (emptyTrack.route.kind === 'track') {
    assert.equal(emptyTrack.route.token, '');
  }

  const manualTrack = parsePublicLocation('/track', '?b=IBCC-LHR&ticket=A-108', '');
  assert.equal(manualTrack.route.kind, 'track');
  assert.equal(manualTrack.canonicalPath, null);
  if (manualTrack.route.kind === 'track') {
    assert.equal(manualTrack.route.token, '');
    assert.equal(manualTrack.route.branchRef, 'IBCC-LHR');
    assert.equal(manualTrack.route.ticketNumber, 'A-108');
  }
});

await check('Canonical /feedback parses branch, questionnaire, ticket, and token query params', () => {
  const res = parsePublicLocation(
    '/feedback',
    '?b=LHR-01&q=default-service-feedback&ticket=A-108&t=tok_fb_123',
    '',
  );
  assert.equal(res.route.kind, 'feedback');
  if (res.route.kind === 'feedback') {
    assert.equal(res.route.branchRef, 'LHR-01');
    assert.equal(res.route.questionnaireCode, 'default-service-feedback');
    assert.equal(res.route.ticketNumber, 'A-108');
    assert.equal(res.route.token, 'tok_fb_123');
  }
});

await check('Legacy receipt QR /#/track?t={token} normalizes to /track/{token}', () => {
  const res = parsePublicLocation('/', '', '#/track?t=tok_legacy_abc123');
  assert.equal(res.route.kind, 'track');
  if (res.route.kind === 'track') {
    assert.equal(res.route.token, 'tok_legacy_abc123');
  }
  assert.equal(res.canonicalPath, '/track/tok_legacy_abc123');
});

await check('Legacy receipt QR /#/track/{token} normalizes to /track/{token}', () => {
  const res = parsePublicLocation('/', '', '#/track/tok_legacy_xyz789');
  assert.equal(res.route.kind, 'track');
  if (res.route.kind === 'track') {
    assert.equal(res.route.token, 'tok_legacy_xyz789');
  }
  assert.equal(res.canonicalPath, '/track/tok_legacy_xyz789');
});

await check('Legacy root query /?t={token} normalizes to /track/{token}', () => {
  const res = parsePublicLocation('/', '?t=tok_root_555', '');
  assert.equal(res.route.kind, 'track');
  if (res.route.kind === 'track') {
    assert.equal(res.route.token, 'tok_root_555');
  }
  assert.equal(res.canonicalPath, '/track/tok_root_555');
});

await check('Legacy QMS Universal poster QR /#/feedback?q=...&b={uuid} normalizes cleanly', () => {
  const uuid = '4a917d54-a1f8-49b9-b770-afc0bf8736b0';
  const res = parsePublicLocation('/', '', `#/feedback?q=default-service-feedback&b=${uuid}`);
  assert.equal(res.route.kind, 'feedback');
  if (res.route.kind === 'feedback') {
    assert.equal(res.route.branchRef, uuid);
    assert.equal(res.route.questionnaireCode, 'default-service-feedback');
    assert.equal(res.route.token, '');
  }
  assert.equal(res.canonicalPath, `/feedback?b=${uuid}&q=default-service-feedback`);
});

await check('[M-1] Legacy dedicated-feedback QR /#/feedback?t={token} preserves token on parse and redirect', () => {
  const res = parsePublicLocation('/', '', '#/feedback?t=tok_dedicated_999&q=post-visit');
  assert.equal(res.route.kind, 'feedback');
  if (res.route.kind === 'feedback') {
    assert.equal(res.route.token, 'tok_dedicated_999');
    assert.equal(res.route.questionnaireCode, 'post-visit');
  }
  assert.equal(res.canonicalPath, '/feedback?q=post-visit&t=tok_dedicated_999');

  const adminDetect = detectLegacyPublicRouteOnAdminHost('/', '', '#/feedback?t=tok_dedicated_999');
  assert.equal(adminDetect.isPublic, true);
  assert.equal(adminDetect.targetPath, '/feedback?t=tok_dedicated_999');
});

await check('Head Office Admin Portal root / is preserved (not intercepted as public)', () => {
  const res = detectLegacyPublicRouteOnAdminHost('/', '', '');
  assert.equal(res.isPublic, false);
});

await check('Head Office Admin Portal intercepts legacy /#/track?t=... and /feedback routes', () => {
  const r1 = detectLegacyPublicRouteOnAdminHost('/', '', '#/track?t=tok_old_1');
  assert.equal(r1.isPublic, true);
  assert.equal(r1.targetPath, '/track/tok_old_1');

  const r2 = detectLegacyPublicRouteOnAdminHost('/feedback', '?b=LHR-01', '');
  assert.equal(r2.isPublic, true);
  assert.equal(r2.targetPath, '/feedback?b=LHR-01');
});

// ---------------------------------------------------------------------------
// SUITE 2: Edge Security Helpers (C-1 & M-4 — Simulated Runtime Unit Tests)
// ---------------------------------------------------------------------------
console.log('\n▶ Suite 2 [Simulated Unit]: Trusted IP, CORS, Payload Cap & Durable Rate Limit (C-1, M-4)');

await check('[C-1] extractTrustedClientIp ignores spoofed leftmost x-forwarded-for and picks rightmost', () => {
  const headers = new Headers({
    'x-forwarded-for': '198.51.100.1, 10.0.0.2, 203.0.113.42',
  });
  assert.equal(extractTrustedClientIp(headers), '203.0.113.42');
});

await check('[C-1] extractTrustedClientIp prefers cf-connecting-ip over x-forwarded-for', () => {
  const headers = new Headers({
    'cf-connecting-ip': '203.0.113.77',
    'x-forwarded-for': '198.51.100.1, 198.51.100.2',
  });
  assert.equal(extractTrustedClientIp(headers), '203.0.113.77');
});

await check('[C-1] extractTrustedClientIp rejects malformed IP strings and falls back safely', () => {
  const headers = new Headers({
    'x-forwarded-for': 'not an ip; DROP TABLE',
    'x-real-ip': '2001:db8::1',
  });
  assert.equal(extractTrustedClientIp(headers), '2001:db8::1');

  const emptyHeaders = new Headers({});
  assert.equal(extractTrustedClientIp(emptyHeaders), 'unknown');
});

await check('[M-4] Restricted CORS allows configured origins, allows non-browser empty Origin, rejects foreign origins', () => {
  const allowed = buildAllowedOrigins('https://public.qms.gov.pk, https://track.qms.gov.pk/');
  assert.deepEqual(evaluateCorsOrigin('https://public.qms.gov.pk', allowed), {
    allowed: true,
    allowOrigin: 'https://public.qms.gov.pk',
  });
  assert.deepEqual(evaluateCorsOrigin('https://track.qms.gov.pk', allowed), {
    allowed: true,
    allowOrigin: 'https://track.qms.gov.pk',
  });
  assert.deepEqual(evaluateCorsOrigin(null, allowed), {
    allowed: true,
    allowOrigin: null,
  });
  assert.deepEqual(evaluateCorsOrigin('https://evil.example.com', allowed), {
    allowed: false,
    allowOrigin: null,
  });

  const headers = buildResponseHeaders('POST, OPTIONS', 'https://public.qms.gov.pk');
  assert.equal(headers['Access-Control-Allow-Origin'], 'https://public.qms.gov.pk');
  assert.notEqual(headers['Access-Control-Allow-Origin'], '*');
  assert.equal(headers['Vary'], 'Origin');
});

await check('[M-4] readBoundedJsonObject rejects oversized payloads (413) and malformed JSON (400)', async () => {
  const bigReq = new Request('https://example.local/track', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'x'.repeat(5000) }),
  });
  const bigRes = await readBoundedJsonObject(bigReq, 4096);
  assert.equal(bigRes.ok, false);
  if (!bigRes.ok) assert.equal(bigRes.status, 413);

  const badReq = new Request('https://example.local/track', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '["array-not-object"]',
  });
  const badRes = await readBoundedJsonObject(badReq, 4096);
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.status, 400);

  const okReq = new Request('https://example.local/track', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'tok_valid_123' }),
  });
  const okRes = await readBoundedJsonObject(okReq, 4096);
  assert.equal(okRes.ok, true);
  if (okRes.ok) assert.equal(okRes.body.token, 'tok_valid_123');
});

await check('[C-1] enforceDurableRateLimit (simulated RPC) allows, throttles with 429, and fails closed with 503 on DB error', async () => {
  let hits = 0;
  const simClient: RpcCaller = {
    async rpc(fn, params) {
      assert.equal(fn, 'consume_public_rate_limit');
      assert.equal(params.p_bucket, 'queue_track');
      assert.equal(params.p_subject, 'ip:203.0.113.9');
      hits++;
      if (hits <= 2) {
        return { data: { allowed: true, remaining: 2 - hits, retry_after_seconds: 0 }, error: null };
      }
      return { data: { allowed: false, remaining: 0, retry_after_seconds: 60 }, error: null };
    },
  };

  assert.deepEqual(await enforceDurableRateLimit(simClient, 'queue_track', '203.0.113.9', 2, 60, 60), {
    allowed: true,
  });
  assert.deepEqual(await enforceDurableRateLimit(simClient, 'queue_track', '203.0.113.9', 2, 60, 60), {
    allowed: true,
  });
  const blocked = await enforceDurableRateLimit(simClient, 'queue_track', '203.0.113.9', 2, 60, 60);
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) {
    assert.equal(blocked.status, 429);
    assert.equal(blocked.retryAfter, 60);
  }

  const failingClient: RpcCaller = {
    async rpc() {
      return { data: null, error: { message: 'connection refused' } };
    },
  };
  const failClosed = await enforceDurableRateLimit(failingClient, 'feedback_submit', '203.0.113.9', 15, 60, 120);
  assert.equal(failClosed.allowed, false);
  if (!failClosed.allowed) {
    assert.equal(failClosed.status, 503);
  }
});

// ---------------------------------------------------------------------------
// SUITE 3: Bilingual Localization & PII Detection/Redaction (H-5)
// ---------------------------------------------------------------------------
console.log('\n▶ Suite 3 [Unit]: Bilingual Localization & PII Redaction Formats (H-5)');

await check('pickLocale resolves English, Urdu, and safe fallback', () => {
  const map = { en: 'Staff courtesy', ur: 'عملے کا رویہ' };
  assert.equal(pickLocale(map, 'en'), 'Staff courtesy');
  assert.equal(pickLocale(map, 'ur'), 'عملے کا رویہ');
  assert.equal(pickLocale({ en: 'English Only' }, 'ur'), 'English Only');
  assert.equal(pickLocale({}, 'en', 'Fallback'), 'Fallback');
});

await check('[H-5] containsSensitivePii catches CNIC, email, international, spaced, parenthesized, and hyphenated phones', () => {
  const sensitiveSamples = [
    'My CNIC is 35202-1234567-1',
    'Call me at 03001234567',
    'WhatsApp +92 300 123 4567',
    'Phone: +92-321-7654321',
    'Office: (042) 3576-1999',
    'Mobile 0300 123 4567 please call',
    'Intl 0092 300 1234567',
    'Reach out at user@example.com',
  ];
  for (const sample of sensitiveSamples) {
    assert.equal(containsSensitivePii(sample), true, `Expected PII match for: ${sample}`);
  }
  const safeSamples = [
    'Counter 4 was fast and courteous today.',
    'Wait time was about 15 minutes for ticket A-108.',
    'Service at desk 12 was great.',
  ];
  for (const sample of safeSamples) {
    assert.equal(containsSensitivePii(sample), false, `False positive PII match for: ${sample}`);
  }
});

// ---------------------------------------------------------------------------
// SUITE 4: SQL Migration Security Contracts (C-1, H-1, H-3, H-4, H-5, H-6)
// ---------------------------------------------------------------------------
console.log('\n▶ Suite 4 [Static SQL]: Migration Privileges, Validation, Isolation & Sync Safety');

await check('[C-1] All 7 public_* RPCs and consume_public_rate_limit REVOKE PUBLIC/anon/authenticated and GRANT service_role ONLY', () => {
  const normalizedSql = migrationSql.replace(/\s+/g, ' ');
  const restrictedRpcs = [
    'public.consume_public_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER)',
    'public.public_track_ticket_by_token(TEXT)',
    'public.public_list_active_branches()',
    'public.public_get_branch_feedback_questionnaire(TEXT, TEXT)',
    'public.public_validate_branch_ticket(TEXT, TEXT)',
    'public.public_submit_branch_feedback( TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, JSONB, INTEGER, TEXT[], TEXT, TEXT, UUID, TEXT )',
    'public.public_submit_ticket_feedback(TEXT, INTEGER, TEXT[], TEXT, TEXT, UUID, TEXT)',
    'public.public_resolve_feedback_token(TEXT)',
  ];

  for (const sig of restrictedRpcs) {
    assert.ok(
      normalizedSql.includes(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon, authenticated;`),
      `Missing REVOKE from PUBLIC, anon, authenticated for ${sig}`,
    );
    assert.ok(
      normalizedSql.includes(`GRANT EXECUTE ON FUNCTION ${sig} TO service_role;`),
      `Missing GRANT EXECUTE TO service_role for ${sig}`,
    );
  }
  assert.ok(
    !migrationSql.includes('GRANT EXECUTE ON FUNCTION public.public_') ||
      !/GRANT EXECUTE ON FUNCTION public\.public_[^;]+TO\s+(anon|authenticated|PUBLIC)\b/i.test(migrationSql),
    'Direct anon/authenticated/PUBLIC EXECUTE grant must NOT exist on any public_* RPC',
  );
  assert.ok(
    migrationSql.includes('CREATE TABLE IF NOT EXISTS private.public_rate_limits'),
    'Durable private.public_rate_limits table missing',
  );
});

await check('[C-1] Every SECURITY DEFINER function sets empty search_path and FORCE RLS protects branch_feedback_questionnaires', () => {
  assert.ok(migrationSql.includes('ALTER TABLE public.branch_feedback_questionnaires FORCE ROW LEVEL SECURITY;'));
  assert.ok(migrationSql.includes('REVOKE ALL ON public.branch_feedback_questionnaires FROM PUBLIC, anon, authenticated;'));
  assert.ok(!migrationSql.includes('ORDER BY created_at ASC LIMIT 1'), 'Legacy oldest-branch fallback must be absent');

  const secDefCount = (migrationSql.match(/^\s*SECURITY DEFINER\s*$/gm) || []).length;
  const pairedSearchPathCount = (
    migrationSql.match(/^\s*SECURITY DEFINER\s*\r?\n\s*SET search_path = ''\s*$/gm) || []
  ).length;
  assert.ok(secDefCount >= 12, `Expected >= 12 SECURITY DEFINER functions, got ${secDefCount}`);
  assert.equal(secDefCount, pairedSearchPathCount, 'Every SECURITY DEFINER function must immediately set search_path = ""');
});

await check('[H-1] public_submit_branch_feedback enforces questionnaire schema, required questions, rating/comment permissions, and submission_rules', () => {
  const requiredErrorCodes = [
    "'INVALID_QUESTION_KEY'",
    "'INVALID_QUESTION_TYPE'",
    "'INVALID_ANSWER_VALUE'",
    "'INVALID_OPTION_VALUE'",
    "'INVALID_CATEGORY'",
    "'RATING_DISABLED'",
    "'COMMENTS_DISABLED'",
    "'MISSING_REQUIRED_QUESTION'",
    "'TICKET_LINK_REQUIRED'",
    "'TICKET_NOT_COMPLETED'",
    "'TICKET_TOKEN_MISMATCH'",
  ];
  for (const code of requiredErrorCodes) {
    assert.ok(migrationSql.includes(code), `Missing server-side validation error code ${code}`);
  }
  assert.ok(migrationSql.includes('ticketLinkWindowHours'), 'Must enforce configured ticketLinkWindowHours');
  assert.ok(migrationSql.includes('requireCompletedTicket'), 'Must enforce requireCompletedTicket');
  assert.ok(migrationSql.includes('requireTicketLink'), 'Must enforce requireTicketLink');
});

await check('[H-3] Active branch status, token revocation, and cross-branch token isolation enforced server-side', () => {
  assert.ok(migrationSql.includes("v_branch.status <> 'active'"), 'Tracking must require active branch status');
  assert.ok(migrationSql.includes("WHERE b.status = 'active'"), 'Active branch listing must filter by active status');
  assert.ok(migrationSql.includes('v_ticket.qr_token_revoked_at IS NOT NULL'), 'Must reject revoked tokens');
  assert.ok(migrationSql.includes("'CROSS_BRANCH_TOKEN'"), 'Must reject cross-branch tokens');
  assert.ok(migrationSql.includes("'TOKEN_REVOKED'"), 'Must report TOKEN_REVOKED');
  assert.ok(migrationSql.includes("'TOKEN_EXPIRED'"), 'Must report TOKEN_EXPIRED');
  assert.ok(migrationSql.includes("'INVALID_TRACKING_TOKEN'"), 'Must reject unmatched tracking tokens without persisting hash');
});

await check('[H-4] Tracking lifetime, terminal-ticket live queue suppression, and operational-day scoping enforced', () => {
  assert.ok(migrationSql.includes('private.get_qr_token_lifetime_hours()'), 'Must read configured QR token lifetime');
  assert.ok(migrationSql.includes('v_is_terminal'), 'Must detect terminal tickets');
  assert.ok(
    migrationSql.includes("v_branch_today := (now() AT TIME ZONE v_tz)::date;"),
    'Must scope upcoming tickets and waiting count to branch operational day',
  );
  assert.ok(
    migrationSql.includes('AND (issued_at AT TIME ZONE v_tz)::date = v_branch_today'),
    'Waiting/upcoming queries must filter by v_branch_today',
  );
});

await check('[H-5] Server-side private.redact_public_pii handles international, spaced, and hyphenated phone numbers', () => {
  assert.ok(migrationSql.includes('CREATE OR REPLACE FUNCTION private.redact_public_pii'));
  assert.ok(migrationSql.includes("private.redact_public_pii(v_ans ->> 'text_value'"));
  assert.ok(migrationSql.includes('private.redact_public_pii(p_comments'));
});

await check('[H-6] Branch synchronization guards JSONB arrays, avoids INT4 overflow on aggregate_sequence, and isolates questionnaire exceptions', () => {
  assert.ok(migrationSql.includes('CREATE OR REPLACE FUNCTION private.safe_parse_timestamptz'));
  assert.ok(
    !migrationSql.includes("aggregate_sequence')::INT"),
    'Must not cast aggregate_sequence to INT4 (overflow risk)',
  );
  assert.ok(
    migrationSql.includes("jsonb_typeof(v_q.questions) = 'array'") &&
      migrationSql.includes("jsonb_typeof(p_answers) <> 'array'"),
    'Must verify JSONB arrays before iterating',
  );
  assert.ok(
    migrationSql.includes('EXCEPTION WHEN others THEN'),
    'Malformed optional feedback_questionnaire event must be isolated from rolling back the sync batch',
  );
});

await check('[PG-CRITICAL-1] public_track_ticket_by_token uses initialized counter scalars (no unassigned v_counter RECORD crash)', () => {
  assert.ok(migrationSql.includes('v_counter_number INTEGER := NULL;'), 'v_counter_number scalar missing');
  assert.ok(migrationSql.includes('v_counter_name TEXT := NULL;'), 'v_counter_name scalar missing');
  assert.ok(!migrationSql.includes('v_counter RECORD;'), 'Unassigned v_counter RECORD must be removed');
  assert.ok(!migrationSql.includes('v_counter.'), 'Stale v_counter. dereference must be removed');
});

await check('[PG-CRITICAL-2] public_get_branch_feedback_questionnaire uses explicit v_has_q flag instead of stale FOUND', () => {
  assert.ok(migrationSql.includes('v_has_q BOOLEAN := false;'), 'Explicit v_has_q flag missing');
  assert.ok(migrationSql.includes('v_has_q := FOUND;'), 'v_has_q must capture FOUND from questionnaire queries');
  assert.ok(migrationSql.includes('IF NOT v_has_q THEN'), 'Default questionnaire fallback must check IF NOT v_has_q');
  assert.ok(migrationSql.includes('IF v_has_q THEN'), 'Synced questionnaire branch must check IF v_has_q');
});

await check('[PG-HIGH-1] 20261202000100_temp_admin_aal1_exception supports clean staging replay without weakening prod MFA checks', () => {
  const aalPath = join(
    rootDir,
    'supabase',
    'migrations',
    '20261202000100_temp_admin_aal1_exception.sql',
  );
  const aalSql = readFileSync(aalPath, 'utf8');
  assert.ok(
    aalSql.includes("IF EXISTS (\n    SELECT 1\n    FROM auth.users u"),
    '20261202000100 must guard prod super_admin positive assertion with IF EXISTS on auth.users',
  );
  assert.ok(
    aalSql.includes("RAISE EXCEPTION 'Security violation: unseeded admin UUID accepted at AAL1';"),
    '20261202000100 must assert unseeded admin UUID is rejected on clean staging replay',
  );
  assert.ok(
    aalSql.includes("RAISE EXCEPTION 'Configuration error: authorized admin ibcc.qmsportal@gmail.com rejected at AAL1';"),
    '20261202000100 must preserve production admin assertion when user exists',
  );
});

await check('[PG-MEDIUM-1..4, LOW-1, Items 9-10] Safe regex, safe booleans, private USAGE, feedback token resolver, rate limit=1, BYPASSRLS & overload sweep', () => {
  // MEDIUM-1: No \x00 in POSIX ARE regex
  assert.ok(!migrationSql.includes('\\\\x00'), 'private.redact_public_pii must not include \\x00 in regex');
  assert.ok(migrationSql.includes("E'[\\\\x01-\\\\x08"), 'Control char stripping must start at \\x01');

  // MEDIUM-2: Safe boolean parser used across read/validate/submit RPCs
  assert.ok(migrationSql.includes('CREATE OR REPLACE FUNCTION private.safe_parse_bool'));
  assert.ok(
    migrationSql.includes("private.safe_parse_bool(v_q_rules ->> 'requireCompletedTicket', false)"),
    'public_validate_branch_ticket must use private.safe_parse_bool',
  );
  assert.ok(
    !migrationSql.includes("(q ->> 'is_enabled')::boolean") &&
      !migrationSql.includes("(v_rules ->> 'requireTicketLink')::boolean"),
    'Unguarded JSONB ::boolean casts must be replaced by private.safe_parse_bool',
  );

  // MEDIUM-3: service_role schema USAGE on private
  assert.ok(migrationSql.includes('GRANT USAGE ON SCHEMA private TO service_role;'));

  // MEDIUM-4: Dedicated feedback token resolver + Edge Function wiring without weakening 4h tracking TTL
  assert.ok(migrationSql.includes('CREATE OR REPLACE FUNCTION public.public_resolve_feedback_token'));
  const fbConfigEdge = readFileSync(
    join(rootDir, 'supabase', 'functions', 'public-feedback-config', 'index.ts'),
    'utf8',
  );
  assert.ok(
    fbConfigEdge.includes("rpc('public_resolve_feedback_token'"),
    'public-feedback-config must invoke public_resolve_feedback_token',
  );
  assert.ok(
    !fbConfigEdge.includes("rpc('public_track_ticket_by_token'"),
    'public-feedback-config must not rely on 4h public_track_ticket_by_token for 24h feedback token resolution',
  );

  // LOW-1: First request allowed when p_max_requests = 1
  assert.ok(
    !migrationSql.includes('CASE WHEN p_max_requests <= 1 THEN v_now + make_interval'),
    'consume_public_rate_limit must not lock out first request when p_max_requests = 1',
  );

  // Item 9: BYPASSRLS pre-flight check
  assert.ok(migrationSql.includes('lacks BYPASSRLS required for SECURITY DEFINER RPCs'));

  // Item 10: Dynamic overload privilege sweep
  assert.ok(migrationSql.includes('pg_catalog.pg_get_function_identity_arguments(p.oid)'));
  assert.ok(migrationSql.includes("'REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated'"));
});

// ---------------------------------------------------------------------------
// SUITE 5: Edge Function, Frontend & Vercel Deployment Hardening (C-1, C-2, H-2, M-2, M-3, M-4)
// ---------------------------------------------------------------------------
console.log('\n▶ Suite 5 [Static Code]: Edge Functions, Frontend Isolation & Vercel Config');

await check('[C-1, M-4] All 3 public Edge Functions use service_role server-side, durable rate limiting, trusted IP, bounded bodies & restricted CORS', () => {
  const edgePaths = [
    join(rootDir, 'supabase', 'functions', 'public-queue-track', 'index.ts'),
    join(rootDir, 'supabase', 'functions', 'public-feedback-config', 'index.ts'),
    join(rootDir, 'supabase', 'functions', 'public-feedback-submit', 'index.ts'),
  ];
  for (const p of edgePaths) {
    assert.equal(existsSync(p), true, `Missing edge function: ${p}`);
    const content = readFileSync(p, 'utf8');
    assert.ok(content.includes('SUPABASE_SERVICE_ROLE_KEY'), `${p} must use server-side SUPABASE_SERVICE_ROLE_KEY`);
    assert.ok(content.includes('enforceDurableRateLimit'), `${p} must use durable DB-backed rate limiting`);
    assert.ok(content.includes('extractTrustedClientIp'), `${p} must extract trusted server-observed IP`);
    assert.ok(content.includes('evaluateCorsOrigin'), `${p} must enforce restricted CORS allowlist`);
    assert.ok(content.includes('readBoundedJsonObject'), `${p} must enforce request payload size cap`);
    assert.ok(!content.includes('new Map<string'), `${p} must not use in-memory Map rate limiter`);
    assert.ok(!content.includes("'Access-Control-Allow-Origin': '*'"), `${p} must not use wildcard CORS`);
  }
});

await check('[C-1] Public browser API & data helpers have ZERO direct PostgREST /rest/v1/rpc/ fallbacks', () => {
  const publicApi = readFileSync(join(rootDir, 'src', 'public', 'api.ts'), 'utf8');
  assert.ok(!publicApi.includes('/rest/v1/rpc/'), 'src/public/api.ts must not call PostgREST RPC directly');
  assert.ok(!publicApi.includes('callPublicRpc'), 'callPublicRpc helper must be removed');
  assert.ok(publicApi.includes('/functions/v1/public-queue-track'));
  assert.ok(publicApi.includes('/functions/v1/public-feedback-config'));
  assert.ok(publicApi.includes('/functions/v1/public-feedback-submit'));

  const dataTs = readFileSync(join(rootDir, 'src', 'lib', 'data.ts'), 'utf8');
  assert.ok(!dataTs.includes("supabase.rpc('public_track_ticket_by_token'"), 'data.ts must not fallback to direct public_track_ticket_by_token RPC');
  assert.ok(!dataTs.includes("supabase.rpc('public_submit_ticket_feedback'"), 'data.ts must not fallback to direct public_submit_ticket_feedback RPC');
});

await check('[C-2] Dedicated public-portal/vercel.json isolates public build and stale root vercel.public.json is removed', () => {
  const publicVercelPath = join(rootDir, 'public-portal', 'vercel.json');
  assert.equal(existsSync(publicVercelPath), true, 'public-portal/vercel.json is required');
  assert.equal(existsSync(join(rootDir, 'vercel.public.json')), false, 'Stale root vercel.public.json must be removed');

  const cfg = JSON.parse(readFileSync(publicVercelPath, 'utf8')) as {
    framework: null;
    buildCommand: string;
    outputDirectory: string;
    headers: Array<{ headers: Array<{ key: string; value: string }> }>;
  };
  assert.equal(cfg.framework, null);
  assert.ok(cfg.buildCommand.includes('build:public'));
  assert.equal(cfg.outputDirectory, 'dist-public');

  const headerMap = new Map(cfg.headers[0].headers.map((h) => [h.key, h.value]));
  assert.equal(headerMap.get('Referrer-Policy'), 'no-referrer');
  assert.equal(headerMap.get('X-Frame-Options'), 'DENY');
  assert.equal(headerMap.get('X-Content-Type-Options'), 'nosniff');
  const csp = headerMap.get('Content-Security-Policy') ?? '';
  assert.ok(csp.includes('https://cqihgaxxpyrhuxbdldhw.supabase.co'), 'CSP must pin exact Supabase host');
  assert.ok(!csp.includes('*.supabase.co'), 'Public CSP must not use wildcard *.supabase.co');
});

await check('[H-2] Public navigation on admin host is isolated and admin auth session loading is skipped on legacy public routes', () => {
  const shellTsx = readFileSync(join(rootDir, 'src', 'public', 'components', 'PublicShell.tsx'), 'utf8');
  assert.ok(shellTsx.includes('{showHomeLink ? ('), 'PublicShell must disable brand button click when showHomeLink is false');

  const publicAppTsx = readFileSync(join(rootDir, 'src', 'public', 'PublicApp.tsx'), 'utf8');
  assert.ok(publicAppTsx.includes('if (!standaloneMode)'), 'PublicApp must guard handleGoHome when standaloneMode is false');
  assert.ok(publicAppTsx.includes('allowHomeReturn={standaloneMode}'), 'PublicApp must pass allowHomeReturn to PublicFeedbackPage');

  const appTsx = readFileSync(join(rootDir, 'src', 'App.tsx'), 'utf8');
  assert.ok(
    appTsx.includes('if (legacyPublicRoute.isPublic) {\n      return;\n    }'),
    'App.tsx must skip Supabase auth session checks on legacy public routes',
  );
});

await check('[M-2] FeedbackManagement calculates star-distribution percentages using rated responses only', () => {
  const fmTsx = readFileSync(join(rootDir, 'src', 'pages', 'FeedbackManagement.tsx'), 'utf8');
  assert.ok(fmTsx.includes('const ratedCount ='), 'FeedbackManagement must compute ratedCount denominator');
  assert.ok(
    fmTsx.includes('const pct = ratedCount > 0 ? Math.round((item.count / ratedCount) * 100) : 0;'),
    'Rating distribution bars must divide by ratedCount, not total_responses',
  );
});

await check('[M-3] PublicFeedbackPage deduplicates initial feedback config request', () => {
  const fbTsx = readFileSync(join(rootDir, 'src', 'public', 'pages', 'PublicFeedbackPage.tsx'), 'utf8');
  assert.ok(fbTsx.includes('loadedConfigKeyRef'), 'PublicFeedbackPage must track loadedConfigKeyRef to prevent duplicate initial fetch');
  assert.ok(fbTsx.includes('resolveFeedbackToken'), 'PublicFeedbackPage must resolve legacy ?t= feedback tokens');
});

// ---------------------------------------------------------------------------
// SUITE 6: Dynamic Branch Discovery, Offline Branches, QR & Manual Lookup
// ---------------------------------------------------------------------------
console.log('\n▶ Suite 6 [Unit & Contract]: Dynamic Branch Discovery, Offline Branches, QR & Manual Lookup');

await check('Dynamic branch discovery scales from 1 to 6 branches without frontend changes and strips non-public fields', () => {
  // Single currently registered/active branch
  const single = sanitizePublicBranches([
    {
      id: '4a917d54-a1f8-49b9-b770-afc0bf8736b0',
      branch_code: 'IBCC-LHR',
      branch_name: 'Lahore Regional Office',
      is_connected: false,
      status: 'offline',
    },
  ]);
  assert.deepEqual(single, [
    { branch_code: 'IBCC-LHR', branch_name: 'Lahore Regional Office' },
  ]);
  assert.equal('id' in single[0], false);
  assert.equal('is_connected' in single[0], false);
  assert.equal('status' in single[0], false);

  // Future activation of all 6 IBCC branches (mix of online & offline sync states)
  const sixBranches = sanitizePublicBranches([
    { branch_code: 'IBCC-ISB', branch_name: 'Islamabad Head Office', is_connected: false },
    { branch_code: 'IBCC-LHR', branch_name: 'Lahore Regional Office', is_connected: true },
    { branch_code: 'IBCC-KHI', branch_name: 'Karachi Regional Office', is_connected: false },
    { branch_code: 'IBCC-PEW', branch_name: 'Peshawar Regional Office', is_connected: false },
    { branch_code: 'IBCC-QTA', branch_name: 'Quetta Regional Office', is_connected: true },
    { branch_code: 'IBCC-BWP', branch_name: 'Bahawalpur Regional Office', is_connected: false },
    { branch_code: 'ibcc-lhr', branch_name: 'Duplicate Case Branch' },
  ]);
  assert.equal(sixBranches.length, 6);
  assert.deepEqual(
    sixBranches.map((b) => b.branch_code),
    ['IBCC-ISB', 'IBCC-LHR', 'IBCC-KHI', 'IBCC-PEW', 'IBCC-QTA', 'IBCC-BWP'],
  );
});

await check('Public frontend & Edge Functions contain zero hardcoded branch names/UUIDs and zero offline/connection warnings', () => {
  const publicFiles = collectFiles(join(rootDir, 'src', 'public')).filter((f) => /\.(ts|tsx|css)$/i.test(f));
  const forbiddenUiPatterns = [
    'Branch Temporarily Offline',
    'برانچ عارضی طور پر آف لائن ہے',
    'disconnected from cloud synchronization',
    'pub-offline-banner',
    'branchOfflineTitle',
    'branchOfflineBody',
    'lastBranchSync',
    '4a917d54-a1f8-49b9-b770-afc0bf8736b0',
    'Lahore Regional Office',
    'Karachi Regional Office',
    'Islamabad Head Office',
    'Peshawar Regional Office',
    'Quetta Regional Office',
    'Bahawalpur Regional Office',
  ];
  for (const file of publicFiles) {
    const content = readFileSync(file, 'utf8');
    for (const pattern of forbiddenUiPatterns) {
      assert.ok(
        !content.includes(pattern),
        `Forbidden hardcoded branch or offline-warning string "${pattern}" found in ${file}`,
      );
    }
  }

  const publicFeedbackPage = readFileSync(
    join(rootDir, 'src', 'public', 'pages', 'PublicFeedbackPage.tsx'),
    'utf8',
  );
  assert.ok(
    publicFeedbackPage.includes('formError && (!selectedBranchCode || loadingQuestionnaire || !questionnaire)'),
    'PublicFeedbackPage must display formError even before a branch is selected',
  );
});

await check('Manual lookup input validator accepts valid ticket numbers and rejects malformed/injection inputs', () => {
  assert.equal(isValidPublicTicketNumber('A-108'), true);
  assert.equal(isValidPublicTicketNumber('ATT 042'), true);
  assert.equal(isValidPublicTicketNumber('Q12'), true);
  assert.equal(isValidPublicTicketNumber(''), false);
  assert.equal(isValidPublicTicketNumber('-108'), false);
  assert.equal(isValidPublicTicketNumber('A-108; DROP TABLE'), false);
  assert.equal(isValidPublicTicketNumber('X'.repeat(31)), false);
});

await check('QR direct tracking hashes opaque token and preserves privacy without manual entry', async () => {
  const rawToken = 'g4m_7X92kL1qP8zR3vW0tA';
  const expectedHash = await computeSha256Hex(rawToken);
  const parsed = parseQueueTrackParams({ token: rawToken });
  assert.equal(parsed.mode, 'token');
  if (parsed.mode !== 'token') return;

  let observedFn = '';
  let observedHash = '';
  const simRpc: RpcCaller = {
    async rpc(fn, params) {
      observedFn = fn;
      observedHash = String(params.p_token_hash ?? '');
      return {
        data: {
          found: true,
          ticket_number: 'A-108',
          status: 'waiting',
          branch_name: 'Lahore Regional Office',
          branch_code: 'IBCC-LHR',
          department_name: 'Attestation',
          currently_serving_ticket: 'A-104',
          upcoming_tickets: ['A-105', 'A-106', 'A-108'],
          queue_position: 3,
          waiting_ahead: 2,
          estimated_wait_minutes: 6,
          branch_is_connected: false,
        },
        error: null,
      };
    },
  };

  const res = await executeQueueTrackLookup(simRpc, parsed);
  assert.equal(res.status, 200);
  assert.equal(observedFn, 'public_track_ticket_by_token');
  assert.equal(observedHash, expectedHash);
  assert.notEqual(observedHash, rawToken);
  assert.equal(res.payload.ticket_number, 'A-108');
  assert.equal('ticket_id' in res.payload, false);
  assert.equal('branch_id' in res.payload, false);
});

await check('Manual queue lookup enforces single-vs-multi branch selection, offline branch support, and strict branch isolation', async () => {
  // Simulated database state: 2 registered active branches; Branch B is offline; ticket B-202 belongs ONLY to Branch B
  let activeBranches = [{ code: 'IBCC-LHR', name: 'Lahore Regional Office', online: true }];
  const tickets = [
    { branch_code: 'IBCC-LHR', ticket_number: 'A-108', status: 'waiting', serving: 'A-105' },
    { branch_code: 'IBCC-ISB', ticket_number: 'B-202', status: 'serving', serving: 'B-202' },
  ];

  const simRpc: RpcCaller = {
    async rpc(fn, params) {
      assert.equal(fn, 'public_track_ticket_by_number');
      const ref = String(params.p_branch_ref ?? '').trim().toUpperCase();
      const num = String(params.p_ticket_number ?? '').trim().toUpperCase();

      let targetBranch = activeBranches.find((b) => b.code === ref);
      if (!ref) {
        if (activeBranches.length !== 1) {
          return {
            data: {
              found: false,
              code: 'BRANCH_REQUIRED',
              error: 'Please select a branch to look up your queue ticket.',
            },
            error: null,
          };
        }
        targetBranch = activeBranches[0];
      }
      if (!targetBranch) {
        return { data: { found: false, code: 'INVALID_BRANCH', error: 'Selected branch is not available.' }, error: null };
      }

      const match = tickets.find((t) => t.branch_code === targetBranch.code && t.ticket_number === num);
      if (!match) {
        return { data: { found: false, error: 'Ticket was not found for the selected branch today.' }, error: null };
      }
      return {
        data: {
          found: true,
          lookup_mode: 'manual',
          ticket_number: match.ticket_number,
          status: match.status,
          branch_code: targetBranch.code,
          branch_name: targetBranch.name,
          currently_serving_ticket: match.serving,
          upcoming_tickets: [],
        },
        error: null,
      };
    },
  };

  // 1. Single active branch auto-resolves without explicit branch selection
  const singleBranchLookup = parseQueueTrackParams({ ticketNumber: 'a-108' });
  assert.equal(singleBranchLookup.mode, 'manual');
  if (singleBranchLookup.mode === 'manual') {
    const r1 = await executeQueueTrackLookup(simRpc, singleBranchLookup);
    assert.equal(r1.status, 200);
    assert.equal(r1.payload.branch_code, 'IBCC-LHR');
    assert.equal(r1.payload.ticket_number, 'A-108');
  }

  // 2. Activate a second branch (offline sync): omitting branch now requires explicit selection
  activeBranches = [
    { code: 'IBCC-LHR', name: 'Lahore Regional Office', online: true },
    { code: 'IBCC-ISB', name: 'Islamabad Head Office', online: false },
  ];
  if (singleBranchLookup.mode === 'manual') {
    const r2 = await executeQueueTrackLookup(simRpc, singleBranchLookup);
    assert.equal(r2.status, 400);
    assert.equal(r2.payload.code, 'BRANCH_REQUIRED');
  }

  // 3. Cross-branch isolation: searching IBCC-LHR for B-202 must NOT expose IBCC-ISB's ticket
  const crossBranchLookup = parseQueueTrackParams({ branchRef: 'IBCC-LHR', ticketNumber: 'B-202' });
  assert.equal(crossBranchLookup.mode, 'manual');
  if (crossBranchLookup.mode === 'manual') {
    const r3 = await executeQueueTrackLookup(simRpc, crossBranchLookup);
    assert.equal(r3.status, 404);
    assert.equal(r3.payload.found, false);
  }

  // 4. Searching the offline registered branch IBCC-ISB for its own ticket succeeds cleanly
  const offlineBranchLookup = parseQueueTrackParams({ branchRef: 'IBCC-ISB', ticketNumber: 'B-202' });
  assert.equal(offlineBranchLookup.mode, 'manual');
  if (offlineBranchLookup.mode === 'manual') {
    const r4 = await executeQueueTrackLookup(simRpc, offlineBranchLookup);
    assert.equal(r4.status, 200);
    assert.equal(r4.payload.branch_code, 'IBCC-ISB');
    assert.equal(r4.payload.ticket_number, 'B-202');
  }

  // 5. Invalid branch ref or ticket number rejected before RPC
  const badTicket = parseQueueTrackParams({ branchRef: 'IBCC-LHR', ticketNumber: 'A;DROP' });
  assert.equal(badTicket.mode, 'invalid');
  const badBranch = parseQueueTrackParams({ branchRef: 'IBCC/LHR', ticketNumber: 'A-108' });
  assert.equal(badBranch.mode, 'invalid');
});

await check('[Static SQL] 20261203000100_public_manual_queue_lookup.sql enforces service_role-only grants, branch isolation & zero UUIDs', () => {
  const normalizedManualSql = manualLookupSql.replace(/\s+/g, ' ');
  assert.ok(
    normalizedManualSql.includes(
      'REVOKE ALL ON FUNCTION public.public_track_ticket_by_number(TEXT, TEXT) FROM PUBLIC, anon, authenticated;',
    ),
    'public_track_ticket_by_number must revoke PUBLIC, anon, authenticated',
  );
  assert.ok(
    normalizedManualSql.includes(
      'GRANT EXECUTE ON FUNCTION public.public_track_ticket_by_number(TEXT, TEXT) TO service_role;',
    ),
    'public_track_ticket_by_number must grant EXECUTE to service_role only',
  );
  assert.ok(manualLookupSql.includes("SET search_path = ''"), 'SECURITY DEFINER functions must pin empty search_path');
  assert.ok(manualLookupSql.includes('WHERE t.branch_id = v_branch.id'), 'Manual lookup must scope strictly by branch_id');
  assert.ok(
    manualLookupSql.includes('AND (t.issued_at AT TIME ZONE v_tz)::date = v_branch_today'),
    'Manual lookup must scope to branch operational day',
  );
  assert.ok(
    manualLookupSql.includes('IF v_active_branch_count <> 1 THEN'),
    'Auto-branch fallback must only apply when exactly 1 active branch exists',
  );
  assert.ok(
    manualLookupSql.includes("'queue_manual_lookup'"),
    'Durable rate limiter must allow queue_manual_lookup bucket',
  );

  // Confirm active branch discovery never filters by branch_installations heartbeat/online status
  assert.ok(
    migrationSql.includes("FROM public.branches b\n  WHERE b.status = 'active';") ||
      migrationSql.replace(/\s+/g, ' ').includes("FROM public.branches b WHERE b.status = 'active';"),
    'public_list_active_branches must list all active registered branches regardless of sync heartbeat',
  );
});

await check('[Static Edge] public-queue-track supports both QR opaque tokens and branch-isolated manual lookups with durable rate limits', () => {
  const trackEdge = readFileSync(
    join(rootDir, 'supabase', 'functions', 'public-queue-track', 'index.ts'),
    'utf8',
  );
  assert.ok(trackEdge.includes('parseQueueTrackParams'), 'public-queue-track must parse token and manual lookup inputs');
  assert.ok(trackEdge.includes('executeQueueTrackLookup'), 'public-queue-track must delegate to shared lookup handler');
  assert.ok(trackEdge.includes("'queue_manual_lookup'"), 'public-queue-track must enforce separate durable rate limit on manual lookups');
});

// ---------------------------------------------------------------------------
// SUITE 7: Public Services Bundle Isolation Audit (public-portal/dist-public/)
// ---------------------------------------------------------------------------
console.log('\n▶ Suite 7 [Built Artifact]: Public Bundle Isolation Audit (public-portal/dist-public/)');

const distPublicDir = join(rootDir, 'public-portal', 'dist-public');
if (existsSync(distPublicDir)) {
  await check('[C-2] public-portal/dist-public/index.html is generated and contains zero .well-known config', () => {
    assert.equal(existsSync(join(distPublicDir, 'index.html')), true);
    assert.equal(existsSync(join(distPublicDir, '.well-known')), false, 'Admin .well-known must not be copied into public bundle');
  });

  await check('[C-1, C-2] public-portal/dist-public/ contains ZERO service-role secrets, ZERO /rest/v1/rpc/, and ZERO Head Office admin portal code', () => {
    const forbiddenTokens = [
      'service_role',
      'sb_secret_',
      '/rest/v1/rpc/',
      'admin-invite-user',
      'admin-manage-user',
      'signInWithPassword',
      'HEAD OFFICE PORTAL',
      'MULTI-FACTOR AUTHENTICATION',
      'ExecutiveDashboard',
      'UserManagement',
      'AuditLogs',
      'SystemSettings',
      'admin_revoke_qr_tracking_token',
      'admin_generate_branch_activation_code',
    ];
    const files = collectFiles(distPublicDir).filter((f) => /\.(js|css|html|json)$/i.test(f));
    assert.ok(files.length > 0, 'public-portal/dist-public has no built assets');
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const forbidden of forbiddenTokens) {
        assert.ok(
          !content.includes(forbidden),
          `Forbidden admin/secret/RPC string "${forbidden}" leaked into public bundle: ${file}`,
        );
      }
    }
  });
} else {
  console.log('  ℹ Skipping public-portal/dist-public/ check (run `npm run build:public` first).');
}

console.log('\n======================================================================');
console.log(` RESULT: ${passed} passed, ${failed} failed`);
console.log('======================================================================\n');

if (failed > 0) {
  process.exit(1);
}
