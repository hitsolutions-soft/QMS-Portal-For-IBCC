const IP_PATTERN = /^[0-9a-fA-F:.\-]{3,64}$/;

const DEFAULT_ALLOWED_ORIGINS = [
  'https://qms-office-portal.vercel.app',
  'https://qms-portal-for-ibcc-public-portal.vercel.app',
  'http://127.0.0.1:5174',
  'http://localhost:5174',
  'http://127.0.0.1:5173',
  'http://localhost:5173',
];

export interface HeaderLookup {
  get(name: string): string | null;
}

export interface RpcCaller {
  rpc(
    fn: string,
    params: Record<string, unknown>,
  ): Promise<{ data: unknown; error: { message?: string } | null }>;
}

/**
 * Extract trusted server-observed client IP.
 * Never trusts client-controlled leftmost x-forwarded-for values:
 * 1. Edge-injected cf-connecting-ip / true-client-ip / fly-client-ip
 * 2. Rightmost non-empty entry in x-forwarded-for (appended by edge proxy)
 * 3. x-real-ip
 */
export function extractTrustedClientIp(headers: HeaderLookup): string {
  const edgeDirect = [
    headers.get('cf-connecting-ip'),
    headers.get('true-client-ip'),
    headers.get('fly-client-ip'),
  ];

  for (const candidate of edgeDirect) {
    const clean = (candidate ?? '').trim();
    if (clean && IP_PATTERN.test(clean)) {
      return clean;
    }
  }

  const xff = (headers.get('x-forwarded-for') ?? '').trim();
  if (xff) {
    const parts = xff
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    // Rightmost entry is added by the trusted edge proxy; leftmost is client-spoofable
    const rightmost = parts[parts.length - 1] ?? '';
    if (rightmost && IP_PATTERN.test(rightmost)) {
      return rightmost;
    }
  }

  const realIp = (headers.get('x-real-ip') ?? '').trim();
  if (realIp && IP_PATTERN.test(realIp)) {
    return realIp;
  }

  return 'unknown';
}

export function buildAllowedOrigins(envPublicOrigins?: string, envPortalOrigin?: string): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  const rawList = [envPublicOrigins ?? '', envPortalOrigin ?? ''].join(',');
  for (const item of rawList.split(',')) {
    const clean = item.trim().replace(/\/+$/, '');
    if (clean && /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(clean)) {
      allowed.add(clean);
    }
  }
  return allowed;
}

export function evaluateCorsOrigin(
  originHeader: string | null,
  allowedOrigins: Set<string>,
): { allowed: boolean; allowOrigin: string | null } {
  const origin = (originHeader ?? '').trim().replace(/\/+$/, '');
  if (!origin) {
    // Non-browser / same-origin request without Origin header
    return { allowed: true, allowOrigin: null };
  }
  if (allowedOrigins.has(origin)) {
    return { allowed: true, allowOrigin: origin };
  }
  return { allowed: false, allowOrigin: null };
}

export function buildResponseHeaders(
  methods: string,
  allowOrigin: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const base: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
    ...extra,
  };
  if (allowOrigin) {
    base['Access-Control-Allow-Origin'] = allowOrigin;
    base['Access-Control-Allow-Headers'] = 'authorization, x-client-info, apikey, content-type';
    base['Access-Control-Allow-Methods'] = methods;
    base['Access-Control-Expose-Headers'] = 'Retry-After';
  }
  return base;
}

export function jsonReply(
  status: number,
  payload: Record<string, unknown>,
  methods: string,
  allowOrigin: string | null,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: buildResponseHeaders(methods, allowOrigin, extraHeaders),
  });
}

export async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text.trim());
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function readBoundedJsonObject(
  request: Request,
  maxBytes: number,
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; error: string }
> {
  const declaredLen = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { ok: false, status: 413, error: `Payload exceeds maximum limit of ${maxBytes} bytes.` };
  }

  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return { ok: false, status: 400, error: 'Unable to read request body.' };
  }

  if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
    return { ok: false, status: 413, error: `Payload exceeds maximum limit of ${maxBytes} bytes.` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON payload.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  return { ok: true, body: parsed as Record<string, unknown> };
}

export async function enforceDurableRateLimit(
  supabaseAdmin: RpcCaller,
  bucket:
    | 'queue_track'
    | 'queue_manual_lookup'
    | 'feedback_config'
    | 'feedback_validate'
    | 'feedback_submit',
  clientIp: string,
  maxRequests: number,
  windowSeconds: number,
  lockoutSeconds: number,
): Promise<
  | { allowed: true }
  | { allowed: false; status: number; retryAfter: number; error: string }
> {
  const { data, error } = await supabaseAdmin.rpc('consume_public_rate_limit', {
    p_bucket: bucket,
    p_subject: `ip:${clientIp}`,
    p_max_requests: maxRequests,
    p_window_seconds: windowSeconds,
    p_lockout_seconds: lockoutSeconds,
  });

  if (error || !data || typeof data !== 'object') {
    // Fail closed so a rate-limit outage never opens an unthrottled endpoint
    return {
      allowed: false,
      status: 503,
      retryAfter: 30,
      error: 'Service temporarily unavailable. Please try again shortly.',
    };
  }

  const record = data as Record<string, unknown>;
  if (record.allowed === true) {
    return { allowed: true };
  }

  const retryAfter = Math.max(1, Math.trunc(Number(record.retry_after_seconds ?? lockoutSeconds)));
  return {
    allowed: false,
    status: 429,
    retryAfter,
    error: 'Too many requests. Please wait a moment before trying again.',
  };
}
