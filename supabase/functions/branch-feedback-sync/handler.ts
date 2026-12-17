export interface FeedbackSyncInstallationRecord {
  id: string;
  branch_id: string;
  installation_code: string;
  display_name?: string | null;
  status: string;
  revoked_at?: string | null;
}

export interface FeedbackSyncDbClient {
  findInstallationByKeyHash(
    apiKeyHash: string,
  ): Promise<{
    data: FeedbackSyncInstallationRecord | null;
    error: { message?: string; code?: string } | null;
  }>;
  getFeedbackSyncPayload(params: {
    p_installation_id: string;
    p_templates_since: string | null;
    p_qr_since: string | null;
    p_limit: number;
  }): Promise<{
    data: unknown;
    error: { message?: string; code?: string } | null;
  }>;
}

export interface FeedbackSyncHandlerConfig {
  createDbClient: () => FeedbackSyncDbClient | null;
  logger?: Pick<Console, 'error' | 'warn'>;
}

const ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'x-branch-key, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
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

function parseOptionalIsoCursor(
  raw: string | null,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null) {
    return { ok: true, value: null };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > 64 || !ISO_TIMESTAMP_REGEX.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

export function createBranchFeedbackSyncHandler(config: FeedbackSyncHandlerConfig) {
  const logger = config.logger ?? console;

  return async function handleBranchFeedbackSync(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response('ok', {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Cache-Control': 'no-store',
        },
      });
    }

    if (request.method !== 'GET') {
      return reply(
        405,
        {
          success: false,
          code: 'METHOD_NOT_ALLOWED',
          error: 'Method not allowed. Use GET.',
        },
        { Allow: 'GET, OPTIONS' },
      );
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
      logger.error('branch-feedback-sync auth lookup failure:', instError.code ?? 'UNKNOWN');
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

    // Reject explicit cross-branch or cross-installation query spoofing
    const requestedBranchId = url.searchParams.get('branch_id')?.trim();
    if (requestedBranchId && requestedBranchId.toLowerCase() !== installation.branch_id.toLowerCase()) {
      return reply(403, {
        success: false,
        code: 'CROSS_BRANCH_ACCESS_REJECTED',
        error: 'Cross-branch feedback sync rejected: branch identity is derived strictly from the authenticated installation.',
      });
    }

    const requestedInstallationId = url.searchParams.get('installation_id')?.trim();
    if (requestedInstallationId && requestedInstallationId.toLowerCase() !== installation.id.toLowerCase()) {
      return reply(403, {
        success: false,
        code: 'INSTALLATION_MISMATCH',
        error: 'Installation identity mismatch rejected.',
      });
    }

    const parsedTemplatesCursor = parseOptionalIsoCursor(url.searchParams.get('templates_since'));
    if (!parsedTemplatesCursor.ok) {
      return reply(400, {
        success: false,
        code: 'INVALID_TEMPLATES_CURSOR',
        error: 'Invalid templates_since cursor; expected an ISO-8601 timestamp.',
      });
    }

    const parsedQrCursor = parseOptionalIsoCursor(url.searchParams.get('qr_since'));
    if (!parsedQrCursor.ok) {
      return reply(400, {
        success: false,
        code: 'INVALID_QR_CURSOR',
        error: 'Invalid qr_since cursor; expected an ISO-8601 timestamp.',
      });
    }

    let limit = 50;
    const rawLimit = url.searchParams.get('limit');
    if (rawLimit !== null && rawLimit.trim() !== '') {
      const trimmedLimit = rawLimit.trim();
      if (!/^\d+$/.test(trimmedLimit)) {
        return reply(400, {
          success: false,
          code: 'INVALID_LIMIT',
          error: 'Invalid limit parameter; expected an integer between 1 and 200.',
        });
      }
      const parsedLimit = Number(trimmedLimit);
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
        return reply(400, {
          success: false,
          code: 'INVALID_LIMIT',
          error: 'Invalid limit parameter; expected an integer between 1 and 200.',
        });
      }
      limit = Math.min(200, parsedLimit);
    }

    const { data: syncPayload, error: rpcError } = await db.getFeedbackSyncPayload({
      p_installation_id: installation.id,
      p_templates_since: parsedTemplatesCursor.value,
      p_qr_since: parsedQrCursor.value,
      p_limit: limit,
    });

    if (rpcError || !isPlainObject(syncPayload)) {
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
      if (code === '40305') {
        return reply(403, {
          success: false,
          code: 'BRANCH_INACTIVE',
          error: 'Target branch is not active.',
        });
      }

      logger.error('branch-feedback-sync RPC failure:', rpcError?.code ?? 'UNKNOWN');
      return reply(500, {
        success: false,
        code: 'FEEDBACK_SYNC_FETCH_FAILED',
        error: 'Failed to retrieve branch feedback synchronization payload.',
      });
    }

    const globalTemplates = Array.isArray(syncPayload.globalTemplates)
      ? syncPayload.globalTemplates
      : [];
    const rawQrSubmissions = Array.isArray(syncPayload.qrSubmissions)
      ? syncPayload.qrSubmissions
      : [];

    // Defense-in-depth tenant filter: never emit a submission whose branchId differs from installation.branch_id
    const authBranchLower = installation.branch_id.toLowerCase();
    const qrSubmissions = rawQrSubmissions.filter((item) => {
      if (!isPlainObject(item)) return false;
      const itemBranch = typeof item.branchId === 'string' ? item.branchId.trim().toLowerCase() : '';
      return itemBranch === authBranchLower;
    });

    return reply(200, {
      success: true,
      branch_id: installation.branch_id,
      installation_id: installation.id,
      globalTemplates,
      qrSubmissions,
      templatesCursor:
        typeof syncPayload.templatesCursor === 'string'
          ? syncPayload.templatesCursor
          : parsedTemplatesCursor.value,
      qrCursor:
        typeof syncPayload.qrCursor === 'string'
          ? syncPayload.qrCursor
          : parsedQrCursor.value,
      server_time: syncPayload.server_time ?? new Date().toISOString(),
    });
  };
}
