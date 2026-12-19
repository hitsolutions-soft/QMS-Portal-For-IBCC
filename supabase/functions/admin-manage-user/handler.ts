/**
 * admin-manage-user — Super Admin account provisioning with portal-issued passwords.
 *
 * Actions:
 *   create        { email, display_name, password, access, must_change_password }
 *   set_password  { user_id, password, must_change_password }
 *   delete        { user_id }
 *
 * The handler is storage-agnostic: index.ts supplies a Supabase-backed implementation,
 * the local dashboard stack supplies a Postgres-backed one. Passwords are never logged.
 */

export type AccessAssignment =
  | { kind: 'global'; role: 'head_office_admin' | 'head_office_auditor' }
  | { kind: 'branch'; role: 'branch_manager' | 'branch_operator'; branchId: string };

export interface AuditEntry {
  branch_id: string | null;
  actor_user_id: string;
  action: string;
  resource_id: string;
  outcome: 'success' | 'failure';
  metadata: Record<string, unknown>;
}

export interface AdminUserBackend {
  /** Resolve the caller from the bearer token; null when the token is invalid. */
  getCallerId(authorization: string): Promise<string | null>;
  /** True when the caller's profile is active and holds super_admin. Throws on lookup failure. */
  isActiveSuperAdmin(userId: string): Promise<boolean>;
  isActiveBranch(branchId: string): Promise<boolean>;
  findUser(userId: string): Promise<{ id: string; display_name: string } | null>;
  createUser(input: { email: string; password: string; displayName: string; mustChangePassword: boolean }): Promise<{ id: string } | { error: string }>;
  setPassword(userId: string, password: string, mustChangePassword: boolean): Promise<string | null>;
  deleteUser(userId: string): Promise<string | null>;
  grantAccess(userId: string, access: AccessAssignment, grantedBy: string): Promise<string | null>;
  audit(entry: AuditEntry): Promise<string | null>;
}

export interface AdminManageUserConfig {
  allowedOrigin: string;
  createBackend: () => AdminUserBackend | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Same policy as src/lib/passwords.ts. */
export function passwordPolicyError(password: string): string | null {
  if (password.length < 10 || password.length > 72) return 'Password must be 10 to 72 characters long.';
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must include upper-case and lower-case letters and a number.';
  }
  return null;
}

function parseAccess(value: unknown): AccessAssignment | string {
  if (!value || typeof value !== 'object') return 'A valid access assignment is required.';
  const access = value as Record<string, unknown>;
  if (access.type === 'global') {
    if (access.role !== 'head_office_admin' && access.role !== 'head_office_auditor') {
      return 'The requested global role is not allowed.';
    }
    return { kind: 'global', role: access.role };
  }
  if (access.type === 'branch') {
    const branchId = typeof access.branch_id === 'string' ? access.branch_id : '';
    if (!UUID_RE.test(branchId)) return 'A valid branch identifier is required.';
    if (access.role !== 'branch_manager' && access.role !== 'branch_operator') {
      return 'The requested branch role is not allowed.';
    }
    return { kind: 'branch', role: access.role, branchId };
  }
  return 'Unsupported access assignment.';
}

