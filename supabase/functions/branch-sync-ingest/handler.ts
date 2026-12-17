import {
  buildProtocolDowngradeResponse,
  mapIngestDbError,
  parseSyncProtocolVersion,
  processEventBatch,
  type BatchRpcClient,
  type InstallationContext,
} from './batchHandler.ts';

export interface IngestInstallationRecord extends InstallationContext {
  display_name?: string | null;
  status: string;
  revoked_at?: string | null;
  sync_protocol_version?: number | null;
}

export interface IngestDbClient extends BatchRpcClient {
  findInstallationByKeyHash(
    apiKeyHash: string,
  ): Promise<{
    data: IngestInstallationRecord | null;
    error: { message?: string; code?: string } | null;
  }>;
}

export interface IngestHandlerConfig {
  createDbClient: () => IngestDbClient | null;
  maxPayloadBytes?: number;
  logger?: Pick<Console, 'error' | 'warn'>;
}

export const MAX_PAYLOAD_BYTES = 2_097_152;

/** Recommended branch heartbeat cadence advertised to branch servers. */
export const HEARTBEAT_INTERVAL_SECONDS = 5;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'x-branch-key, x-sync-protocol-version, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function reply(status: number, payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...CORS_HEADERS,
    },
  });
}

async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Optional Dispenser UI activity reported with heartbeats. Only whitelisted,
 * well-typed fields pass; anything else yields null (ignored, never fatal).
 */
export function sanitizeUiActivity(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value) || typeof value.dispenser_active !== 'boolean') return null;
  const out: Record<string, unknown> = { dispenser_active: value.dispenser_active };
  const n = value.active_dispensers;
  if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 1000) {
    out.active_dispensers = n;
  }
  return out;
}

function isMissingRpcSignatureError(error: { code?: string; message?: string }): boolean {
  const code = String(error?.code ?? '');
  return code === 'PGRST202' || code === '42883';
}

type BoundedReadResult =
  | { ok: true; text: string; byteLength: number }
  | { ok: false; reason: 'too_large' | 'read_error' };

/**
 * Streams a Request body with a hard byte ceiling so oversized or chunked
 * requests are cancelled immediately without buffering past `maxBytes`.
 */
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
      // Lock may already be released after cancel/close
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

