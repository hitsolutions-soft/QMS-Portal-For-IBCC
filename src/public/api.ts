import type {
  ActiveBranchOption,
  ActiveBranchesResult,
  FeedbackAnswerInput,
  FeedbackConfigResponse,
  FeedbackSubmitResponse,
  PublicLang,
  PublicQueueStatus,
  TicketValidationResponse,
} from './types';

const MANUAL_TICKET_NUMBER_REGEX = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,29}$/;

export function isValidPublicTicketNumber(ticketNumber: string): boolean {
  const clean = ticketNumber.trim();
  return clean.length > 0 && clean.length <= 30 && MANUAL_TICKET_NUMBER_REGEX.test(clean);
}

/**
 * Normalize public branch discovery records to strictly `{ branch_code, branch_name }`.
 * Never exposes internal UUIDs or synchronization connection status to applicants.
 */
export function sanitizePublicBranches(raw: unknown): ActiveBranchOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: ActiveBranchOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const code = typeof rec.branch_code === 'string' ? rec.branch_code.trim() : '';
    const name = typeof rec.branch_name === 'string' ? rec.branch_name.trim() : '';
    if (!code || !name || seen.has(code.toUpperCase())) continue;
    seen.add(code.toUpperCase());
    normalized.push({ branch_code: code, branch_name: name });
  }
  return normalized;
}

const supabaseUrl = (
  import.meta.env ? (import.meta.env.VITE_SUPABASE_URL ?? '') : ''
)
  .trim()
  .replace(/\/+$/, '');
const supabasePublicKey = (
  import.meta.env
    ? import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      import.meta.env.VITE_SUPABASE_ANON_KEY ||
      ''
    : ''
).trim();

/** Origin of the public API, used to open the connection early. */
export const publicApiOrigin = /^https?:\/\//.test(supabaseUrl) ? new URL(supabaseUrl).origin : '';

export const isPublicApiConfigured = Boolean(
  supabaseUrl && supabasePublicKey && !supabaseUrl.includes('YOUR_PROJECT_REF'),
);

function buildPublicHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    apikey: supabasePublicKey,
  };
}

/** Code given to lookups that failed because the phone could not reach the server. */
export const NETWORK_ERROR_CODE = 'NETWORK_ERROR';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * fetch() for slow or unstable mobile connections: gives up after `timeoutMs`
 * instead of hanging, and retries network failures (not HTTP errors) a few times.
 * Every public call is safe to repeat; feedback submission carries an idempotency key.
 */
async function publicFetch(
  url: string,
  init: RequestInit,
  { timeoutMs = 15_000, retries = 1 }: { timeoutMs?: number; retries?: number } = {},
): Promise<Response> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleep(1_200 * attempt);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      return await fetch(url, { ...init, signal: controller?.signal });
    } catch (err) {
      lastError = err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Network request failed');
}

function toTicketList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((item) => String(item).trim()).filter(Boolean).slice(0, 10)
    : [];
}

