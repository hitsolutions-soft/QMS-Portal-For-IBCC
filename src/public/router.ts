import type { PublicRoute } from './types';

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value).trim();
  } catch {
    return value.trim();
  }
}

/**
 * Parse canonical public routes AND legacy hash/query QR URLs:
 * Canonical:
 *   - /                       -> home
 *   - /track                  -> track (empty token)
 *   - /track/{opaque_token}   -> track (with token)
 *   - /feedback               -> feedback (with optional ?b=&q=&ticket=)
 *
 * Legacy QR compatibility:
 *   - /#/track?t={token}      -> track
 *   - /#/track/{token}        -> track
 *   - /?t={token} | /?token=  -> track
 *   - /#/feedback?b=&q=       -> feedback
 */
export function parsePublicLocation(
  pathname: string,
  search: string,
  hash: string,
): { route: PublicRoute; canonicalPath: string | null } {
  const cleanPath = (pathname || '/').replace(/\/+$/, '') || '/';
  const searchParams = new URLSearchParams(search || '');
  const rawHash = hash || '';
  const hashBody = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const [hashPathRaw, hashQueryRaw = ''] = hashBody.split('?');
  const hashPath = (hashPathRaw || '').replace(/\/+$/, '');
  const hashParams = new URLSearchParams(hashQueryRaw);

  // 1. Canonical /track/{opaque_token} or /track (manual lookup)
  if (cleanPath === '/track' || cleanPath.startsWith('/track/')) {
    const pathToken = cleanPath.startsWith('/track/')
      ? safeDecode(cleanPath.slice('/track/'.length))
      : '';
    const queryToken = (searchParams.get('t') || searchParams.get('token') || '').trim();
    const token = pathToken || queryToken;
    const canonical = token ? `/track/${encodeURIComponent(token)}` : '/track';
    const needsNormalize = Boolean(queryToken && !pathToken);
    const branchRef = !token
      ? (searchParams.get('b') || searchParams.get('branch') || '').trim()
      : '';
    const ticketNumber = !token
      ? (searchParams.get('ticket') || searchParams.get('queue') || '').trim()
      : '';
    return {
      route: {
        kind: 'track',
        token,
        ...(branchRef ? { branchRef } : {}),
        ...(ticketNumber ? { ticketNumber } : {}),
      },
      canonicalPath: needsNormalize ? canonical : null,
    };
  }

  // 2. Canonical /feedback (preserves optional ?b=, ?q=, ?ticket=, and legacy dedicated-feedback ?t=/?token=)
  if (cleanPath === '/feedback') {
    const branchRef = (searchParams.get('b') || searchParams.get('branch') || '').trim();
    const questionnaireCode = (searchParams.get('q') || searchParams.get('questionnaire') || '').trim();
    const ticketNumber = (searchParams.get('ticket') || searchParams.get('queue') || '').trim();
    const token = (searchParams.get('t') || searchParams.get('token') || '').trim();
    return {
      route: { kind: 'feedback', branchRef, questionnaireCode, ticketNumber, token },
      canonicalPath: null,
    };
  }

  // 3. Legacy hash routes: /#/track/{token}, /#/track?t={token}, #track?t={token}
  if (
    hashPath === '/track' ||
    hashPath === 'track' ||
    hashPath.startsWith('/track/') ||
    hashPath.startsWith('track/')
  ) {
    let token = '';
    if (hashPath.startsWith('/track/')) {
      token = safeDecode(hashPath.slice('/track/'.length));
    } else if (hashPath.startsWith('track/')) {
      token = safeDecode(hashPath.slice('track/'.length));
    }
    if (!token) {
      token = (hashParams.get('t') || hashParams.get('token') || searchParams.get('t') || searchParams.get('token') || '').trim();
    }
    const canonical = token ? `/track/${encodeURIComponent(token)}` : '/track';
    return {
      route: { kind: 'track', token },
      canonicalPath: canonical,
    };
  }

  // 4. Legacy hash feedback poster / dedicated-feedback QR: /#/feedback?q=...&b=... or /#/feedback?t={token}
  if (hashPath === '/feedback' || hashPath === 'feedback') {
    const branchRef = (hashParams.get('b') || hashParams.get('branch') || searchParams.get('b') || searchParams.get('branch') || '').trim();
    const questionnaireCode = (hashParams.get('q') || hashParams.get('questionnaire') || searchParams.get('q') || '').trim();
    const ticketNumber = (hashParams.get('ticket') || hashParams.get('queue') || searchParams.get('ticket') || searchParams.get('queue') || '').trim();
    const token = (hashParams.get('t') || hashParams.get('token') || searchParams.get('t') || searchParams.get('token') || '').trim();
    const nextParams = new URLSearchParams();
    if (branchRef) nextParams.set('b', branchRef);
    if (questionnaireCode) nextParams.set('q', questionnaireCode);
    if (ticketNumber) nextParams.set('ticket', ticketNumber);
    if (token) nextParams.set('t', token);
    const qs = nextParams.toString();
    return {
      route: { kind: 'feedback', branchRef, questionnaireCode, ticketNumber, token },
      canonicalPath: qs ? `/feedback?${qs}` : '/feedback',
    };
  }

  // 5. Legacy root query token: /?t={token} or /?token={token}
  const rootToken = (searchParams.get('t') || searchParams.get('token') || hashParams.get('t') || hashParams.get('token') || '').trim();
  if (rootToken) {
    return {
      route: { kind: 'track', token: rootToken },
      canonicalPath: `/track/${encodeURIComponent(rootToken)}`,
    };
  }

  // 6. Public Home
  if (cleanPath === '/') {
    return { route: { kind: 'home' }, canonicalPath: null };
  }

  return { route: { kind: 'not-found' }, canonicalPath: null };
}

/**
 * Helper used by the Head Office Portal host to detect if an incoming URL belongs
 * to legacy public QR tracking or public feedback routes (never matching `/`).
 */
export function detectLegacyPublicRouteOnAdminHost(
  pathname: string,
  search: string,
  hash: string,
): { isPublic: boolean; targetPath: string } {
  const cleanPath = (pathname || '/').replace(/\/+$/, '') || '/';
  const parsed = parsePublicLocation(pathname, search, hash);

  if (parsed.route.kind === 'track') {
    const target = parsed.route.token
      ? `/track/${encodeURIComponent(parsed.route.token)}`
      : '/track';
    return { isPublic: true, targetPath: target };
  }

  if (parsed.route.kind === 'feedback') {
    const params = new URLSearchParams();
    if (parsed.route.branchRef) params.set('b', parsed.route.branchRef);
    if (parsed.route.questionnaireCode) params.set('q', parsed.route.questionnaireCode);
    if (parsed.route.ticketNumber) params.set('ticket', parsed.route.ticketNumber);
    if (parsed.route.token) params.set('t', parsed.route.token);
    const qs = params.toString();
    return { isPublic: true, targetPath: qs ? `/feedback?${qs}` : '/feedback' };
  }

  if (cleanPath === '/public' || cleanPath === '/public/') {
    return { isPublic: true, targetPath: '/' };
  }

  return { isPublic: false, targetPath: '/' };
}

export function navigatePublic(path: string, replace = false): void {
  if (typeof window === 'undefined') return;
  if (replace) {
    window.history.replaceState({}, '', path);
  } else {
    window.history.pushState({}, '', path);
  }
  window.dispatchEvent(new PopStateEvent('popstate'));
}
