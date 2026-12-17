const INSTALLATION_CODE_REGEX = /^[a-z0-9_-]{3,64}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAYLOAD_BYTES = 65_536;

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

export interface RpcClient {
  rpc(
    fn: string,
    params: Record<string, unknown>,
  ): Promise<{ data: unknown; error: { message?: string } | null }>;
}

export interface HandlerConfig {
  supabaseUrl: string;
  createRpcClient: () => RpcClient | null;
  logger?: Pick<Console, 'error' | 'warn'>;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Expose-Headers': 'Retry-After',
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
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function redactSecrets(text: string): string {
  return String(text || '')
    .replace(/inst_live_[A-Za-z0-9_-]+/gi, 'inst_live_[REDACTED]')
    .replace(/ACT-[A-Za-z0-9]{4,}-[A-Za-z0-9]{4,}/gi, 'ACT-[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[JWT_REDACTED]');
}

function extractClientIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip');
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = request.headers.get('x-real-ip');
  const candidate = (cfIp ?? forwarded ?? realIp ?? 'unknown').trim();
  return (candidate || 'unknown').slice(0, 64);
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

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  maxLength: number,
): { ok: true; value: string | null } | { ok: false; error: string } {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Field '${key}' must be a string.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  return { ok: true, value: trimmed.slice(0, maxLength) };
}