function normalizeQueueStatus(raw: Record<string, unknown>): PublicQueueStatus {
  const found = Boolean(raw.found);
  const upcoming = Array.isArray(raw.upcoming_tickets)
    ? raw.upcoming_tickets.map((item) => String(item).trim()).filter(Boolean)
    : [];

  return {
    found,
    lookup_mode:
      raw.lookup_mode === 'manual' || raw.lookup_mode === 'token'
        ? raw.lookup_mode
        : null,
    code: typeof raw.code === 'string' ? raw.code : null,
    ticket_number: typeof raw.ticket_number === 'string' ? raw.ticket_number : null,
    status: typeof raw.status === 'string' ? raw.status : null,
    priority: typeof raw.priority === 'string' ? raw.priority : null,
    branch_name: typeof raw.branch_name === 'string' ? raw.branch_name : null,
    branch_code: typeof raw.branch_code === 'string' ? raw.branch_code : null,
    department_name: typeof raw.department_name === 'string' ? raw.department_name : null,
    department_code: typeof raw.department_code === 'string' ? raw.department_code : null,
    counter_number: typeof raw.counter_number === 'number' ? raw.counter_number : null,
    counter_name: typeof raw.counter_name === 'string' ? raw.counter_name : null,
    currently_serving_ticket:
      typeof raw.currently_serving_ticket === 'string'
        ? raw.currently_serving_ticket
        : typeof raw.current_serving_ticket === 'string'
          ? raw.current_serving_ticket
          : null,
    upcoming_tickets: upcoming,
    waiting_behind: typeof raw.waiting_behind === 'number' ? raw.waiting_behind : null,
    tickets_ahead: toTicketList(raw.tickets_ahead),
    tickets_behind: toTicketList(raw.tickets_behind),
    queue_position: typeof raw.queue_position === 'number' ? raw.queue_position : null,
    waiting_ahead:
      typeof raw.waiting_ahead === 'number'
        ? raw.waiting_ahead
        : typeof raw.waiting_count === 'number'
          ? raw.waiting_count
          : null,
    estimated_wait_minutes:
      typeof raw.estimated_wait_minutes === 'number' ? raw.estimated_wait_minutes : null,
    issued_at: typeof raw.issued_at === 'string' ? raw.issued_at : null,
    called_at: typeof raw.called_at === 'string' ? raw.called_at : null,
    served_at: typeof raw.served_at === 'string' ? raw.served_at : null,
    completed_at: typeof raw.completed_at === 'string' ? raw.completed_at : null,
    last_updated_at: typeof raw.last_updated_at === 'string' ? raw.last_updated_at : null,
    last_sync_at: typeof raw.last_sync_at === 'string' ? raw.last_sync_at : null,
    branch_is_connected:
      typeof raw.branch_is_connected === 'boolean' ? raw.branch_is_connected : null,
    qr_tracking_enabled:
      typeof raw.qr_tracking_enabled === 'boolean' ? raw.qr_tracking_enabled : undefined,
    server_time: typeof raw.server_time === 'string' ? raw.server_time : null,
    error: typeof raw.error === 'string' ? raw.error : null,
  };
}

/**
 * Fetch sanitized live queue status strictly via the rate-limited `public-queue-track` Edge Function.
 * Direct PostgREST RPC access is disabled by design (C-1).
 */