export function createBranchSyncIngestHandler(config: IngestHandlerConfig) {
  const maxPayloadBytes =
    typeof config.maxPayloadBytes === 'number' && config.maxPayloadBytes > 0
      ? Math.trunc(config.maxPayloadBytes)
      : MAX_PAYLOAD_BYTES;
  const logger = config.logger ?? console;

  return async function handleBranchSyncIngest(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response('ok', { headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return reply(405, {
        success: false,
        code: 'METHOD_NOT_ALLOWED',
        error: 'Method not allowed. Use POST.',
      });
    }

    // Fast-fail oversized or malformed Content-Length header before auth/body reads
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
          error: 'Payload exceeds maximum limit of 2 MB.',
        });
      }
    }

    const db = config.createDbClient();
    if (!db) {
      return reply(500, {
        success: false,
        code: 'SERVER_CONFIG_ERROR',
        error: 'Server configuration error.',
      });
    }

    // 1. Strict authentication exclusively via x-branch-key (never Authorization Bearer)
    const rawKeyHeader = request.headers.get('x-branch-key') ?? '';
    const branchKey = rawKeyHeader.trim();

    if (!branchKey || branchKey.length < 32) {
      return reply(401, {
        success: false,
        code: 'BRANCH_KEY_REQUIRED',
        error: 'Installation authentication required. Provide a valid x-branch-key header.',
      });
    }

    const keyHash = await computeSha256Hex(branchKey);
    const { data: installation, error: instError } = await db.findInstallationByKeyHash(keyHash);

    if (instError && instError.code !== 'PGRST116') {
      logger.error('branch-sync-ingest auth lookup failure:', instError.code ?? 'UNKNOWN');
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
        error: 'Branch installation is not active.',
      });
    }

    // 2. Parse & Check Sync Protocol Version Header
    const headerProtocol = parseSyncProtocolVersion(request.headers.get('x-sync-protocol-version'));
    if (!headerProtocol.ok) {
      return reply(400, {
        success: false,
        code: 'INVALID_SYNC_PROTOCOL_VERSION',
        error: headerProtocol.error,
      });
    }

    // 3. Stream-read Request Body with Strict Byte Limit Before Buffering/Parsing
    const bodyRead = await readBoundedRequestText(request, maxPayloadBytes);
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return reply(413, {
          success: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Payload exceeds maximum limit of 2 MB.',
        });
      }
      return reply(400, {
        success: false,
        code: 'MALFORMED_PAYLOAD',
        error: 'Unable to read request payload.',
        accepted_ids: [],
        rejected_ids: [],
      });
    }

    if (bodyRead.text.trim().length === 0) {
      return reply(400, {
        success: false,
        code: 'MALFORMED_JSON',
        error: 'Request body is empty; expected a JSON array of events or { "events": [...] }.',
        accepted_ids: [],
        rejected_ids: [],
      });
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyRead.text);
    } catch {
      return reply(400, {
        success: false,
        code: 'MALFORMED_JSON',
        error: 'Malformed JSON payload.',
        accepted_ids: [],
        rejected_ids: [],
      });
    }

    // 4. Strict Top-Level Payload Validation (NEVER coerce malformed payloads into empty heartbeats)
    let events: unknown[];
    let protocolVersion = headerProtocol.version;
    // Optional Dispenser UI activity snapshot carried by heartbeats (object envelope only).
    let uiActivity: Record<string, unknown> | null = null;

    if (Array.isArray(body)) {
      events = body;
    } else if (isPlainObject(body)) {
      if (body.protocol_version !== undefined && body.protocol_version !== null) {
        const bodyProtocol = parseSyncProtocolVersion(body.protocol_version);
        if (!bodyProtocol.ok) {
          return reply(400, {
            success: false,
            code: 'INVALID_SYNC_PROTOCOL_VERSION',
            error: bodyProtocol.error,
            accepted_ids: [],
            rejected_ids: [],
          });
        }
        if (headerProtocol.explicit && bodyProtocol.version !== headerProtocol.version) {
          return reply(400, {
            success: false,
            code: 'SYNC_PROTOCOL_VERSION_MISMATCH',
            error: 'x-sync-protocol-version header does not match body protocol_version.',
            accepted_ids: [],
            rejected_ids: [],
          });
        }
        if (!headerProtocol.explicit) {
          protocolVersion = bodyProtocol.version;
        }
      }

      // Reject spoofed top-level envelope identity even on empty heartbeats
      if (body.branch_id !== undefined && body.branch_id !== null) {
        if (
          typeof body.branch_id !== 'string' ||
          body.branch_id.toLowerCase() !== installation.branch_id.toLowerCase()
        ) {
          return reply(403, {
            success: false,
            code: 'CROSS_BRANCH_ACCESS_REJECTED',
            error: 'Cross-branch spoofing rejected: envelope branch_id does not match the authenticated branch.',
            accepted_ids: [],
            rejected_ids: [],
          });
        }
      }

      if (body.installation_id !== undefined && body.installation_id !== null) {
        if (
          typeof body.installation_id !== 'string' ||
          body.installation_id.toLowerCase() !== installation.id.toLowerCase()
        ) {
          return reply(403, {
            success: false,
            code: 'INSTALLATION_MISMATCH',
            error: 'Submitted installation_id does not match the authenticated branch installation.',
            accepted_ids: [],
            rejected_ids: [],
          });
        }
      }

      if (!Array.isArray(body.events)) {
        return reply(400, {
          success: false,
          code: 'INVALID_PAYLOAD_STRUCTURE',
          error: 'Request body must be a JSON array of events or an object containing an events array.',
          accepted_ids: [],
          rejected_ids: [],
        });
      }

      events = body.events;
      uiActivity = sanitizeUiActivity(body.ui_activity);
    } else {
      return reply(400, {
        success: false,
        code: 'INVALID_PAYLOAD_STRUCTURE',
        error: 'Request body must be a JSON array of events or an object containing an events array.',
        accepted_ids: [],
        rejected_ids: [],
      });
    }

    // Enforce sync protocol ratchet before ingesting or heartbeating
    const minProtocolVersion = Number(installation.sync_protocol_version ?? 1);
    if (protocolVersion < minProtocolVersion) {
      const downgrade = buildProtocolDowngradeResponse(
        installation,
        minProtocolVersion,
        protocolVersion,
      );
      return reply(downgrade.status, downgrade.payload);
    }

    if (events.length > 100) {
      return reply(400, {
        success: false,
        code: 'BATCH_LIMIT_EXCEEDED',
        error: 'Batch exceeds maximum limit of 100 events.',
        accepted_ids: [],
        rejected_ids: [],
      });
    }

    const clientIp =
      request.headers.get('cf-connecting-ip') ??
      request.headers.get('x-forwarded-for')?.split(',')[0].trim() ??
      request.headers.get('x-real-ip') ??
      null;

    // 5. Handle Legitimate Heartbeat / Empty Batch via the dedicated heartbeat RPC.
    //    Heartbeat telemetry is kept separate from event synchronization: it never
    //    touches the event journal, projections or daily summaries, and never waits
    //    behind an in-flight event batch for the same installation. Lifecycle and
    //    protocol-ratchet checks raise the same SQLSTATEs as the batch RPC.
    if (events.length === 0) {
      const hbArgs: Record<string, unknown> = {
        p_installation_id: installation.id,
        p_client_ip: clientIp,
        p_protocol_version: protocolVersion,
      };
      // Only send the optional argument when present, so this handler also works
      // against a database that predates p_ui_activity.
      if (uiActivity) hbArgs.p_ui_activity = uiActivity;
      let { data: hbResult, error: hbError } = await db.rpc('record_branch_heartbeat', hbArgs);
      if (hbError && uiActivity && isMissingRpcSignatureError(hbError)) {
        // Database not yet migrated for UI activity: never lose the heartbeat itself.
        delete hbArgs.p_ui_activity;
        ({ data: hbResult, error: hbError } = await db.rpc('record_branch_heartbeat', hbArgs));
      }

      if (hbError) {
        logger.error('branch-sync-ingest heartbeat RPC error:', hbError.code ?? 'UNKNOWN');
        const mapped = mapIngestDbError(
          hbError,
          installation,
          minProtocolVersion,
          protocolVersion,
          'heartbeat',
        );
        return reply(mapped.status, mapped.payload);
      }

      const hbObj = isPlainObject(hbResult) ? hbResult : {};
      return reply(200, {
        success: true,
        installation_id: installation.id,
        branch_id: installation.branch_id,
        protocol_version: protocolVersion,
        min_protocol_version:
          typeof hbObj.min_protocol_version === 'number'
            ? hbObj.min_protocol_version
            : Math.max(minProtocolVersion, protocolVersion),
        accepted_count: 0,
        duplicate_count: 0,
        stale_count: 0,
        accepted_ids: [],
        stale_events: [],
        watermarks_refresh_required: false,
        heartbeat_recorded: hbObj.heartbeat_recorded !== false,
        ui_activity_recorded: hbObj.ui_activity_recorded === true,
        heartbeat_interval_seconds: HEARTBEAT_INTERVAL_SECONDS,
        server_time: hbObj.server_time ?? new Date().toISOString(),
      });
    }

    // 6. Validate Each Event & Ingest Valid Events Without Poison-Pill Batch Failure
    const batchResult = await processEventBatch(db, installation, events, clientIp, protocolVersion);
    return reply(batchResult.status, batchResult.payload);
  };
}