export function createBranchActivateHandler(config: HandlerConfig) {
  const cleanBaseUrl = config.supabaseUrl.trim().replace(/\/+$/, '');
  const projectRef = deriveProjectRef(cleanBaseUrl);
  const logger = config.logger ?? console;

  return async function handleBranchActivate(request: Request): Promise<Response> {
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
          code: 'QMS_METHOD_NOT_ALLOWED',
          error: 'Method not allowed. Use POST.',
        },
        { Allow: 'POST, OPTIONS' },
      );
    }

    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const parsedLength = Number(contentLengthHeader);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_PAYLOAD_BYTES) {
        return reply(413, {
          success: false,
          code: 'QMS_PAYLOAD_TOO_LARGE',
          error: 'Payload exceeds maximum limit of 64 KB.',
        });
      }
    }

    let rawText: string;
    try {
      rawText = await request.text();
    } catch {
      return reply(400, {
        success: false,
        code: 'QMS_MALFORMED_PAYLOAD',
        error: 'Unable to read request payload.',
      });
    }

    if (new TextEncoder().encode(rawText).byteLength > MAX_PAYLOAD_BYTES) {
      return reply(413, {
        success: false,
        code: 'QMS_PAYLOAD_TOO_LARGE',
        error: 'Payload exceeds maximum limit of 64 KB.',
      });
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return reply(400, {
        success: false,
        code: 'QMS_MALFORMED_JSON',
        error: 'Malformed JSON payload.',
      });
    }

    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return reply(400, {
        success: false,
        code: 'QMS_MALFORMED_PAYLOAD',
        error: 'Request body must be a JSON object.',
      });
    }

    const body = parsedBody as Record<string, unknown>;

    for (const forbidden of LEGACY_FORBIDDEN_KEYS) {
      if (body[forbidden] !== undefined && body[forbidden] !== null && String(body[forbidden]).trim() !== '') {
        return reply(410, {
          success: false,
          code: 'QMS_MODE_C_RETIRED',
          error: 'Direct Supabase credentials are prohibited during branch activation.',
        });
      }
    }

    if (typeof body.activation_code !== 'string' || !body.activation_code.trim()) {
      return reply(400, {
        success: false,
        code: 'QMS_MISSING_ACTIVATION_CODE',
        error: 'activation_code is required and must be a non-empty string.',
      });
    }
    if (body.activation_code.length > 64) {
      return reply(400, {
        success: false,
        code: 'QMS_MALFORMED_PAYLOAD',
        error: 'activation_code exceeds maximum allowed length.',
      });
    }

    const installCodeField = readOptionalString(body, 'installation_code', 64);
    if (!installCodeField.ok) {
      return reply(400, {
        success: false,
        code: 'QMS_INVALID_INSTALLATION_CODE',
        error: installCodeField.error,
      });
    }
    const normalizedInstallCode = installCodeField.value
      ? installCodeField.value.toLowerCase()
      : null;
    if (normalizedInstallCode && !INSTALLATION_CODE_REGEX.test(normalizedInstallCode)) {
      return reply(400, {
        success: false,
        code: 'QMS_INVALID_INSTALLATION_CODE',
        error: 'installation_code must be 3-64 characters using lowercase letters, digits, hyphens, or underscores.',
      });
    }

    const displayNameField = readOptionalString(body, 'display_name', 120);
    if (!displayNameField.ok) {
      return reply(400, {
        success: false,
        code: 'QMS_MALFORMED_PAYLOAD',
        error: displayNameField.error,
      });
    }

    const hostnameField = readOptionalString(body, 'hostname', 120);
    if (!hostnameField.ok) {
      return reply(400, {
        success: false,
        code: 'QMS_MALFORMED_PAYLOAD',
        error: hostnameField.error,
      });
    }

    const appVersionField = readOptionalString(body, 'app_version', 32);
    if (!appVersionField.ok) {
      return reply(400, {
        success: false,
        code: 'QMS_MALFORMED_PAYLOAD',
        error: appVersionField.error,
      });
    }

    const localBranchUuidField = readOptionalString(body, 'local_branch_uuid', 64);
    if (!localBranchUuidField.ok) {
      return reply(400, {
        success: false,
        code: 'QMS_INVALID_LOCAL_BRANCH_UUID',
        error: localBranchUuidField.error,
      });
    }
    if (localBranchUuidField.value && !UUID_REGEX.test(localBranchUuidField.value)) {
      return reply(400, {
        success: false,
        code: 'QMS_INVALID_LOCAL_BRANCH_UUID',
        error: 'local_branch_uuid must be a valid UUID.',
      });
    }

    const supabase = config.createRpcClient();
    if (!supabase || !cleanBaseUrl) {
      return reply(500, {
        success: false,
        code: 'QMS_SERVER_CONFIG_ERROR',
        error: 'Server configuration error.',
      });
    }

    const normalizedCode = body.activation_code.trim().toUpperCase().replace(/\s+/g, '');
    const clientIp = extractClientIp(request);
    const rateKey = `ip:${clientIp}`.slice(0, 128);

    // Note: intentionally forward malformed-format strings matching non-empty string
    // through the rate-limited RPC so attackers guessing non-hex strings hit lockout cleanly.
    const { data, error: rpcError } = await supabase.rpc('branch_activate_installation', {
      p_activation_code: normalizedCode,
      p_installation_code: normalizedInstallCode,
      p_display_name: displayNameField.value,
      p_hostname: hostnameField.value,
      p_app_version: appVersionField.value,
      p_local_branch_uuid: localBranchUuidField.value,
      p_client_ip: clientIp,
      p_rate_key: rateKey,
    });

    if (rpcError || !data || typeof data !== 'object') {
      logger.error(
        'branch-activate RPC failure:',
        redactSecrets(rpcError?.message ?? 'Empty RPC response'),
      );
      return reply(500, {
        success: false,
        code: 'QMS_ACTIVATION_RPC_ERROR',
        error: 'Activation service temporarily unavailable.',
      });
    }

    const result = data as Record<string, unknown>;
    const statusCode = Number(result.status_code ?? (result.success === true ? 201 : 401));

    if (statusCode === 429) {
      const retryAfter = Math.max(1, Math.trunc(Number(result.retry_after_seconds ?? 900)));
      return reply(
        429,
        {
          success: false,
          code: 'QMS_RATE_LIMITED',
          error: 'Too many activation attempts. Try again later.',
          retry_after_seconds: retryAfter,
        },
        { 'Retry-After': String(retryAfter) },
      );
    }

    if (result.success !== true || statusCode < 200 || statusCode >= 300) {
      const errorStatus = statusCode >= 400 && statusCode < 500 ? statusCode : 401;
      return reply(errorStatus, {
        success: false,
        code: typeof result.code === 'string' ? result.code : 'QMS_ACTIVATION_CODE_REJECTED',
        error:
          typeof result.error === 'string' && result.error.trim()
            ? redactSecrets(result.error)
            : 'Invalid or expired activation code.',
      });
    }

    const apiKey = typeof result.api_key === 'string' ? result.api_key : '';
    if (!apiKey.startsWith('inst_live_') || apiKey.length < 32) {
      logger.error('branch-activate provisioned key failed format invariant.');
      return reply(500, {
        success: false,
        code: 'QMS_ACTIVATION_PROVISION_ERROR',
        error: 'Unable to provision branch installation credentials.',
      });
    }

    return reply(201, {
      success: true,
      installation_id: result.installation_id,
      branch_id: result.branch_id,
      branch_code: result.branch_code,
      branch_name: result.branch_name,
      installation_code: result.installation_code,
      display_name: result.display_name,
      api_key: apiKey,
      api_key_prefix: result.api_key_prefix,
      project_ref: projectRef,
      ingest_endpoint: `${cleanBaseUrl}/functions/v1/branch-sync-ingest`,
      registered_at: result.registered_at,
      server_time: result.server_time ?? new Date().toISOString(),
    });
  };
}
