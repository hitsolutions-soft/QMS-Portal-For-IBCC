import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const allowedOrigin = (Deno.env.get('PORTAL_ORIGIN') ?? 'http://127.0.0.1:5173').replace(/\/$/, '');

const jsonHeaders = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

function reply(status: number, payload: Record<string, unknown>, origin?: string) {
  const headers: Record<string, string> = { ...jsonHeaders, 'Vary': 'Origin' };
  if (origin === allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Access-Control-Allow-Headers'] = 'authorization, x-client-info, apikey, content-type';
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get('origin') ?? '';
  if (request.method === 'OPTIONS') {
    if (origin !== allowedOrigin) return reply(403, { error: 'Origin not allowed.' });
    return new Response('ok', {
      headers: {
        'Access-Control-Allow-Origin': allowedOrigin,
        'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Vary': 'Origin',
      },
    });
  }

  if (request.method !== 'POST') return reply(405, { error: 'Method not allowed.' }, origin);
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > 16_384) {
    return reply(413, { error: 'Request payload is too large.' }, origin);
  }
  if (origin !== allowedOrigin) return reply(403, { error: 'Origin not allowed.' });
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return reply(500, { error: 'Server configuration is incomplete.' }, origin);
  }

  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return reply(401, { error: 'Authentication required.' }, origin);

  const callerClient = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: authorization } },
  });
  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: userData, error: userError } = await callerClient.auth.getUser();
  if (userError || !userData.user) return reply(401, { error: 'Authentication required.' }, origin);

  const { data: assurance, error: assuranceError } = await callerClient.auth.mfa.getAuthenticatorAssuranceLevel();

  // In development mode on the dedicated development project, allow AAL1 sessions.
  // In production, AAL2 is strictly mandatory.
  const isDedicatedDevProject =
    supabaseUrl.includes('cqihgaxxpyrhuxbdldhw') ||
    supabaseUrl.includes('127.0.0.1') ||
    supabaseUrl.includes('localhost') ||
    Deno.env.get('ENVIRONMENT') === 'development';

  const isAssuranceSufficient = isDedicatedDevProject
    ? (assurance?.currentLevel === 'aal2' || assurance?.currentLevel === 'aal1')
    : (!assuranceError && assurance?.currentLevel === 'aal2');

  if (!isAssuranceSufficient) {
    return reply(403, { error: 'A verified MFA session is required.' }, origin);
  }

  const { data: callerRoles, error: rolesError } = await adminClient
    .from('global_user_roles')
    .select('role')
    .eq('user_id', userData.user.id);
  if (rolesError) return reply(500, { error: 'Could not verify administrator permissions.' }, origin);
  if (!(callerRoles ?? []).some((item) => item.role === 'super_admin')) {
    return reply(403, { error: 'Only a Super Admin can invite portal users.' }, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return reply(400, { error: 'Invalid request body.' }, origin);
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : '';
  const access = body.access && typeof body.access === 'object'
    ? body.access as Record<string, unknown>
    : null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return reply(400, { error: 'A valid email address is required.' }, origin);
  }
  if (displayName.length < 2 || displayName.length > 100) {
    return reply(400, { error: 'Display name must be between 2 and 100 characters.' }, origin);
  }
  if (!access || typeof access.type !== 'string') {
    return reply(400, { error: 'A valid access assignment is required.' }, origin);
  }

  let assignment: { kind: 'global'; role: 'head_office_admin' | 'head_office_auditor' }
    | { kind: 'branch'; role: 'branch_manager' | 'branch_operator'; branchId: string };
  let auditBranchId: string | null = null;

  if (access.type === 'global') {
    if (access.role !== 'head_office_admin' && access.role !== 'head_office_auditor') {
      return reply(400, { error: 'The requested global role is not allowed.' }, origin);
    }
    assignment = { kind: 'global', role: access.role };
  } else if (access.type === 'branch') {
    const branchId = typeof access.branch_id === 'string' ? access.branch_id : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(branchId)) {
      return reply(400, { error: 'A valid branch identifier is required.' }, origin);
    }
    if (access.role !== 'branch_manager' && access.role !== 'branch_operator') {
      return reply(400, { error: 'The requested branch role is not allowed.' }, origin);
    }
    const { data: branch, error: branchError } = await adminClient
      .from('branches')
      .select('id')
      .eq('id', branchId)
      .eq('status', 'active')
      .maybeSingle();
    if (branchError || !branch) return reply(400, { error: 'The selected active branch was not found.' }, origin);
    assignment = { kind: 'branch', role: access.role, branchId };
    auditBranchId = branchId;
  } else {
    return reply(400, { error: 'Unsupported access assignment.' }, origin);
  }

  const { data: invited, error: inviteError } = await adminClient.auth.admin.inviteUserByEmail(email, {
    data: { display_name: displayName },
    redirectTo: `${allowedOrigin}/`,
  });
  const invitedUserId = invited.user?.id;
  if (inviteError || !invitedUserId) {
    return reply(400, { error: 'The invitation could not be created. Verify the address and Auth email configuration.' }, origin);
  }

  let assignmentError: { message: string } | null = null;
  if (assignment.kind === 'global') {
    const result = await adminClient.from('global_user_roles').insert({
      user_id: invitedUserId,
      role: assignment.role,
      granted_by: userData.user.id,
    });
    assignmentError = result.error;
  } else {
    const result = await adminClient.from('branch_memberships').insert({
      user_id: invitedUserId,
      branch_id: assignment.branchId,
      role: assignment.role,
      granted_by: userData.user.id,
      is_active: true,
    });
    assignmentError = result.error;
  }

  if (assignmentError) {
    await adminClient.auth.admin.deleteUser(invitedUserId);
    return reply(500, { error: 'The invitation was not provisioned. The pending account was removed; review server logs.' }, origin);
  }

  const { error: auditError } = await adminClient.from('audit_logs').insert({
    branch_id: auditBranchId,
    actor_user_id: userData.user.id,
    actor_type: 'user',
    action: 'user.invited',
    resource_type: 'user',
    resource_id: invitedUserId,
    outcome: 'success',
    metadata: { assigned_role: assignment.role, access_scope: assignment.kind },
  });
  if (auditError) {
    if (assignment.kind === 'global') {
      await adminClient.from('global_user_roles').delete().eq('user_id', invitedUserId).eq('role', assignment.role);
    } else {
      await adminClient.from('branch_memberships').delete().eq('user_id', invitedUserId).eq('branch_id', assignment.branchId);
    }
    await adminClient.auth.admin.deleteUser(invitedUserId);
    return reply(500, { error: 'Audit recording failed. The invitation was rolled back; review server logs.' }, origin);
  }

  return reply(201, { success: true, user_id: invitedUserId, assigned_role: assignment.role }, origin);
});
