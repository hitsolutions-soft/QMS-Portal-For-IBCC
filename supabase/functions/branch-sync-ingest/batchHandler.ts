/**
 * Canonical prohibited PII & secret field set (47 keys).
 * Synchronized across QMS Universal (`branchEventMapper.js`), Portal Edge Function
 * (`batchHandler.ts`), and Portal SQL (`private.jsonb_contains_prohibited_pii`).
 */
export const PROHIBITED_PII_KEYS = new Set([
  // Direct patient & person identifiers (PII) — 11 keys
  'patient_name',
  'name',
  'applicant_name',
  'customer_name',
  'citizen_name',
  'respondent_name',
  'complainant_name',
  'full_name',
  'first_name',
  'last_name',
  'father_name',

  // Direct phone, national ID & email identifiers (PII) — 11 keys
  'patient_phone',
  'phone',
  'phone_number',
  'mobile',
  'mobile_number',
  'contact_number',
  'cnic',
  'national_id',
  'email',
  'email_address',
  'patient_email',

  // Authentication secrets, passwords & PINs — 9 keys
  'password',
  'encrypted_password',
  'password_hash',
  'user_password',
  'passphrase',
  'pin',
  'user_pin',
  'device_pin',
  'auth_pin',

  // Workstation, device, login, OAuth & security tokens — 10 keys
  'device_token',
  'device_login_token',
  'operator_login_token',
  'view_token',
  'session_token',
  'access_token',
  'refresh_token',
  'auth_token',
  'authentication_token',
  'bearer_token',

  // Cryptographic & API secrets — 6 keys
  'api_key',
  'secret',
  'client_secret',
  'api_secret',
  'shared_secret',
  'private_key',
]);

export const NORMALIZED_PROHIBITED_PII_KEYS = new Set(
  Array.from(PROHIBITED_PII_KEYS).map((k) => k.replace(/[-_\s]+/g, '')),
);

export function normalizeProhibitedKey(key: string): string {
  return key.trim().toLowerCase().replace(/[-_\s]+/g, '');
}

export function isProhibitedKey(key: string): boolean {
  const rawLower = key.trim().toLowerCase();
  if (PROHIBITED_PII_KEYS.has(rawLower)) return true;
  return NORMALIZED_PROHIBITED_PII_KEYS.has(normalizeProhibitedKey(rawLower));
}

export const ALLOWED_AGGREGATE_TYPES = new Set([
  'ticket',
  'counter',
  'department',
  'dispenser',
  'sequence_reset',
  'branch_sync',
  'feedback',
  'feedback_submission',
  'feedback_questionnaire',
  'feedback_complaint',
]);

export type SyncProtocolVersion = 1 | 2;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_NEGATIVE_INT_REGEX = /^\d{1,19}$/;
const MAX_PG_BIGINT = 9223372036854775807n;

export interface InstallationContext {
  id: string;
  branch_id: string;
  installation_code: string;
  sync_protocol_version?: number | null;
}

export interface RejectedBatchEvent {
  event_id: string | null;
  index: number;
  code: string;
  reason: string;
  permanent: boolean;
}

export interface StaleSequenceEvent {
  event_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  incoming_sequence: number;
  current_watermark: number;
  required_min_sequence: number;
  code: string;
  reason: string;
  permanent: false;
  retryable: true;
}

export interface BatchRpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
}

export type PartitionResult =
  | {
      spoofed: true;
      reason: 'branch_mismatch';
      declaredBranchId: string;
    }
  | {
      spoofed: true;
      reason: 'installation_mismatch';
    }
  | {
      spoofed: false;
      validEvents: Record<string, unknown>[];
      rejectedEvents: RejectedBatchEvent[];
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function hasProhibitedKeys(obj: unknown, foundKeys: string[] = []): boolean {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (hasProhibitedKeys(item, foundKeys)) return true;
    }
    return false;
  }
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    if (isProhibitedKey(key)) {
      foundKeys.push(key);
      return true;
    }
    if (val && typeof val === 'object') {
      if (hasProhibitedKeys(val, foundKeys)) return true;
    }
  }
  return false;
}