export function createAdminManageUserHandler(config: AdminManageUserConfig) {
  const allowedOrigin = config.allowedOrigin.replace(/\/$/, '');
  const corsHeaders = {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };

  function reply(status: number, payload: Record<string, unknown>, origin?: string) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Vary': 'Origin' };
    if (origin === allowedOrigin) Object.assign(headers, corsHeaders);
    return new Response(JSON.stringify(payload), { status, headers });
  }

  return async function handle(request: Request): Promise<Response> {
    const origin = request.headers.get('origin') ?? '';
    if (request.method === 'OPTIONS') {
      if (origin !== allowedOrigin) return reply(403, { error: 'Origin not allowed.' });
      return new Response('ok', { headers: { ...corsHeaders, 'Vary': 'Origin' } });
    }
    if (request.method !== 'POST') return reply(405, { error: 'Method not allowed.' }, origin);
    const declaredLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > 16_384) {
      return reply(413, { error: 'Request payload is too large.' }, origin);
    }
    if (origin !== allowedOrigin) return reply(403, { error: 'Origin not allowed.' });

    const backend = config.createBackend();
    if (!backend) return reply(500, { error: 'Server configuration is incomplete.' }, origin);

    const authorization = request.headers.get('authorization') ?? '';
    if (!authorization.startsWith('Bearer ')) return reply(401, { error: 'Authentication required.' }, origin);
    const callerId = await backend.getCallerId(authorization);
    if (!callerId) return reply(401, { error: 'Authentication required.' }, origin);

    try {
      if (!(await backend.isActiveSuperAdmin(callerId))) {
        return reply(403, { error: 'Only an active Super Admin can manage portal accounts.' }, origin);
      }
    } catch {
      return reply(500, { error: 'Could not verify administrator permissions.' }, origin);
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return reply(400, { error: 'Invalid request body.' }, origin);
    }

    const action = body.action;
    const password = typeof body.password === 'string' ? body.password : '';
    const mustChangePassword = body.must_change_password !== false;

    if (action === 'create') {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : '';
      if (!EMAIL_RE.test(email) || email.length > 254) return reply(400, { error: 'A valid email address is required.' }, origin);
      if (displayName.length < 2 || displayName.length > 100) {
        return reply(400, { error: 'Full name must be between 2 and 100 characters.' }, origin);
      }
      const policyError = passwordPolicyError(password);
      if (policyError) return reply(400, { error: policyError }, origin);
      const access = parseAccess(body.access);
      if (typeof access === 'string') return reply(400, { error: access }, origin);
      if (access.kind === 'branch' && !(await backend.isActiveBranch(access.branchId))) {
        return reply(400, { error: 'The selected active branch was not found.' }, origin);
      }

      const created = await backend.createUser({ email, password, displayName, mustChangePassword });
      if ('error' in created) return reply(400, { error: created.error }, origin);

      const grantError = await backend.grantAccess(created.id, access, callerId);
      const auditError = grantError ? null : await backend.audit({
        branch_id: access.kind === 'branch' ? access.branchId : null,
        actor_user_id: callerId,
        action: 'user.created',
        resource_id: created.id,
        outcome: 'success',
        metadata: { assigned_role: access.role, access_scope: access.kind, must_change_password: mustChangePassword },
      });
      if (grantError || auditError) {
        await backend.deleteUser(created.id);
        return reply(500, { error: 'The account could not be provisioned and was removed. Review server logs.' }, origin);
      }
      return reply(201, { success: true, user_id: created.id }, origin);
    }

    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    if (!UUID_RE.test(userId)) return reply(400, { error: 'A valid user identifier is required.' }, origin);
    if (userId === callerId) {
      return reply(400, {
        error: action === 'delete'
          ? 'You cannot delete your own account.'
          : 'Use Change password in the top bar to change your own password.',
      }, origin);
    }
    const target = await backend.findUser(userId);
    if (!target) return reply(404, { error: 'User not found.' }, origin);

    if (action === 'set_password') {
      const policyError = passwordPolicyError(password);
      if (policyError) return reply(400, { error: policyError }, origin);
      const updateError = await backend.setPassword(userId, password, mustChangePassword);
      if (updateError) return reply(500, { error: 'The password could not be updated.' }, origin);
      await backend.audit({
        branch_id: null,
        actor_user_id: callerId,
        action: 'user.password_reset',
        resource_id: userId,
        outcome: 'success',
        metadata: { must_change_password: mustChangePassword },
      });
      return reply(200, { success: true }, origin);
    }

    if (action === 'delete') {
      const auditError = await backend.audit({
        branch_id: null,
        actor_user_id: callerId,
        action: 'user.deleted',
        resource_id: userId,
        outcome: 'success',
        metadata: { display_name: target.display_name },
      });
      if (auditError) return reply(500, { error: 'Audit recording failed; the account was not deleted.' }, origin);
      const deleteError = await backend.deleteUser(userId);
      if (deleteError) {
        await backend.audit({
          branch_id: null,
          actor_user_id: callerId,
          action: 'user.delete_failed',
          resource_id: userId,
          outcome: 'failure',
          metadata: {},
        });
        return reply(500, { error: 'The account could not be deleted.' }, origin);
      }
      return reply(200, { success: true }, origin);
    }

    return reply(400, { error: 'Unsupported action.' }, origin);
  };
}
