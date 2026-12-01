import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';

const jsonHeaders = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

// Simple sliding window rate-limiter: max 60 requests per minute per IP
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 60;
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

  if (request.method !== 'GET' && request.method !== 'POST') {
    return reply(405, { error: 'Method not allowed. Use GET or POST.' });
  }

  const clientIp = request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0].trim() ??
    request.headers.get('x-real-ip') ?? 'anonymous';

  if (!checkRateLimit(clientIp)) {
    return reply(429, { error: 'Too many tracking requests. Please slow down.' });
  }

  let token = '';

  if (request.method === 'GET') {
    const url = new URL(request.url);
    token = url.searchParams.get('token') ?? url.searchParams.get('t') ?? '';
  } else {
    try {
      const body = await request.json();
      token = String(body.token ?? body.t ?? '').trim();
    } catch {
      return reply(400, { error: 'Malformed JSON payload.' });
    }
  }

  if (!token || token.length < 10 || token.length > 128) {
    return reply(400, { error: 'Invalid or missing tracking token.' });
  }

  // Prevent enumeration / timing attacks: hash token
  const tokenHash = await computeSha256Hex(token);

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data, error } = await supabase.rpc('public_track_ticket_by_token', {
    p_token_hash: tokenHash,
  });

  if (error) {
    return reply(500, { error: 'Failed to retrieve queue tracking information.' });
  }

  if (!data || !data.found) {
    return reply(404, {
      found: false,
      error: data?.error ?? 'Ticket not found or tracking token has expired.',
    });
  }

  return reply(200, data);
});