/**
 * Redact direct PII (Pakistani CNIC, phone numbers, email addresses) and recognizable
 * credentials/secrets from feedback free-text BEFORE persistence in `ingested_events`
 * or projection into `branch_feedback`. Mirrors `private.redact_public_pii`.
 */
export function redactFeedbackText(rawText: string, maxLength = 1000): string | null {
  const safeCap = Math.min(1000, Math.max(10, Math.trunc(maxLength) || 1000));
  const preRedactionCap = Math.max(safeCap * 4, 4000);

  let text = rawText
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, preRedactionCap);

  if (!text) return null;

  // 1. Recognizable credentials & secrets (before email/phone passes)
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    '[REDACTED]',
  );
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED]');
  text = text.replace(
    /(https?|postgres(?:ql)?|mysql|redis|amqps?|ftp):\/\/[^\s/@:]+:[^\s@]+@/gi,
    '$1://[REDACTED]@',
  );
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g,
    '[REDACTED]',
  );
  text = text.replace(/\binst_(?:live|test)_[A-Za-z0-9_-]{6,}/gi, '[REDACTED]');
  text = text.replace(/\bACT-[A-Za-z0-9]{4,}-[A-Za-z0-9]{4,}\b/gi, '[REDACTED]');
  text = text.replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{12,}/gi, '[REDACTED]');
  text = text.replace(/\bsbp_[A-Za-z0-9]{20,}/gi, '[REDACTED]');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  text = text.replace(
    /\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})/g,
    '[REDACTED]',
  );
  text = text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
    '[REDACTED]',
  );
  text = text.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]');
  text = text.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED]');
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]');
  // Explicit key=value / key:value secret assignments (excludes bare "token" for queue ticket tokens)
  text = text.replace(
    /\b((?:user_?|encrypted_?)?password|passwd|passphrase|api[_-]?key|api[_-]?secret|client[_-]?secret|shared[_-]?secret|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|auth(?:entication)?[_-]?token|bearer[_-]?token|device[_-]?(?:login[_-]?)?token|operator[_-]?login[_-]?token|view[_-]?token|x-branch-key|x-api-key)\s*[:=]\s*["']?[^\s,;'"`]{4,}["']?/gi,
    '$1=[REDACTED]',
  );
  text = text.replace(
    /\b((?:user|device|auth)[_-]?pin|pin)\s*[:=]\s*["']?\d{4,8}["']?/gi,
    '$1=[REDACTED]',
  );

  // 2. Pakistani CNIC (hyphenated or spaced)
  text = text.replace(/\b\d{5}[\s-]+\d{7}[\s-]+\d\b/g, '[REDACTED]');

  // 3. Email addresses
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED]');

  // 4. International, parenthesized, spaced, hyphenated, and bare phone/ID digit sequences (9..15 digits)
  text = text.replace(/\+?\(?\d(?:[\s().-]*\d){8,14}/g, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 9 && digits.length <= 15 ? '[REDACTED]' : match;
  });
  text = text.replace(/\b\d{9,15}\b/g, '[REDACTED]');

  const finalText = text.trim().slice(0, safeCap);
  return finalText || null;
}

/**
 * Non-mutating server-side redaction for feedback event payloads prior to
 * persistence in `ingested_events` and projection into `branch_feedback`:
 * - Legacy `feedback.submitted`: `payload.comments`
 * - V2 `feedback.submission_created`: `payload.answers[].text_value`
 */
export function sanitizeFeedbackEventPayload(
  ev: Record<string, unknown>,
): Record<string, unknown> {
  const aggType = typeof ev.aggregate_type === 'string' ? ev.aggregate_type.trim().toLowerCase() : '';
  const evtType = typeof ev.event_type === 'string' ? ev.event_type.trim().toLowerCase() : '';
  if (!isPlainObject(ev.payload)) {
    return ev;
  }

  if (aggType === 'feedback' && evtType === 'feedback.submitted') {
    if (typeof ev.payload.comments !== 'string') {
      return ev;
    }
    return {
      ...ev,
      payload: {
        ...ev.payload,
        comments: redactFeedbackText(ev.payload.comments, 1000),
      },
    };
  }

  if (aggType === 'feedback_submission' && evtType === 'feedback.submission_created') {
    if (!Array.isArray(ev.payload.answers)) {
      return ev;
    }
    const sanitizedAnswers = ev.payload.answers.map((ans) => {
      if (!isPlainObject(ans) || typeof ans.text_value !== 'string') {
        return ans;
      }
      return {
        ...ans,
        text_value: redactFeedbackText(ans.text_value, 1000),
      };
    });
    return {
      ...ev,
      payload: {
        ...ev.payload,
        answers: sanitizedAnswers,
      },
    };
  }

  if (
    aggType === 'feedback_complaint' ||
    ((aggType === 'feedback_submission' || aggType === 'feedback') && evtType.startsWith('feedback.complaint'))
  ) {
    if (typeof ev.payload.resolution_notes !== 'string') {
      return ev;
    }
    return {
      ...ev,
      payload: {
        ...ev.payload,
        resolution_notes: redactFeedbackText(ev.payload.resolution_notes, 1000),
      },
    };
  }

  return ev;
}

function isValidAggregateSequence(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!NON_NEGATIVE_INT_REGEX.test(trimmed)) return false;
    try {
      const parsed = BigInt(trimmed);
      return parsed >= 0n && parsed <= MAX_PG_BIGINT;
    } catch {
      return false;
    }
  }
  return false;
}

export function parseSyncProtocolVersion(
  raw: unknown,
): { ok: true; version: SyncProtocolVersion; explicit: boolean } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, version: 1, explicit: false };
  }
  if (typeof raw === 'number') {
    if (raw === 1 || raw === 2) {
      return { ok: true, version: raw, explicit: true };
    }
    return {
      ok: false,
      error: `Unsupported sync protocol version '${raw}'. Supported versions: 1, 2.`,
    };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: true, version: 1, explicit: false };
    }
    const match = /^v?(\d+)$/i.exec(trimmed);
    if (match) {
      const parsed = Number(match[1]);
      if (parsed === 1 || parsed === 2) {
        return { ok: true, version: parsed, explicit: true };
      }
    }
    return {
      ok: false,
      error: `Unsupported sync protocol version '${trimmed}'. Supported versions: 1, 2.`,
    };
  }
  return {
    ok: false,
    error: 'Invalid sync protocol version. Supported versions: 1, 2.',
  };
}

export function buildProtocolDowngradeResponse(
  installation: InstallationContext,
  requiredVersion: number,
  receivedVersion: number,
): { status: 403; payload: Record<string, unknown> } {
  return {
    status: 403,
    payload: {
      success: false,
      code: 'SYNC_PROTOCOL_DOWNGRADE_REJECTED',
      error: `Sync protocol v${receivedVersion} is rejected because installation ${installation.installation_code} has upgraded to protocol v${requiredVersion}. Upgrade the publisher to v${requiredVersion} and retry.`,
      installation_id: installation.id,
      branch_id: installation.branch_id,
      required_protocol_version: requiredVersion,
      received_protocol_version: receivedVersion,
      retryable: true,
      quarantine: false,
      credentials_revoked: false,
      server_time: new Date().toISOString(),
    },
  };
}

export function mapIngestDbError(
  rpcError: { message?: string; code?: string },
  installation: InstallationContext,
  minProtocolVersion: number,
  protocolVersion: SyncProtocolVersion,
  context: 'batch' | 'heartbeat',
): { status: number; payload: Record<string, unknown> } {
  const errCode = (rpcError.code ?? '').trim();
  const errMsg = rpcError.message ?? '';

  if (errCode === '40303' || errMsg.includes('SYNC_PROTOCOL_DOWNGRADE_REJECTED')) {
    return buildProtocolDowngradeResponse(
      installation,
      Math.max(minProtocolVersion, 2),
      protocolVersion,
    );
  }
  if (errCode === '40100') {
    return {
      status: 401,
      payload: {
        success: false,
        code: 'INVALID_BRANCH_CREDENTIALS',
        error: 'Invalid branch installation credentials.',
      },
    };
  }
  if (errCode === '40300') {
    return {
      status: 403,
      payload: {
        success: false,
        code: 'INSTALLATION_REVOKED',
        error: 'Branch installation has been revoked.',
      },
    };
  }
  if (errCode === '40301') {
    return {
      status: 403,
      payload: {
        success: false,
        code: 'INSTALLATION_SUSPENDED',
        error: 'Branch installation is currently suspended.',
      },
    };
  }
  if (errCode === '40302') {
    return {
      status: 403,
      payload: {
        success: false,
        code: 'CROSS_BRANCH_ACCESS_REJECTED',
        error: 'Cross-branch event injection rejected.',
      },
    };
  }
  if (errCode === '40304') {
    return {
      status: 403,
      payload: {
        success: false,
        code: 'INSTALLATION_MISMATCH',
        error: 'Submitted installation_id does not match the authenticated branch installation.',
      },
    };
  }
  if (errCode === '42201') {
    return {
      status: 422,
      payload: {
        success: false,
        code: 'PROHIBITED_PII_OR_SECRET',
        error: 'Event rejected: prohibited PII or sensitive secret field detected.',
        accepted_ids: [],
        rejected_ids: [],
      },
    };
  }
  if (errCode === '22023') {
    return {
      status: 400,
      payload: {
        success: false,
        code: 'INVALID_INGESTION_PAYLOAD',
        error: 'Invalid ingestion payload.',
        accepted_ids: [],
        rejected_ids: [],
      },
    };
  }

  return {
    status: 500,
    payload: {
      success: false,
      code: context === 'heartbeat' ? 'HEARTBEAT_INTERNAL_ERROR' : 'INGESTION_INTERNAL_ERROR',
      error:
        context === 'heartbeat'
          ? 'Heartbeat update failed due to an internal error.'
          : 'Database ingestion failed due to an internal error.',
    },
  };
}

export function validateAndPartitionEventBatch(
  events: unknown[],
  installation: InstallationContext,
): PartitionResult {
  const normalizedAuthBranch = installation.branch_id.toLowerCase();
  const normalizedAuthInstallation = installation.id.toLowerCase();

  // Preserve C-1 cross-branch & H-5 installation identity spoofing checks across the entire batch before ingestion.
  for (const raw of events) {
    if (!isPlainObject(raw)) continue;

    const declaredBranch = raw.branch_id;
    if (declaredBranch !== undefined && declaredBranch !== null && declaredBranch !== '') {
      if (
        typeof declaredBranch !== 'string' ||
        declaredBranch.toLowerCase() !== normalizedAuthBranch
      ) {
        return {
          spoofed: true,
          reason: 'branch_mismatch',
          declaredBranchId: String(declaredBranch),
        };
      }
    }

    const declaredInstallation = raw.installation_id;
    if (declaredInstallation !== undefined && declaredInstallation !== null) {
      if (
        typeof declaredInstallation !== 'string' ||
        declaredInstallation.toLowerCase() !== normalizedAuthInstallation
      ) {
        return {
          spoofed: true,
          reason: 'installation_mismatch',
        };
      }
    }
  }

  const validEvents: Record<string, unknown>[] = [];
  const rejectedEvents: RejectedBatchEvent[] = [];
  const failedAggregates = new Set<string>();

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];

    if (!isPlainObject(ev)) {
      rejectedEvents.push({
        event_id: null,
        index: i,
        code: 'INVALID_EVENT_OBJECT',
        reason: 'Event entry must be a JSON object.',
        permanent: true,
      });
      continue;
    }

    const rawEventId = asNonEmptyString(ev.event_id);
    const rawBranchId = asNonEmptyString(ev.branch_id);
    const rawAggregateType = asNonEmptyString(ev.aggregate_type);
    const rawAggregateId = asNonEmptyString(ev.aggregate_id);
    const rawEventType = asNonEmptyString(ev.event_type);
    const rawOccurredAt = asNonEmptyString(ev.occurred_at);

    const normalizedAggregateType = rawAggregateType ? rawAggregateType.toLowerCase() : null;
    const candidateAggregateKey =
      normalizedAggregateType && rawAggregateId && UUID_REGEX.test(rawAggregateId)
        ? `${normalizedAggregateType}:${rawAggregateId.toLowerCase()}`
        : null;

    const reject = (code: string, reason: string, permanent = true) => {
      rejectedEvents.push({
        event_id: rawEventId,
        index: i,
        code,
        reason,
        permanent,
      });
      if (candidateAggregateKey) {
        failedAggregates.add(candidateAggregateKey);
      }
    };

    if (
      !rawEventId ||
      !rawBranchId ||
      !rawAggregateType ||
      !rawAggregateId ||
      !rawEventType ||
      !rawOccurredAt
    ) {
      reject(
        'MISSING_REQUIRED_FIELDS',
        'Event is missing required fields (event_id, branch_id, aggregate_type, aggregate_id, event_type, occurred_at).',
      );
      continue;
    }

    if (!UUID_REGEX.test(rawEventId)) {
      reject('INVALID_EVENT_ID', 'event_id must be a valid UUID.');
      continue;
    }

    if (!UUID_REGEX.test(rawAggregateId)) {
      reject('INVALID_AGGREGATE_ID', 'aggregate_id must be a valid UUID.');
      continue;
    }

    if (ev.installation_id !== undefined && ev.installation_id !== null) {
      const rawInstId = asNonEmptyString(ev.installation_id);
      if (!rawInstId || !UUID_REGEX.test(rawInstId)) {
        reject('INVALID_INSTALLATION_ID', 'installation_id must be a valid UUID.');
        continue;
      }
    }

    if (!normalizedAggregateType || !ALLOWED_AGGREGATE_TYPES.has(normalizedAggregateType)) {
      reject('INVALID_AGGREGATE_TYPE', 'Unsupported aggregate_type.');
      continue;
    }

    if (rawEventType.length < 3 || rawEventType.length > 80) {
      reject('INVALID_EVENT_TYPE', 'event_type must be between 3 and 80 characters.');
      continue;
    }

    if (ev.schema_version !== undefined && ev.schema_version !== null) {
      const rawSchemaVer = asNonEmptyString(ev.schema_version);
      if (!rawSchemaVer || rawSchemaVer.length > 20) {
        reject('INVALID_SCHEMA_VERSION', 'schema_version must be between 1 and 20 characters.');
        continue;
      }
    }

    if (!isValidAggregateSequence(ev.aggregate_sequence)) {
      reject('INVALID_AGGREGATE_SEQUENCE', 'aggregate_sequence must be a non-negative integer.');
      continue;
    }

    if (Number.isNaN(Date.parse(rawOccurredAt))) {
      reject('INVALID_OCCURRED_AT', 'occurred_at must be a valid timestamp.');
      continue;
    }

    if (ev.payload !== undefined && ev.payload !== null && !isPlainObject(ev.payload)) {
      reject('INVALID_EVENT_PAYLOAD', 'payload must be a JSON object.');
      continue;
    }

    if (ev.actor !== undefined && ev.actor !== null && !isPlainObject(ev.actor)) {
      reject('INVALID_EVENT_ACTOR', 'actor must be a JSON object.');
      continue;
    }

    if (ev.metadata !== undefined && ev.metadata !== null && !isPlainObject(ev.metadata)) {
      reject('INVALID_EVENT_METADATA', 'metadata must be a JSON object.');
      continue;
    }

    // Defense-in-depth PII / Secret quarantine scan across payload, metadata, and actor (never echoes sensitive values).
    if (
      hasProhibitedKeys(ev.payload) ||
      hasProhibitedKeys(ev.metadata) ||
      hasProhibitedKeys(ev.actor)
    ) {
      reject(
        'PROHIBITED_PII_OR_SECRET',
        'Event contains a prohibited PII or sensitive secret field and was quarantined.',
      );
      continue;
    }

    // Preserve FIFO-per-aggregate ordering within the batch: if an earlier event for this
    // aggregate was rejected, defer later events for the same aggregate without penalizing them.
    if (candidateAggregateKey && failedAggregates.has(candidateAggregateKey)) {
      reject(
        'AGGREGATE_FIFO_DEFERRED',
        'Event deferred to preserve per-aggregate FIFO ordering behind an earlier rejected event.',
        false,
      );
      continue;
    }

    validEvents.push(sanitizeFeedbackEventPayload(ev));
  }

  return {
    spoofed: false,
    validEvents,
    rejectedEvents,
  };
}

export async function processEventBatch(
  supabase: BatchRpcClient,
  installation: InstallationContext,
  events: unknown[],
  clientIp: string | null,
  protocolVersion: SyncProtocolVersion = 1,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const minProtocolVersion = Number(installation.sync_protocol_version ?? 1);
  if (protocolVersion < minProtocolVersion) {
    return buildProtocolDowngradeResponse(installation, minProtocolVersion, protocolVersion);
  }

  const partition = validateAndPartitionEventBatch(events, installation);

  if (partition.spoofed) {
    if (partition.reason === 'installation_mismatch') {
      return {
        status: 403,
        payload: {
          success: false,
          code: 'INSTALLATION_MISMATCH',
          error: 'Submitted installation_id does not match the authenticated branch installation.',
          accepted_ids: [],
          rejected_ids: [],
        },
      };
    }
    return {
      status: 403,
      payload: {
        success: false,
        code: 'CROSS_BRANCH_ACCESS_REJECTED',
        error: 'Cross-branch spoofing rejected: event branch_id does not match the authenticated branch.',
        accepted_ids: [],
        rejected_ids: [],
      },
    };
  }

  const { validEvents, rejectedEvents } = partition;

  if (validEvents.length === 0) {
    const hasPiiRejection = rejectedEvents.some((item) => item.code === 'PROHIBITED_PII_OR_SECRET');
    return {
      status: hasPiiRejection ? 422 : 400,
      payload: {
        success: false,
        error: hasPiiRejection
          ? 'Event submission quarantined: prohibited PII or sensitive secret field detected.'
          : 'All events in batch failed validation.',
        installation_id: installation.id,
        branch_id: installation.branch_id,
        protocol_version: protocolVersion,
        min_protocol_version: minProtocolVersion,
        accepted_count: 0,
        duplicate_count: 0,
        stale_count: 0,
        rejected_count: rejectedEvents.length,
        accepted_ids: [],
        stale_events: [],
        rejected_ids: rejectedEvents,
        watermarks_refresh_required: false,
        server_time: new Date().toISOString(),
      },
    };
  }

  const { data: ingestResult, error: rpcError } = await supabase.rpc('ingest_branch_event_batch', {
    p_installation_id: installation.id,
    p_events: validEvents,
    p_client_ip: clientIp,
    p_protocol_version: protocolVersion,
  });

  if (rpcError) {
    return mapIngestDbError(rpcError, installation, minProtocolVersion, protocolVersion, 'batch');
  }

  const resultObj = isPlainObject(ingestResult) ? ingestResult : {};
  const acceptedIds = Array.isArray(resultObj.accepted_ids) ? resultObj.accepted_ids : [];
  const staleEvents = Array.isArray(resultObj.stale_events) ? resultObj.stale_events : [];
  const rpcRejectedEvents = Array.isArray(resultObj.rejected_ids) ? resultObj.rejected_ids : [];
  const allRejectedEvents = [...rejectedEvents, ...rpcRejectedEvents];
  const acceptedCount = typeof resultObj.accepted_count === 'number' ? resultObj.accepted_count : 0;
  const duplicateCount = typeof resultObj.duplicate_count === 'number' ? resultObj.duplicate_count : 0;
  const staleCount =
    typeof resultObj.stale_count === 'number' ? resultObj.stale_count : staleEvents.length;
  const effectiveMinProtocol =
    typeof resultObj.min_protocol_version === 'number'
      ? resultObj.min_protocol_version
      : minProtocolVersion;

  if (acceptedCount === 0 && duplicateCount === 0 && staleCount > 0) {
    return {
      status: 409,
      payload: {
        ...resultObj,
        success: false,
        code: 'STALE_SEQUENCE_CONFLICT',
        error:
          'All valid events in batch had stale aggregate_sequence values below or equal to the authoritative cloud watermark. Refresh watermarks, advance local sequences, and retry without quarantining.',
        installation_id: resultObj.installation_id ?? installation.id,
        branch_id: resultObj.branch_id ?? installation.branch_id,
        protocol_version: protocolVersion,
        min_protocol_version: effectiveMinProtocol,
        accepted_count: 0,
        duplicate_count: 0,
        stale_count: staleCount,
        rejected_count: allRejectedEvents.length,
        accepted_ids: [],
        stale_events: staleEvents,
        rejected_ids: allRejectedEvents,
        watermarks_refresh_required: true,
        retryable: true,
        quarantine: false,
        server_time: resultObj.server_time ?? new Date().toISOString(),
      },
    };
  }

  if (acceptedCount === 0 && duplicateCount === 0 && allRejectedEvents.length > 0) {
    const firstRejected = isPlainObject(allRejectedEvents[0]) ? allRejectedEvents[0] : null;
    const primaryCode =
      firstRejected && typeof firstRejected.code === 'string' && firstRejected.code.trim()
        ? firstRejected.code.trim()
        : 'EVENT_PROJECTION_REJECTED';
    const primaryReason =
      firstRejected && typeof firstRejected.reason === 'string' && firstRejected.reason.trim()
        ? firstRejected.reason.trim()
        : 'All events in batch were rejected during ingestion projection.';
    const anyRetryable = allRejectedEvents.some(
      (item) => isPlainObject(item) && item.permanent === false,
    );
    return {
      status: 422,
      payload: {
        ...resultObj,
        success: false,
        code: primaryCode,
        error: primaryReason,
        installation_id: resultObj.installation_id ?? installation.id,
        branch_id: resultObj.branch_id ?? installation.branch_id,
        protocol_version: protocolVersion,
        min_protocol_version: effectiveMinProtocol,
        accepted_count: 0,
        duplicate_count: 0,
        stale_count: staleCount,
        rejected_count: allRejectedEvents.length,
        accepted_ids: [],
        stale_events: staleEvents,
        rejected_ids: allRejectedEvents,
        watermarks_refresh_required: false,
        retryable: anyRetryable,
        server_time: resultObj.server_time ?? new Date().toISOString(),
      },
    };
  }

  return {
    status: 200,
    payload: {
      ...resultObj,
      success: resultObj.success !== false,
      installation_id: resultObj.installation_id ?? installation.id,
      branch_id: resultObj.branch_id ?? installation.branch_id,
      protocol_version: protocolVersion,
      min_protocol_version: effectiveMinProtocol,
      accepted_count: acceptedCount,
      duplicate_count: duplicateCount,
      stale_count: staleCount,
      rejected_count: allRejectedEvents.length,
      accepted_ids: acceptedIds,
      stale_events: staleEvents,
      rejected_ids: allRejectedEvents,
      watermarks_refresh_required: staleCount > 0,
      server_time: resultObj.server_time ?? new Date().toISOString(),
    },
  };
}
