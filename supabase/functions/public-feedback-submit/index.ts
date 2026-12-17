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
const ALLOWED_METHODS = 'POST, OPTIONS';
const MAX_BODY_BYTES = 32_768;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (request: Request) => {
  const allowedOrigins = buildAllowedOrigins(
    Deno.env.get('PUBLIC_SERVICES_ORIGINS'),
    Deno.env.get('PORTAL_ORIGIN'),
  );
  const cors = evaluateCorsOrigin(request.headers.get('origin'), allowedOrigins);

  if (request.method === 'OPTIONS') {
    if (!cors.allowed) {
      return jsonReply(403, { success: false, error: 'Origin not allowed.' }, ALLOWED_METHODS, null);
    }
    return new Response('ok', { headers: buildResponseHeaders(ALLOWED_METHODS, cors.allowOrigin) });
  }

  if (!cors.allowed) {
    return jsonReply(403, { success: false, error: 'Origin not allowed.' }, ALLOWED_METHODS, null);
  }

  if (request.method !== 'POST') {
    return jsonReply(405, { success: false, error: 'Method not allowed. Use POST.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonReply(500, { success: false, error: 'Feedback service is not configured.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const clientIp = extractTrustedClientIp(request.headers);
  const limit = await enforceDurableRateLimit(supabaseAdmin, 'feedback_submit', clientIp, 15, 60, 120);
  if (!limit.allowed) {
    return jsonReply(
      limit.status,
      { success: false, error: limit.error, retry_after_seconds: limit.retryAfter },
      ALLOWED_METHODS,
      cors.allowOrigin,
      { 'Retry-After': String(limit.retryAfter) },
    );
  }

  const parsed = await readBoundedJsonObject(request, MAX_BODY_BYTES);
  if (!parsed.ok) {
    return jsonReply(parsed.status, { success: false, error: parsed.error }, ALLOWED_METHODS, cors.allowOrigin);
  }
  const body = parsed.body;

  const idempotencyKey =
    typeof body.idempotency_key === 'string' && UUID_REGEX.test(body.idempotency_key.trim())
      ? body.idempotency_key.trim()
      : null;

  let tokenHash: string | null = null;
  const rawToken = String(body.token ?? body.tracking_token ?? '').trim();
  if (rawToken) {
    if (rawToken.length < 10 || rawToken.length > 128) {
      return jsonReply(400, { success: false, code: 'INVALID_TRACKING_TOKEN', error: 'Invalid tracking token.' }, ALLOWED_METHODS, cors.allowOrigin);
    }
    tokenHash = await computeSha256Hex(rawToken);
  }

  const branchRef = String(body.branch ?? body.branch_code ?? '').trim().slice(0, 64);
  const hasAnswersArray = Array.isArray(body.answers);

  if (branchRef || hasAnswersArray) {
    if (!branchRef) {
      return jsonReply(400, { success: false, code: 'BRANCH_REQUIRED', error: 'Please select an active branch.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const ticketNumber = String(body.ticket_number ?? body.queue_number ?? '').trim().slice(0, 30) || null;
    const questionnaireCode = String(body.questionnaire_code ?? '').trim().slice(0, 120) || null;
    const questionnaireVersion =
      Number.isInteger(Number(body.questionnaire_version)) && Number(body.questionnaire_version) >= 1
        ? Number(body.questionnaire_version)
        : null;
    const language = String(body.language ?? 'en').trim().toLowerCase() === 'ur' ? 'ur' : 'en';
    const answers = Array.isArray(body.answers) ? body.answers.slice(0, 50) : [];

    let rating: number | null = null;
    if (body.rating !== undefined && body.rating !== null && body.rating !== '') {
      const parsedRating = Number(body.rating);
      if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
        return jsonReply(400, { success: false, error: 'Rating must be an integer between 1 and 5.' }, ALLOWED_METHODS, cors.allowOrigin);
      }
      rating = parsedRating;
    }

    const categories = Array.isArray(body.categories)
      ? body.categories.map((c) => String(c).trim().toLowerCase()).filter(Boolean).slice(0, 20)
      : [];
    const comments =
      typeof body.comments === 'string' && body.comments.trim()
        ? body.comments.trim().slice(0, 500)
        : null;

    const allowedChannels = new Set(['public_web', 'mobile_qr', 'web_portal', 'dispenser_kiosk']);
    const rawChannel = String(body.channel ?? 'public_web').trim().toLowerCase();
    const channel = allowedChannels.has(rawChannel) ? rawChannel : 'public_web';

    const { data, error } = await supabaseAdmin.rpc('public_submit_branch_feedback', {
      p_branch_ref: branchRef,
      p_ticket_number: ticketNumber,
      p_token_hash: tokenHash,
      p_questionnaire_code: questionnaireCode,
      p_questionnaire_version: questionnaireVersion,
      p_language: language,
      p_answers: answers,
      p_rating: rating,
      p_categories: categories,
      p_comments: comments,
      p_channel: channel,
      p_idempotency_key: idempotencyKey,
      p_client_ip: clientIp,
    });

    if (error) {
      return jsonReply(500, { success: false, error: 'Unable to submit feedback right now. Please try again.' }, ALLOWED_METHODS, cors.allowOrigin);
    }

    const res = (data ?? { success: false, error: 'Submission could not be processed.' }) as Record<string, unknown>;
    if (!res.success) {
      const status = res.code === 'DUPLICATE_TICKET_FEEDBACK' ? 409 : 400;
      return jsonReply(status, res, ALLOWED_METHODS, cors.allowOrigin);
    }

    return jsonReply(200, res, ALLOWED_METHODS, cors.allowOrigin);
  }

  // Legacy token-based v1 feedback compatibility path
  const rawRating = Number(body.rating);
  if (!Number.isInteger(rawRating) || rawRating < 1 || rawRating > 5) {
    return jsonReply(400, { success: false, error: 'Rating must be an integer between 1 and 5.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  if (!tokenHash) {
    return jsonReply(400, { success: false, error: 'A valid branch selection or tracking token is required.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  const rawCategories = Array.isArray(body.categories)
    ? body.categories.map((c) => String(c).trim().toLowerCase()).slice(0, 20)
    : [];
  const rawComments = body.comments ? String(body.comments).slice(0, 500) : null;
  const channel = body.channel === 'dispenser_kiosk' ? 'dispenser_kiosk' : 'mobile_qr';

  const { data, error } = await supabaseAdmin.rpc('public_submit_ticket_feedback', {
    p_token_hash: tokenHash,
    p_rating: rawRating,
    p_categories: rawCategories,
    p_comments: rawComments,
    p_channel: channel,
    p_idempotency_key: idempotencyKey,
    p_client_ip: clientIp,
  });

  if (error) {
    return jsonReply(500, { success: false, error: 'Failed to submit feedback.' }, ALLOWED_METHODS, cors.allowOrigin);
  }

  const legacyRes = (data ?? { success: true, message: 'Feedback submitted successfully.' }) as Record<string, unknown>;
  return jsonReply(legacyRes.success ? 200 : 400, legacyRes, ALLOWED_METHODS, cors.allowOrigin);
});
