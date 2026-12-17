export interface RevokeInstallationRecord {
  id: string;
  branch_id: string;
  installation_code: string;
  display_name?: string | null;
  status: string;
  revoked_at?: string | null;
}

export interface RevokeDbClient {
  findInstallationByKeyHash(
    apiKeyHash: string,
  ): Promise<{
    data: RevokeInstallationRecord | null;
    error: { message?: string; code?: string } | null;
  }>;
  revokeInstallationByKeyHash(params: {
    p_api_key_hash: string;
    p_expected_branch_id: string | null;
    p_expected_installation_id: string | null;
    p_reason: string | null;
    p_client_ip: string | null;
  }): Promise<{
    data: unknown;
    error: { message?: string; code?: string } | null;
  }>;
}

export interface RevokeHandlerConfig {
  createDbClient: () => RevokeDbClient | null;
  maxPayloadBytes?: number;
  logger?: Pick<Console, 'error' | 'warn'>;
}

export const MAX_PAYLOAD_BYTES = 16_384;

const LEGACY_FORBIDDEN_KEYS = [
  'supabaseServiceRoleKey',
  'supabase_service_role_key',
  'serviceRoleKey',
  'service_role_key',
  'supabaseAnonKey',
  'supabase_anon_key',
  'supabaseUrl',
  'supabase_url',
] as const;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'x-branch-key, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function reply(
  status: number,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function redactSecrets(text: string): string {
  return String(text || '')
    .replace(/inst_live_[A-Za-z0-9_-]+/gi, 'inst_live_[REDACTED]')
    .replace(/ACT-[A-Za-z0-9]{4,}-[A-Za-z0-9]{4,}/gi, 'ACT-[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[JWT_REDACTED]');
}

function extractClientIp(request: Request): string | null {
  const cfIp = request.headers.get('cf-connecting-ip');
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = request.headers.get('x-real-ip');
  const candidate = (cfIp ?? forwarded ?? realIp ?? '').trim();
  return candidate ? candidate.slice(0, 64) : null;
}

type BoundedReadResult =
  | { ok: true; text: string; byteLength: number }
  | { ok: false; reason: 'too_large' | 'read_error' };

async function readBoundedRequestText(
  request: Request,
  maxBytes: number,
): Promise<BoundedReadResult> {
  const body = request.body;
  if (!body) {
    return { ok: true, text: '', byteLength: 0 };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel('Payload exceeds maximum allowed size.').catch(() => {});
        return { ok: false, reason: 'too_large' };
      }

      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: 'read_error' };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(combined);
    return { ok: true, text, byteLength: totalBytes };
  } catch {
    return { ok: false, reason: 'read_error' };
  }
}

