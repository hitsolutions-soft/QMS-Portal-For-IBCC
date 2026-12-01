import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';

const jsonHeaders = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Rate limiter: max 15 submissions per minute per IP to block spam/abuse
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 15;
const RATE_LIMIT_WINDOW_MS = 60_000;

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const record = rateLimitMap.get(ip);
  if (!record || now > record.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (record.count >= RATE_LIMIT_MAX) {
    return false;
  }
  record.count++;
  return true;
}

function reply(status: number, payload: Record<string, unknown>) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: jsonHeaders,
  });
}

async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text.trim());
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

Deno.serve(async (request: Request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: jsonHeaders });
  }

  if (request.method !== 'POST') {
    return reply(405, { error: 'Method not allowed. Use POST.' });
  }

  const clientIp = request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0].trim() ??
    request.headers.get('x-real-ip') ?? 'anonymous';

  if (!checkRateLimit(clientIp)) {
    return reply(429, { error: 'Too many feedback submissions. Please wait a moment.' });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return reply(400, { error: 'Malformed JSON payload.' });
  }

  const rawRating = Number(body.rating);
  if (!Number.isInteger(rawRating) || rawRating < 1 || rawRating > 5) {
    return reply(400, { error: 'Rating must be an integer between 1 and 5.' });
  }

  const rawCategories = Array.isArray(body.categories)
    ? body.categories.map((c) => String(c).trim().toLowerCase())
    : [];

  const rawComments = body.comments ? String(body.comments).slice(0, 500) : null;
  const channel = body.channel === 'dispenser_kiosk' ? 'dispenser_kiosk' : 'mobile_qr';
  const idempotencyKey = typeof body.idempotency_key === 'string' && body.idempotency_key.length === 36
    ? body.idempotency_key
    : null;

  let tokenHash: string | null = null;
  const rawToken = String(body.token ?? body.tracking_token ?? '').trim();
  if (rawToken && rawToken.length >= 10 && rawToken.length <= 128) {
    tokenHash = await computeSha256Hex(rawToken);
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data, error } = await supabase.rpc('public_submit_ticket_feedback', {
    p_token_hash: tokenHash,
    p_rating: rawRating,
    p_categories: rawCategories,
    p_comments: rawComments,
    p_channel: channel,
    p_idempotency_key: idempotencyKey,
    p_client_ip: clientIp,
  });

  if (error) {
    return reply(500, { error: `Failed to submit feedback: ${error.message}` });
  }

  return reply(200, data ?? { success: true, message: 'Feedback submitted successfully.' });
});
