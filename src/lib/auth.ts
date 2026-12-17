import type { Session } from '@supabase/supabase-js';
import { supabase } from './supabase.ts';
import type { PortalAccess } from './types.ts';

export const DEV_BYPASS_USER_ID = '00000000-0000-0000-0000-00000000de01';

export const DEV_BYPASS_PORTAL_ACCESS: PortalAccess = {
  branches: [],
  globalRoles: ['super_admin'],
  memberships: [],
};

const LOCAL_DEV_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface DevAuthBypassContext {
  isDev: boolean;
  isProd: boolean;
  mode?: string;
  bypassFlag?: string;
  vercelEnv?: string;
  hostname?: string;
}

export function evaluateDevAuthBypass(ctx: DevAuthBypassContext): boolean {
  if (!ctx.isDev || ctx.isProd) return false;
  if (ctx.mode && ctx.mode !== 'development') return false;

  const vercelEnv = (ctx.vercelEnv ?? '').trim().toLowerCase();
  if (vercelEnv && vercelEnv !== 'development') return false;

  if (ctx.hostname !== undefined) {
    const host = ctx.hostname.trim().toLowerCase();
    if (!LOCAL_DEV_HOSTNAMES.has(host)) return false;
  }

  return (ctx.bypassFlag ?? '').trim().toLowerCase() === 'true';
}

export function isDevAuthBypassEnabled(): boolean {
  if (typeof import.meta.env === 'undefined') return false;
  if (!import.meta.env.DEV || import.meta.env.PROD || import.meta.env.MODE !== 'development') {
    return false;
  }
  return evaluateDevAuthBypass({
    isDev: Boolean(import.meta.env.DEV),
    isProd: Boolean(import.meta.env.PROD),
    mode: import.meta.env.MODE,
    bypassFlag: import.meta.env.VITE_DEV_AUTH_BYPASS,
    vercelEnv: import.meta.env.VITE_VERCEL_ENV,
    hostname: typeof window !== 'undefined' ? window.location.hostname : undefined,
  });
}

export function createDevBypassSession(): Session {
  const nowIso = new Date().toISOString();
  return {
    access_token: '',
    refresh_token: '',
    expires_in: 3600,
    token_type: 'bearer',
    user: {
      id: DEV_BYPASS_USER_ID,
      aud: 'authenticated',
      role: 'authenticated',
      email: 'dev-bypass@localhost',
      created_at: nowIso,
      app_metadata: { provider: 'local_dev_bypass', providers: ['local_dev_bypass'], dev_auth_bypass: true },
      user_metadata: { display_name: 'Local Dev Admin' },
    },
  };
}

export function isDevBypassSession(session?: Session | null): boolean {
  if (
    typeof import.meta.env !== 'undefined' &&
    (!import.meta.env.DEV || import.meta.env.PROD || import.meta.env.MODE !== 'development')
  ) {
    return false;
  }
  if (!session) return false;
  return (
    session.user.id === DEV_BYPASS_USER_ID ||
    session.user.app_metadata?.dev_auth_bypass === true
  );
}

export type AuthGateResult =
  | { status: 'signed-out' }
  | { status: 'ready'; session: Session }
  | { status: 'error'; message: string };

export async function resolveAuthGate(
  session: Session | null,
  options?: { allowDevBypass?: boolean; devBypassEnabled?: boolean },
): Promise<AuthGateResult> {
  const isProdRuntime =
    typeof import.meta.env !== 'undefined' &&
    (!import.meta.env.DEV || import.meta.env.PROD || import.meta.env.MODE !== 'development');

  const devBypassAllowed =
    !isProdRuntime &&
    (options?.allowDevBypass ?? true) &&
    (options?.devBypassEnabled ?? isDevAuthBypassEnabled());

  if (!session) {
    if (devBypassAllowed) {
      return { status: 'ready', session: createDevBypassSession() };
    }
    return { status: 'signed-out' };
  }

  if (isDevBypassSession(session)) {
    return devBypassAllowed ? { status: 'ready', session } : { status: 'signed-out' };
  }

  if (!supabase) return { status: 'error', message: 'Supabase is not configured.' };

  // Password-only authentication: any valid authenticated Supabase session proceeds
  // directly to the portal; database RLS enforces active-account and RBAC policies.
  return { status: 'ready', session };
}
