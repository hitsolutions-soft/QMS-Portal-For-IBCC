export interface WatermarkInstallationRecord {
  id: string;
  branch_id: string;
  installation_code: string;
  display_name?: string | null;
  status: string;
  revoked_at?: string | null;
  sync_protocol_version?: number | null;
  sync_protocol_upgraded_at?: string | null;
}

export interface WatermarksDbClient {
  findInstallationByKeyHash(
    apiKeyHash: string,
  ): Promise<{ data: WatermarkInstallationRecord | null; error: { message?: string } | null }>;
  getWatermarks(
    installationId: string,
  ): Promise<{ data: unknown; error: { message?: string; code?: string } | null }>;
}

export interface WatermarksHandlerConfig {
  createDbClient: () => WatermarksDbClient | null;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'x-branch-key, x-sync-protocol-version, content-type',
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

export function createBranchSyncWatermarksHandler(config: WatermarksHandlerConfig) {
  return async function handleBranchSyncWatermarks(request: Request): Promise<Response> {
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

    if (instError || !installation) {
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

    // Reject explicit cross-branch or cross-installation query spoofing;
    // authoritative branch identity is always derived from the verified installation.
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

    const requestedBranchId = url.searchParams.get('branch_id')?.trim();
    if (requestedBranchId && requestedBranchId !== installation.branch_id) {
      return reply(403, {
        success: false,
        code: 'CROSS_BRANCH_ACCESS_REJECTED',
        error: 'Cross-branch watermark access rejected: branch identity is derived strictly from the authenticated installation.',
      });
    }

    const requestedInstallationId = url.searchParams.get('installation_id')?.trim();
    if (requestedInstallationId && requestedInstallationId !== installation.id) {
      return reply(403, {
        success: false,
        code: 'INSTALLATION_MISMATCH',
        error: 'Installation identity mismatch rejected.',
      });
    }

    const { data: watermarkData, error: rpcError } = await db.getWatermarks(installation.id);

    if (rpcError || !isPlainObject(watermarkData)) {
      const code = rpcError?.code ?? '';
      if (code === '40100') {
        return reply(401, {
          success: false,
          code: 'INVALID_BRANCH_CREDENTIALS',
          error: 'Invalid branch installation credentials.',
        });
      }
      if (code === '40300' || code === '40301') {
        return reply(403, {
          success: false,
          code: code === '40300' ? 'INSTALLATION_REVOKED' : 'INSTALLATION_SUSPENDED',
          error:
            code === '40300'
              ? 'Branch installation has been revoked.'
              : 'Branch installation is currently suspended.',
        });
      }
      return reply(500, {
        success: false,
        code: 'WATERMARKS_FETCH_FAILED',
        error: 'Failed to retrieve authoritative branch watermarks.',
      });
    }

    const rawWatermarks = isPlainObject(watermarkData.watermarks) ? watermarkData.watermarks : {};

    return reply(200, {
      ...watermarkData,
      success: true,
      installation_id: watermarkData.installation_id ?? installation.id,
      branch_id: watermarkData.branch_id ?? installation.branch_id,
      sync_protocol_version:
        typeof watermarkData.sync_protocol_version === 'number'
          ? watermarkData.sync_protocol_version
          : Number(installation.sync_protocol_version ?? 1),
      watermarks: {
        counters: isPlainObject(rawWatermarks.counters) ? rawWatermarks.counters : {},
        departments: isPlainObject(rawWatermarks.departments) ? rawWatermarks.departments : {},
        tickets: isPlainObject(rawWatermarks.tickets) ? rawWatermarks.tickets : {},
        questionnaires: isPlainObject(rawWatermarks.questionnaires)
          ? rawWatermarks.questionnaires
          : {},
        feedback_complaints: isPlainObject(rawWatermarks.feedback_complaints)
          ? rawWatermarks.feedback_complaints
          : {},
      },
      server_time: watermarkData.server_time ?? new Date().toISOString(),
    });
  };
}