export function createBranchRevokeHandler(config: RevokeHandlerConfig) {
  const maxPayloadBytes =
    typeof config.maxPayloadBytes === 'number' && config.maxPayloadBytes > 0
      ? Math.trunc(config.maxPayloadBytes)
      : MAX_PAYLOAD_BYTES;
  const logger = config.logger ?? console;

  return async function handleBranchRevoke(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response('ok', {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Cache-Control': 'no-store',
        },
      });
    }

    if (request.method !== 'POST') {
      return reply(
        405,
        {
          success: false,
          code: 'METHOD_NOT_ALLOWED',
          error: 'Method not allowed. Use POST.',
        },
        { Allow: 'POST, OPTIONS' },
      );
    }

    const rawContentLength = request.headers.get('content-length');
    if (rawContentLength !== null && rawContentLength.trim() !== '') {
      const trimmedLen = rawContentLength.trim();
      if (!/^\d+$/.test(trimmedLen)) {
        return reply(400, {
          success: false,
          code: 'INVALID_CONTENT_LENGTH',
          error: 'Invalid Content-Length header.',
        });
      }
      const contentLength = Number(trimmedLen);
      if (!Number.isSafeInteger(contentLength) || contentLength > maxPayloadBytes) {
        return reply(413, {
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Payload exceeds maximum limit of 16 KB.',
        });
      }
    }

    // Strict authentication exclusively via x-branch-key (never Authorization Bearer)
    const rawBranchKey = request.headers.get('x-branch-key') ?? '';
    const branchKey = rawBranchKey.trim();

    if (!branchKey || branchKey.length < 32) {
      return reply(401, {
        success: false,
        code: 'BRANCH_KEY_REQUIRED',
        error: 'Installation authentication required. Provide a valid x-branch-key header.',
      });
    }

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return reply(400, {
        success: false,
        code: 'INVALID_REQUEST_URL',
        error: 'Malformed request URL.',
      });
    }

    const bodyRead = await readBoundedRequestText(request, maxPayloadBytes);
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return reply(413, {
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Payload exceeds maximum limit of 16 KB.',
        });
      }
      return reply(400, {
        success: false,
        code: 'MALFORMED_PAYLOAD',
        error: 'Unable to read request payload.',
      });
    }

    let body: Record<string, unknown> = {};
    if (bodyRead.text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyRead.text);
      } catch {
        return reply(400, {
          success: false,
          code: 'MALFORMED_JSON',
          error: 'Malformed JSON payload.',
        });
      }

      if (!isPlainObject(parsed)) {
        return reply(400, {
          success: false,
          code: 'INVALID_PAYLOAD_STRUCTURE',
          error: 'Request body must be a JSON object.',
        });
      }
      body = parsed;
    }

    for (const forbidden of LEGACY_FORBIDDEN_KEYS) {
      if (body[forbidden] !== undefined && body[forbidden] !== null && String(body[forbidden]).trim() !== '') {
        return reply(410, {
          success: false,
          code: 'QMS_MODE_C_RETIRED',
          error: 'Direct Supabase credentials are strictly prohibited in branch operations.',
        });
      }
    }

    let reason: string | null = null;
    if (body.reason !== undefined && body.reason !== null) {
      if (typeof body.reason !== 'string') {
        return reply(400, {
          success: false,
          code: 'INVALID_REASON',
          error: "Field 'reason' must be a string.",
        });
      }
      const trimmedReason = body.reason.trim();
      reason = trimmedReason ? trimmedReason.slice(0, 200) : null;
    }

    const db = config.createDbClient();
    if (!db) {
      return reply(500, {
        success: false,
        code: 'SERVER_CONFIG_ERROR',
        error: 'Server configuration error.',
      });
    }

    const keyHash = await computeSha256Hex(branchKey);
    const { data: installation, error: instError } = await db.findInstallationByKeyHash(keyHash);

    if (instError && instError.code !== 'PGRST116') {
      logger.error('branch-revoke auth lookup failure:', redactSecrets(instError.message ?? 'UNKNOWN'));
      return reply(500, {
        success: false,
        code: 'AUTH_LOOKUP_FAILED',
        error: 'Unable to verify branch installation credentials.',
      });
    }

    if (!installation) {
      return reply(401, {
        success: false,
        code: 'INVALID_BRANCH_CREDENTIALS',
        error: 'Invalid branch installation credentials.',
      });
    }

    // Enforce exact branch identity across query parameters and request body
    const queryBranchId = url.searchParams.get('branch_id')?.trim();
    if (queryBranchId && queryBranchId.toLowerCase() !== installation.branch_id.toLowerCase()) {
      return reply(403, {
        success: false,
        code: 'CROSS_BRANCH_ACCESS_REJECTED',
        error: 'Cross-branch revocation rejected: branch_id does not match the authenticated branch.',
      });
    }

    const bodyBranchCandidate = body.branch_id !== undefined ? body.branch_id : body.branchId;
    if (bodyBranchCandidate !== undefined && bodyBranchCandidate !== null && bodyBranchCandidate !== '') {
      if (
        typeof bodyBranchCandidate !== 'string' ||
        bodyBranchCandidate.trim().toLowerCase() !== installation.branch_id.toLowerCase()
      ) {
        return reply(403, {
          success: false,
          code: 'CROSS_BRANCH_ACCESS_REJECTED',
          error: 'Cross-branch revocation rejected: branch_id does not match the authenticated branch.',
        });
      }
    }

    // Enforce exact installation identity across query parameters and request body
    const queryInstallationId = url.searchParams.get('installation_id')?.trim();
    if (queryInstallationId && queryInstallationId.toLowerCase() !== installation.id.toLowerCase()) {
      return reply(403, {
        success: false,
        code: 'INSTALLATION_MISMATCH',
        error: 'Submitted installation_id does not match the authenticated branch installation.',
      });
    }

    const bodyInstCandidate =
      body.installation_id !== undefined ? body.installation_id : body.installationId;
    if (bodyInstCandidate !== undefined && bodyInstCandidate !== null && bodyInstCandidate !== '') {
      if (
        typeof bodyInstCandidate !== 'string' ||
        bodyInstCandidate.trim().toLowerCase() !== installation.id.toLowerCase()
      ) {
        return reply(403, {
          success: false,
          code: 'INSTALLATION_MISMATCH',
          error: 'Submitted installation_id does not match the authenticated branch installation.',
        });
      }
    }

    const clientIp = extractClientIp(request);
    const { data: revokeData, error: rpcError } = await db.revokeInstallationByKeyHash({
      p_api_key_hash: keyHash,
      p_expected_branch_id: installation.branch_id,
      p_expected_installation_id: installation.id,
      p_reason: reason,
      p_client_ip: clientIp,
    });

    if (rpcError || !isPlainObject(revokeData)) {
      const code = (rpcError?.code ?? '').trim();
      if (code === '40100') {
        return reply(401, {
          success: false,
          code: 'INVALID_BRANCH_CREDENTIALS',
          error: 'Invalid branch installation credentials.',
        });
      }
      if (code === '40302') {
        return reply(403, {
          success: false,
          code: 'CROSS_BRANCH_ACCESS_REJECTED',
          error: 'Cross-branch revocation rejected: branch_id does not match the authenticated branch.',
        });
      }
      if (code === '40304') {
        return reply(403, {
          success: false,
          code: 'INSTALLATION_MISMATCH',
          error: 'Submitted installation_id does not match the authenticated branch installation.',
        });
      }

      logger.error('branch-revoke RPC failure:', redactSecrets(rpcError?.message ?? 'Empty RPC response'));
      return reply(500, {
        success: false,
        code: 'REVOCATION_INTERNAL_ERROR',
        error: 'Failed to revoke branch installation credentials.',
      });
    }

    return reply(200, {
      success: true,
      revoked: true,
      already_revoked: Boolean(revokeData.already_revoked),
      installation_id: revokeData.installation_id ?? installation.id,
      branch_id: revokeData.branch_id ?? installation.branch_id,
      revoked_at: revokeData.revoked_at ?? installation.revoked_at ?? new Date().toISOString(),
      server_time: revokeData.server_time ?? new Date().toISOString(),
    });
  };
}
