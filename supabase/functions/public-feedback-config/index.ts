import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  buildAllowedOrigins,
  buildResponseHeaders,
  computeSha256Hex,
  enforceDurableRateLimit,
  evaluateCorsOrigin,
  extractTrustedClientIp,
  jsonReply,
  readBoundedJsonObject,
} from '../_shared/publicSecurity.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ALLOWED_METHODS = 'GET, POST, OPTIONS';
const MAX_BODY_BYTES = 8_192;

Deno.serve(async (request: Request) => {
  const allowedOrigins = buildAllowedOrigins(
    Deno.env.get('PUBLIC_SERVICES_ORIGINS'),
    Deno.env.get('PORTAL_ORIGIN'),
  );
  const cors = evaluateCorsOrigin(request.headers.get('origin'), allowedOrigins);

  if (request.method === 'OPTIONS') {
    if (!cors.allowed) {
      return jsonReply(403, { error: 'Origin not allowed.' }, ALLOWED_METHODS, null);
    }
    return new Response('ok', { headers: buildResponseHeaders(ALLOWED_METHODS, cors.allowOrigin) });
  }

  if (!cors.allowed) {
    return jsonReply(403, { error: 'Origin not allowed.' }, ALLOWED_METHODS, null);
  }

  if (request.method !== 'GET' && request.method !== 'POST') {
    return jsonReply(405, { error: 'Method not allowed. Use GET or POST.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonReply(500, { error: 'Public feedback gateway is not configured.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const clientIp = extractTrustedClientIp(request.headers);

  // GET: List active branches, optionally load branch questionnaire or resolve legacy dedicated-feedback token (M-1)
  if (request.method === 'GET') {
    const limit = await enforceDurableRateLimit(supabaseAdmin, 'feedback_config', clientIp, 60, 60, 60);
    if (!limit.allowed) {
      return jsonReply(
        limit.status,
        { error: limit.error, retry_after_seconds: limit.retryAfter },
        ALLOWED_METHODS,
        cors.allowOrigin,
        { 'Retry-After': String(limit.retryAfter) },
      );
    }

    const url = new URL(request.url);
    const branchRef = (url.searchParams.get('branch') ?? url.searchParams.get('b') ?? '').trim().slice(0, 64);
    const questionnaireCode = (url.searchParams.get('questionnaire') ?? url.searchParams.get('q') ?? '').trim().slice(0, 120) || null;
    const rawToken = (url.searchParams.get('t') ?? url.searchParams.get('token') ?? '').trim().slice(0, 128);

    const { data: branchesData, error: branchesError } = await supabaseAdmin.rpc('public_list_active_branches');
    if (branchesError) {
      return jsonReply(500, { error: 'Unable to load active branches.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const branches = Array.isArray((branchesData as Record<string, unknown> | null)?.branches)
      ? (branchesData as Record<string, unknown>).branches
      : [];

    let resolvedBranchRef = branchRef;
    let resolvedTicketNumber: string | null = null;

    if (!resolvedBranchRef && rawToken && rawToken.length >= 10) {
      const tokenHash = await computeSha256Hex(rawToken);
      const { data: tokenData } = await supabaseAdmin.rpc('public_resolve_feedback_token', {
        p_token_hash: tokenHash,
      });
      const resolved = (tokenData ?? {}) as Record<string, unknown>;
      if (resolved.found === true && typeof resolved.branch_code === 'string') {
        resolvedBranchRef = resolved.branch_code;
        resolvedTicketNumber = typeof resolved.ticket_number === 'string' ? resolved.ticket_number : null;
      }
    }

    if (!resolvedBranchRef) {
      return jsonReply(
        200,
        {
          branches,
          server_time: (branchesData as Record<string, unknown> | null)?.server_time ?? new Date().toISOString(),
        },
        ALLOWED_METHODS,
        cors.allowOrigin,
      );
    }

    const { data: qData, error: qError } = await supabaseAdmin.rpc('public_get_branch_feedback_questionnaire', {
      p_branch_ref: resolvedBranchRef,
      p_questionnaire_code: questionnaireCode,
    });

    if (qError) {
      return jsonReply(500, { error: 'Unable to load branch feedback questionnaire.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const qPayload = (qData ?? {}) as Record<string, unknown>;
    if (!qPayload.found) {
      return jsonReply(
        404,
        {
          found: false,
          branches,
          error: typeof qPayload.error === 'string' ? qPayload.error : 'Selected branch is unavailable.',
        },
        ALLOWED_METHODS,
        cors.allowOrigin,
      );
    }

    return jsonReply(
      200,
      {
        found: true,
        branches,
        branch_code: qPayload.branch_code,
        branch_name: qPayload.branch_name,
        ticket_number: resolvedTicketNumber,
        source: qPayload.source,
        questionnaire: qPayload.questionnaire,
        server_time: qPayload.server_time ?? new Date().toISOString(),
      },
      ALLOWED_METHODS,
      cors.allowOrigin,
    );
  }

  // POST: Validate optional queue number or resolve legacy dedicated-feedback token
  const parsed = await readBoundedJsonObject(request, MAX_BODY_BYTES);
  if (!parsed.ok) {
    return jsonReply(parsed.status, { valid: false, error: parsed.error }, ALLOWED_METHODS, cors.allowOrigin);
  }
  const body = parsed.body;
  const action = String(body.action ?? 'validate_ticket').trim().toLowerCase();

  if (action === 'resolve_token') {
    const limit = await enforceDurableRateLimit(supabaseAdmin, 'feedback_validate', clientIp, 30, 60, 120);
    if (!limit.allowed) {
      return jsonReply(
        limit.status,
        { found: false, error: limit.error, retry_after_seconds: limit.retryAfter },
        ALLOWED_METHODS,
        cors.allowOrigin,
        { 'Retry-After': String(limit.retryAfter) },
      );
    }

    const rawToken = String(body.token ?? body.t ?? '').trim();
    if (!rawToken || rawToken.length < 10 || rawToken.length > 128) {
      return jsonReply(400, { found: false, error: 'Invalid tracking token.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const tokenHash = await computeSha256Hex(rawToken);
    const { data: tokenData, error: tokenErr } = await supabaseAdmin.rpc('public_resolve_feedback_token', {
      p_token_hash: tokenHash,
    });
    if (tokenErr) {
      return jsonReply(500, { found: false, error: 'Unable to resolve feedback token.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const trk = (tokenData ?? {}) as Record<string, unknown>;
    if (!trk.found || typeof trk.branch_code !== 'string') {
      const { data: branchesData } = await supabaseAdmin.rpc('public_list_active_branches');
      const fallbackBranches = Array.isArray((branchesData as Record<string, unknown> | null)?.branches)
        ? (branchesData as Record<string, unknown>).branches
        : [];
      return jsonReply(
        404,
        {
          found: false,
          branches: fallbackBranches,
          error: typeof trk.error === 'string' ? trk.error : 'Token not found or expired.',
        },
        ALLOWED_METHODS,
        cors.allowOrigin,
      );
    }

    const [{ data: branchesData }, { data: qData }] = await Promise.all([
      supabaseAdmin.rpc('public_list_active_branches'),
      supabaseAdmin.rpc('public_get_branch_feedback_questionnaire', {
        p_branch_ref: trk.branch_code,
        p_questionnaire_code: String(body.questionnaire ?? body.q ?? '').trim().slice(0, 120) || null,
      }),
    ]);

    const branches = Array.isArray((branchesData as Record<string, unknown> | null)?.branches)
      ? (branchesData as Record<string, unknown>).branches
      : [];
    const qPayload = (qData ?? {}) as Record<string, unknown>;

    return jsonReply(
      200,
      {
        found: true,
        branches,
        branch_code: trk.branch_code,
        branch_name: trk.branch_name,
        ticket_number: trk.ticket_number ?? null,
        department_name: trk.department_name ?? null,
        questionnaire: qPayload.questionnaire ?? null,
      },
      ALLOWED_METHODS,
      cors.allowOrigin,
    );
  }

  if (action === 'validate_ticket') {
    const limit = await enforceDurableRateLimit(supabaseAdmin, 'feedback_validate', clientIp, 30, 60, 120);
    if (!limit.allowed) {
      return jsonReply(
        limit.status,
        { valid: false, message: limit.error, retry_after_seconds: limit.retryAfter },
        ALLOWED_METHODS,
        cors.allowOrigin,
        { 'Retry-After': String(limit.retryAfter) },
      );
    }

    const branchRef = String(body.branch ?? body.branch_code ?? body.b ?? '').trim().slice(0, 64);
    const ticketNumber = String(body.ticket_number ?? body.queue_number ?? '').trim().slice(0, 30);

    if (!branchRef) {
      return jsonReply(400, { valid: false, message: 'Please select a branch first.' }, ALLOWED_METHODS, cors.allowOrigin);
    }
    if (!ticketNumber) {
      return jsonReply(400, { valid: false, message: 'Enter a queue number to verify.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const { data, error } = await supabaseAdmin.rpc('public_validate_branch_ticket', {
      p_branch_ref: branchRef,
      p_ticket_number: ticketNumber,
    });

    if (error) {
      return jsonReply(500, { valid: false, message: 'Unable to verify queue number right now.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const result = (data ?? { valid: false, message: 'Queue number could not be verified.' }) as Record<string, unknown>;
    return jsonReply(200, result, ALLOWED_METHODS, cors.allowOrigin);
  }

  return jsonReply(400, { error: 'Unsupported action.' }, ALLOWED_METHODS, cors.allowOrigin);
});