export async function fetchPublicQueueTracking(token: string): Promise<PublicQueueStatus> {
  const trimmed = token.trim();
  if (!trimmed) {
    return normalizeQueueStatus({ found: false, error: 'Tracking token is required.' });
  }
  if (!isPublicApiConfigured) {
    return normalizeQueueStatus({ found: false, error: 'Public tracking service is not configured.' });
  }

  try {
    const res = await publicFetch(`${supabaseUrl}/functions/v1/public-queue-track`, {
      method: 'POST',
      headers: buildPublicHeaders(),
      body: JSON.stringify({ token: trimmed }),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 429) {
      return normalizeQueueStatus({
        found: false,
        error: typeof data?.error === 'string' ? data.error : 'Too many requests. Please wait a moment.',
      });
    }
    if (data && typeof data.found === 'boolean') {
      return normalizeQueueStatus(data);
    }
    return normalizeQueueStatus({
      found: false,
      error: typeof data?.error === 'string' ? data.error : 'Queue tracking service is temporarily unavailable.',
    });
  } catch {
    return normalizeQueueStatus({
      found: false,
      code: NETWORK_ERROR_CODE,
      error: 'Unable to reach queue tracking service. Check your connection and try again.',
    });
  }
}

/**
 * Manual queue lookup by ticket/queue number and selected branch strictly via
 * the rate-limited `public-queue-track` Edge Function.
 * Enforces strict branch isolation server-side (never exposes another branch's ticket).
 */
export async function fetchPublicQueueTrackingByNumber(
  branchRef: string,
  ticketNumber: string,
): Promise<PublicQueueStatus> {
  const cleanTicket = ticketNumber.trim();
  const cleanBranch = branchRef.trim();

  if (!isValidPublicTicketNumber(cleanTicket)) {
    return normalizeQueueStatus({
      found: false,
      code: 'INVALID_TICKET_NUMBER',
      error: 'Please enter a valid ticket or queue number.',
    });
  }
  if (!isPublicApiConfigured) {
    return normalizeQueueStatus({ found: false, error: 'Public tracking service is not configured.' });
  }

  try {
    const res = await publicFetch(`${supabaseUrl}/functions/v1/public-queue-track`, {
      method: 'POST',
      headers: buildPublicHeaders(),
      body: JSON.stringify({
        branch: cleanBranch || undefined,
        ticket_number: cleanTicket.toUpperCase(),
      }),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 429) {
      return normalizeQueueStatus({
        found: false,
        error: typeof data?.error === 'string' ? data.error : 'Too many requests. Please wait a moment.',
      });
    }
    if (data && typeof data.found === 'boolean') {
      return normalizeQueueStatus({ ...data, lookup_mode: 'manual' });
    }
    return normalizeQueueStatus({
      found: false,
      error:
        typeof data?.error === 'string'
          ? data.error
          : 'Queue tracking service is temporarily unavailable.',
    });
  } catch {
    return normalizeQueueStatus({
      found: false,
      code: NETWORK_ERROR_CODE,
      error: 'Unable to reach queue tracking service. Check your connection and try again.',
    });
  }
}

/**
 * Load all registered/activated branches dynamically (public branch_code & branch_name only —
 * zero internal UUIDs, zero online/offline status) strictly via `public-feedback-config`.
 */
export async function fetchActiveBranchesResult(): Promise<ActiveBranchesResult> {
  if (!isPublicApiConfigured) {
    return { branches: [], error: 'Public service endpoints are not configured.' };
  }

  try {
    const res = await publicFetch(`${supabaseUrl}/functions/v1/public-feedback-config`, {
      method: 'GET',
      headers: buildPublicHeaders(),
    });
    const data = (await res.json().catch(() => null)) as FeedbackConfigResponse | null;
    if (res.status === 429) {
      return {
        branches: [],
        error: typeof data?.error === 'string' ? data.error : 'Too many requests. Please wait a moment.',
      };
    }
    if (!res.ok) {
      return {
        branches: [],
        error: typeof data?.error === 'string' ? data.error : 'Unable to load available branches right now.',
      };
    }
    return { branches: sanitizePublicBranches(data?.branches) };
  } catch {
    return {
      branches: [],
      error: 'Unable to load available branches right now. Please check your connection and try again.',
    };
  }
}

export async function fetchActiveBranches(): Promise<ActiveBranchOption[]> {
  const result = await fetchActiveBranchesResult();
  return result.branches;
}

/**
 * Load active configurable bilingual feedback questionnaire for the selected branch
 * strictly via the rate-limited `public-feedback-config` Edge Function.
 */
export async function fetchBranchFeedbackConfig(
  branchRef: string,
  questionnaireCode?: string,
): Promise<FeedbackConfigResponse> {
  if (!isPublicApiConfigured) {
    return { found: false, branches: [], error: 'Feedback service is not configured.' };
  }

  const params = new URLSearchParams();
  params.set('branch', branchRef.trim());
  if (questionnaireCode?.trim()) {
    params.set('q', questionnaireCode.trim());
  }

  try {
    const res = await publicFetch(`${supabaseUrl}/functions/v1/public-feedback-config?${params.toString()}`, {
      method: 'GET',
      headers: buildPublicHeaders(),
    });
    const data = (await res.json().catch(() => null)) as FeedbackConfigResponse | null;
    if (res.status === 429) {
      return {
        found: false,
        branches: [],
        error: typeof data?.error === 'string' ? data.error : 'Too many requests. Please wait a moment.',
      };
    }
    if (data && (typeof data.found === 'boolean' || Array.isArray(data.branches))) {
      return {
        ...data,
        branches: sanitizePublicBranches(data.branches),
      };
    }
    return {
      found: false,
      branches: [],
      error: typeof data?.error === 'string' ? data.error : 'Unable to load branch feedback questionnaire.',
    };
  } catch {
    return {
      found: false,
      branches: [],
      error: 'Unable to reach feedback service. Please check your connection and try again.',
    };
  }
}

/**
 * Resolve a legacy dedicated-feedback QR token (?t=...) to its branch, queue number, and questionnaire
 * strictly via the rate-limited `public-feedback-config` Edge Function (M-1).
 */
export async function resolveFeedbackToken(
  token: string,
  questionnaireCode?: string,
): Promise<FeedbackConfigResponse> {
  if (!isPublicApiConfigured) {
    return { found: false, branches: [], error: 'Feedback service is not configured.' };
  }

  const trimmed = token.trim();
  if (!trimmed) {
    return { found: false, branches: [], error: 'Tracking token is required.' };
  }

  try {
    const res = await publicFetch(`${supabaseUrl}/functions/v1/public-feedback-config`, {
      method: 'POST',
      headers: buildPublicHeaders(),
      body: JSON.stringify({
        action: 'resolve_token',
        token: trimmed,
        questionnaire: questionnaireCode?.trim() || null,
      }),
    });
    const data = (await res.json().catch(() => null)) as FeedbackConfigResponse | null;
    if (res.status === 429) {
      return {
        found: false,
        branches: [],
        error: typeof data?.error === 'string' ? data.error : 'Too many requests. Please wait a moment.',
      };
    }
    if (data && (typeof data.found === 'boolean' || Array.isArray(data.branches))) {
      return {
        ...data,
        branches: sanitizePublicBranches(data.branches),
      };
    }
    return {
      found: false,
      branches: [],
      error: typeof data?.error === 'string' ? data.error : 'Unable to verify feedback token.',
    };
  } catch {
    return {
      found: false,
      branches: [],
      error: 'Unable to reach feedback service. Please try again.',
    };
  }
}

/**
 * Validate an optional queue number against the selected active branch
 * strictly via the rate-limited `public-feedback-config` Edge Function.
 */
export async function validateBranchQueueNumber(
  branchRef: string,
  ticketNumber: string,
): Promise<TicketValidationResponse> {
  if (!isPublicApiConfigured) {
    return { valid: false, message: 'Feedback validation service is not configured.' };
  }

  const cleanBranch = branchRef.trim();
  const cleanTicket = ticketNumber.trim();
  if (!cleanBranch || !cleanTicket) {
    return { valid: false, message: 'Select a branch and enter a queue number to verify.' };
  }

  try {
    const res = await publicFetch(`${supabaseUrl}/functions/v1/public-feedback-config`, {
      method: 'POST',
      headers: buildPublicHeaders(),
      body: JSON.stringify({
        action: 'validate_ticket',
        branch: cleanBranch,
        ticket_number: cleanTicket,
      }),
    });
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 429) {
      return { valid: false, message: 'Too many validation attempts. Please wait a moment.' };
    }
    if (raw && typeof raw.valid === 'boolean') {
      return raw as unknown as TicketValidationResponse;
    }
    return {
      valid: false,
      message: typeof raw?.error === 'string'
        ? raw.error
        : 'Queue number could not be verified right now.',
    };
  } catch {
    return { valid: false, message: 'Unable to validate queue number right now.' };
  }
}

/**
 * Submit standalone public feedback strictly via the rate-limited `public-feedback-submit` Edge Function.
 * Direct PostgREST RPC fallback is intentionally removed (C-1).
 */
export async function submitBranchPublicFeedback(payload: {
  branchCode: string;
  ticketNumber?: string;
  token?: string;
  questionnaireCode?: string;
  questionnaireVersion?: number;
  language: PublicLang;
  answers: FeedbackAnswerInput[];
  rating?: number | null;
  categories?: string[];
  comments?: string | null;
  idempotencyKey: string;
}): Promise<FeedbackSubmitResponse> {
  if (!isPublicApiConfigured) {
    return { success: false, error: 'Feedback service is not configured.' };
  }

  const body = {
    branch: payload.branchCode,
    ticket_number: payload.ticketNumber?.trim() || null,
    token: payload.token?.trim() || null,
    questionnaire_code: payload.questionnaireCode || null,
    questionnaire_version: payload.questionnaireVersion ?? null,
    language: payload.language,
    answers: payload.answers,
    rating: payload.rating ?? null,
    categories: payload.categories ?? [],
    comments: payload.comments?.trim() || null,
    channel: 'public_web',
    idempotency_key: payload.idempotencyKey,
  };

  try {
    const res = await publicFetch(`${supabaseUrl}/functions/v1/public-feedback-submit`, {
      method: 'POST',
      headers: buildPublicHeaders(),
      body: JSON.stringify(body),
    }, { timeoutMs: 25_000, retries: 2 });
    const data = (await res.json().catch(() => null)) as FeedbackSubmitResponse | null;
    if (res.status === 429) {
      return {
        success: false,
        error: typeof data?.error === 'string' ? data.error : 'Too many feedback submissions. Please wait a moment.',
      };
    }
    if (data && typeof data.success === 'boolean') {
      return data;
    }
    return {
      success: false,
      error: typeof data?.error === 'string' ? data.error : 'Unable to submit feedback right now.',
    };
  } catch {
    return { success: false, error: 'Network error while submitting feedback. Please try again.' };
  }
}
