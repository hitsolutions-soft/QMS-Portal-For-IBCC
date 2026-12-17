export interface RotateInstallationRecord {
  id: string;
  branch_id: string;
  installation_code: string;
  display_name?: string | null;
  status: string;
  revoked_at?: string | null;
}

export interface RotateDbClient {
  findInstallationByKeyHash(
    apiKeyHash: string,
  ): Promise<{
    data: RotateInstallationRecord | null;
    error: { message?: string; code?: string } | null;
  }>;
  rotateInstallationKeyByHash(params: {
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

export interface RotateHandlerConfig {
  supabaseUrl: string;
  createDbClient: () => RotateDbClient | null;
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

const CLIENT_SUPPLIED_KEY_FIELDS = [
  'api_key',
  'apiKey',
  'new_api_key',
  'newApiKey',
  'x_branch_key',
  'branch_api_key',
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

function deriveProjectRef(supabaseUrl: string): string | null {
  try {
    const host = new URL(supabaseUrl).hostname;
    const firstLabel = host.split('.')[0]?.trim();
    return firstLabel || null;
  } catch {
    return null;
  }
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

export function createBranchRotateKeyHandler(config: RotateHandlerConfig) {
  const cleanBaseUrl = config.supabaseUrl.trim().replace(/\/+$/, '');
  const projectRef = deriveProjectRef(cleanBaseUrl);
  const maxPayloadBytes =
    typeof config.maxPayloadBytes === 'number' && config.maxPayloadBytes > 0
      ? Math.trunc(config.maxPayloadBytes)
      : MAX_PAYLOAD_BYTES;
  const logger = config.logger ?? console;

  return async function handleBranchRotateKey(request: Request): Promise<Response> {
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

    for (const keyField of CLIENT_SUPPLIED_KEY_FIELDS) {
      if (body[keyField] !== undefined && body[keyField] !== null && String(body[keyField]).trim() !== '') {
        return reply(400, {
          success: false,
          code: 'CLIENT_SUPPLIED_KEY_FORBIDDEN',
          error: 'Replacement installation API keys must be generated server-side.',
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
    if (!db || !cleanBaseUrl) {
      return reply(500, {
        success: false,
        code: 'SERVER_CONFIG_ERROR',
        error: 'Server configuration error.',
      });
    }

    const keyHash = await computeSha256Hex(branchKey);
    const { data: installation, error: instError } = await db.findInstallationByKeyHash(keyHash);

    if (instError && instError.code !== 'PGRST116') {
      logger.error('branch-rotate-key auth lookup failure:', redactSecrets(instError.message ?? 'UNKNOWN'));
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

    if (installation.status === 'revoked' || Boolean(installation.revoked_at)) {
      return reply(403, {
        success: false,
        code: 'INSTALLATION_REVOKED',
        error: 'Branch installation has been revoked.',
      });
    }

    if (installation.status === 'suspended') {
      return reply(403, {
        success: false,
        code: 'INSTALLATION_SUSPENDED',
        error: 'Branch installation is currently suspended.',
      });
    }

    if (installation.status !== 'active') {
      return reply(403, {
        success: false,
        code: 'INSTALLATION_INACTIVE',
        error: `Branch installation is not active (status: ${installation.status}).`,
      });
    }

    // Enforce exact branch identity across query parameters and request body
    const queryBranchId = url.searchParams.get('branch_id')?.trim();
    if (queryBranchId && queryBranchId.toLowerCase() !== installation.branch_id.toLowerCase()) {
      return reply(403, {
        success: false,
        code: 'CROSS_BRANCH_ACCESS_REJECTED',
        error: 'Cross-branch key rotation rejected: branch_id does not match the authenticated branch.',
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
          error: 'Cross-branch key rotation rejected: branch_id does not match the authenticated branch.',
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
    const { data: rotateData, error: rpcError } = await db.rotateInstallationKeyByHash({
      p_api_key_hash: keyHash,
      p_expected_branch_id: installation.branch_id,
      p_expected_installation_id: installation.id,
      p_reason: reason,
      p_client_ip: clientIp,
    });

    if (rpcError || !isPlainObject(rotateData)) {
      const code = (rpcError?.code ?? '').trim();
      if (code === '40100') {
        return reply(401, {
          success: false,
          code: 'INVALID_BRANCH_CREDENTIALS',
          error: 'Invalid branch installation credentials.',
        });
      }
      if (code === '40300') {
        return reply(403, {
          success: false,
          code: 'INSTALLATION_REVOKED',
          error: 'Branch installation has been revoked.',
        });
      }
      if (code === '40301') {
        return reply(403, {
          success: false,
          code: 'INSTALLATION_SUSPENDED',
          error: 'Branch installation is currently suspended.',
        });
      }
      if (code === '40302') {
        return reply(403, {
          success: false,
          code: 'CROSS_BRANCH_ACCESS_REJECTED',
          error: 'Cross-branch key rotation rejected: branch_id does not match the authenticated branch.',
        });
      }
      if (code === '40304') {
        return reply(403, {
          success: false,
          code: 'INSTALLATION_MISMATCH',
          error: 'Submitted installation_id does not match the authenticated branch installation.',
        });
      }
      if (code === '40305') {
        return reply(403, {
          success: false,
          code: 'BRANCH_INACTIVE',
          error: 'Target branch is not active.',
        });
      }

      logger.error(
        'branch-rotate-key RPC failure:',
        redactSecrets(rpcError?.message ?? 'Empty RPC response'),
      );
      return reply(500, {
        success: false,
        code: 'KEY_ROTATION_INTERNAL_ERROR',
        error: 'Failed to rotate branch installation credentials.',
      });
    }

    const newApiKey = typeof rotateData.api_key === 'string' ? rotateData.api_key : '';
    if (!newApiKey.startsWith('inst_live_') || newApiKey.length < 32) {
      logger.error('branch-rotate-key provisioned key failed format invariant.');
      return reply(500, {
        success: false,
        code: 'KEY_ROTATION_PROVISION_ERROR',
        error: 'Unable to provision rotated branch installation credentials.',
      });
    }

    const fnBase = `${cleanBaseUrl}/functions/v1`;
    return reply(200, {
      success: true,
      rotated: true,
      installation_id: rotateData.installation_id ?? installation.id,
      branch_id: rotateData.branch_id ?? installation.branch_id,
      branch_code: rotateData.branch_code ?? null,
      branch_name: rotateData.branch_name ?? null,
      installation_code: rotateData.installation_code ?? installation.installation_code,
      display_name: rotateData.display_name ?? installation.display_name ?? null,
      api_key: newApiKey,
      api_key_prefix: rotateData.api_key_prefix ?? newApiKey.slice(0, 16),
      previous_api_key_prefix: rotateData.previous_api_key_prefix ?? null,
      project_ref: projectRef,
      ingest_endpoint: `${fnBase}/branch-sync-ingest`,
      watermarks_endpoint: `${fnBase}/branch-sync-watermarks`,
      feedback_sync_endpoint: `${fnBase}/branch-feedback-sync`,
      revoke_endpoint: `${fnBase}/branch-revoke`,
      rotate_endpoint: `${fnBase}/branch-rotate-key`,
      rotated_at: rotateData.rotated_at ?? new Date().toISOString(),
      server_time: rotateData.server_time ?? new Date().toISOString(),
    });
  };
}
