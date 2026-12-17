import { computeSha256Hex, type RpcCaller } from './publicSecurity.ts';

const MANUAL_TICKET_REGEX = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,29}$/;
const BRANCH_REF_REGEX = /^[A-Za-z0-9_-]{2,64}$/;

export type QueueTrackRequest =
  | { mode: 'token'; token: string }
  | { mode: 'manual'; branchRef: string; ticketNumber: string }
  | { mode: 'invalid'; status: number; code: string; error: string };

export function parseQueueTrackParams(input: {
  token?: unknown;
  ticketNumber?: unknown;
  branchRef?: unknown;
}): QueueTrackRequest {
  const token = String(input.token ?? '').trim();
  const ticketNumber = String(input.ticketNumber ?? '').trim();
  const branchRef = String(input.branchRef ?? '').trim();

  // Direct QR opaque token takes precedence when provided
  if (token) {
    if (token.length < 10 || token.length > 128) {
      return {
        mode: 'invalid',
        status: 400,
        code: 'INVALID_TRACKING_TOKEN',
        error: 'Invalid or missing tracking token.',
      };
    }
    return { mode: 'token', token };
  }

  // Separate manual queue lookup by ticket/queue number (+ branch when required)
  if (ticketNumber || branchRef) {
    if (!ticketNumber || ticketNumber.length > 30 || !MANUAL_TICKET_REGEX.test(ticketNumber)) {
      return {
        mode: 'invalid',
        status: 400,
        code: 'INVALID_TICKET_NUMBER',
        error: 'Please enter a valid ticket or queue number.',
      };
    }
    if (branchRef && (branchRef.length > 64 || !BRANCH_REF_REGEX.test(branchRef))) {
      return {
        mode: 'invalid',
        status: 400,
        code: 'INVALID_BRANCH',
        error: 'Selected branch is not available.',
      };
    }
    return {
      mode: 'manual',
      branchRef,
      ticketNumber: ticketNumber.toUpperCase(),
    };
  }

  return {
    mode: 'invalid',
    status: 400,
    code: 'MISSING_LOOKUP_INPUT',
    error: 'Provide a tracking token or queue number.',
  };
}

export async function executeQueueTrackLookup(
  supabaseAdmin: RpcCaller,
  req: Exclude<QueueTrackRequest, { mode: 'invalid' }>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  if (req.mode === 'token') {
    const tokenHash = await computeSha256Hex(req.token);
    const { data, error } = await supabaseAdmin.rpc('public_track_ticket_by_token', {
      p_token_hash: tokenHash,
    });

    if (error) {
      return {
        status: 500,
        payload: { found: false, error: 'Failed to retrieve queue tracking information.' },
      };
    }

    const payload = (data ?? {}) as Record<string, unknown>;
    if (!payload.found) {
      return {
        status: 404,
        payload: {
          found: false,
          error:
            typeof payload.error === 'string'
              ? payload.error
              : 'Ticket not found or tracking token has expired.',
        },
      };
    }

    return { status: 200, payload };
  }

  const { data, error } = await supabaseAdmin.rpc('public_track_ticket_by_number', {
    p_branch_ref: req.branchRef,
    p_ticket_number: req.ticketNumber,
  });

  if (error) {
    return {
      status: 500,
      payload: { found: false, error: 'Failed to retrieve queue tracking information.' },
    };
  }

  const payload = (data ?? {}) as Record<string, unknown>;
  if (!payload.found) {
    const code = typeof payload.code === 'string' ? payload.code : undefined;
    const isClientValidation =
      code === 'BRANCH_REQUIRED' ||
      code === 'INVALID_BRANCH' ||
      code === 'INVALID_TICKET_NUMBER';
    return {
      status: isClientValidation ? 400 : 404,
      payload: {
        found: false,
        ...(code ? { code } : {}),
        error:
          typeof payload.error === 'string'
            ? payload.error
            : 'Ticket was not found for the selected branch today.',
      },
    };
  }

  return { status: 200, payload };
}
