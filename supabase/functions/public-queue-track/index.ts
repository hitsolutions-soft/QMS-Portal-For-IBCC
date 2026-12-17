import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  buildAllowedOrigins,
  buildResponseHeaders,
  enforceDurableRateLimit,
  evaluateCorsOrigin,
  extractTrustedClientIp,
  jsonReply,
  readBoundedJsonObject,
} from '../_shared/publicSecurity.ts';
import {
  executeQueueTrackLookup,
  parseQueueTrackParams,
} from '../_shared/publicQueueTrackHandler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ALLOWED_METHODS = 'GET, POST, OPTIONS';
const MAX_BODY_BYTES = 4_096;

Deno.serve(async (request: Request) => {
  const allowedOrigins = buildAllowedOrigins(
    Deno.env.get('PUBLIC_SERVICES_ORIGINS'),
    Deno.env.get('PORTAL_ORIGIN'),
  );
  const cors = evaluateCorsOrigin(request.headers.get('origin'), allowedOrigins);

  if (request.method === 'OPTIONS') {
    if (!cors.allowed) {
      return jsonReply(403, { found: false, error: 'Origin not allowed.' }, ALLOWED_METHODS, null);
    }
    return new Response('ok', { headers: buildResponseHeaders(ALLOWED_METHODS, cors.allowOrigin) });
  }

  if (!cors.allowed) {
    return jsonReply(403, { found: false, error: 'Origin not allowed.' }, ALLOWED_METHODS, null);
  }

  if (request.method !== 'GET' && request.method !== 'POST') {
    return jsonReply(405, { found: false, error: 'Method not allowed. Use GET or POST.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonReply(500, { found: false, error: 'Queue tracking service is not configured.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const clientIp = extractTrustedClientIp(request.headers);

  let rawInput: { token?: unknown; ticketNumber?: unknown; branchRef?: unknown };
  if (request.method === 'GET') {
    const url = new URL(request.url);
    rawInput = {
      token: url.searchParams.get('token') ?? url.searchParams.get('t') ?? '',
      ticketNumber:
        url.searchParams.get('ticket_number') ??
        url.searchParams.get('queue_number') ??
        url.searchParams.get('ticket') ??
        url.searchParams.get('queue') ??
        '',
      branchRef:
        url.searchParams.get('branch') ??
        url.searchParams.get('branch_code') ??
        url.searchParams.get('b') ??
        '',
    };
  } else {
    const parsed = await readBoundedJsonObject(request, MAX_BODY_BYTES);
    if (!parsed.ok) {
      const limit = await enforceDurableRateLimit(supabaseAdmin, 'queue_track', clientIp, 60, 60, 60);
      if (!limit.allowed) {
        return jsonReply(
          limit.status,
          { found: false, error: limit.error, retry_after_seconds: limit.retryAfter },
          ALLOWED_METHODS,
          cors.allowOrigin,
          { 'Retry-After': String(limit.retryAfter) },
        );
      }
      return jsonReply(parsed.status, { found: false, error: parsed.error }, ALLOWED_METHODS, cors.allowOrigin);
    }
    rawInput = {
      token: parsed.body.token ?? parsed.body.t ?? '',
      ticketNumber:
        parsed.body.ticket_number ??
        parsed.body.queue_number ??
        parsed.body.ticket ??
        parsed.body.queue ??
        '',
      branchRef:
        parsed.body.branch ??
        parsed.body.branch_code ??
        parsed.body.b ??
        '',
    };
  }

  const lookupReq = parseQueueTrackParams(rawInput);

  // Apply stricter durable rate limit for manual ticket-number lookups to prevent enumeration,
  // while preserving 60 req/min for QR opaque-token live polling.
  const limit =
    lookupReq.mode === 'manual'
      ? await enforceDurableRateLimit(supabaseAdmin, 'queue_manual_lookup', clientIp, 30, 60, 120)
      : await enforceDurableRateLimit(supabaseAdmin, 'queue_track', clientIp, 60, 60, 60);

  if (!limit.allowed) {
    return jsonReply(
      limit.status,
      { found: false, error: limit.error, retry_after_seconds: limit.retryAfter },
      ALLOWED_METHODS,
      cors.allowOrigin,
      { 'Retry-After': String(limit.retryAfter) },
    );
  }

  if (lookupReq.mode === 'invalid') {
    return jsonReply(
      lookupReq.status,
      { found: false, code: lookupReq.code, error: lookupReq.error },
      ALLOWED_METHODS,
      cors.allowOrigin,
    );
  }

  const result = await executeQueueTrackLookup(supabaseAdmin, lookupReq);
  return jsonReply(result.status, result.payload, ALLOWED_METHODS, cors.allowOrigin);
});
