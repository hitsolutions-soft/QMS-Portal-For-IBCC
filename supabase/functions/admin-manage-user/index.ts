import { createClient } from 'npm:@supabase/supabase-js@2';
import { createAdminManageUserHandler, type AdminUserBackend } from './handler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const allowedOrigin = Deno.env.get('PORTAL_ORIGIN') ?? 'http://127.0.0.1:5173';

function createSupabaseBackend(): AdminUserBackend | null {
  if (!supabaseUrl || !anonKey || !serviceRoleKey) return null;
  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  return {
    async getCallerId(authorization) {
      const callerClient = createClient(supabaseUrl, anonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: authorization } },
      });
      const { data, error } = await callerClient.auth.getUser();
      return error || !data.user ? null : data.user.id;
    },

    async isActiveSuperAdmin(userId) {
      const [profile, roles] = await Promise.all([
        adminClient.from('profiles').select('is_active').eq('id', userId).maybeSingle(),
        adminClient.from('global_user_roles').select('role').eq('user_id', userId),
      ]);
      if (profile.error || roles.error) throw new Error('lookup failed');
      return Boolean(profile.data?.is_active) && (roles.data ?? []).some((item) => item.role === 'super_admin');
    },

    async isActiveBranch(branchId) {
      const { data, error } = await adminClient.from('branches').select('id').eq('id', branchId).eq('status', 'active').maybeSingle();
      return !error && Boolean(data);
    },

    async findUser(userId) {
      const { data } = await adminClient.from('profiles').select('id, display_name').eq('id', userId).maybeSingle();
      return data ?? null;
    },

    async createUser({ email, password, displayName, mustChangePassword }) {
      const { data, error } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { display_name: displayName, must_change_password: mustChangePassword },
      });
      if (error || !data.user) {
        return { error: /already|registered|exists/i.test(error?.message ?? '') ? 'An account with this email already exists.' : 'The account could not be created.' };
      }
      return { id: data.user.id };
    },

    async setPassword(userId, password, mustChangePassword) {
      const { error } = await adminClient.auth.admin.updateUserById(userId, {
        password,
        user_metadata: { must_change_password: mustChangePassword },
      });
      return error ? error.message : null;
    },

    async deleteUser(userId) {
      const { error } = await adminClient.auth.admin.deleteUser(userId);
      return error ? error.message : null;
    },

    async grantAccess(userId, access, grantedBy) {
      const { error } = access.kind === 'global'
        ? await adminClient.from('global_user_roles').insert({ user_id: userId, role: access.role, granted_by: grantedBy })
        : await adminClient.from('branch_memberships').insert({
          user_id: userId, branch_id: access.branchId, role: access.role, granted_by: grantedBy, is_active: true,
        });
      return error ? error.message : null;
    },

    async audit(entry) {
      const { error } = await adminClient.from('audit_logs').insert({ ...entry, actor_type: 'user', resource_type: 'user' });
      return error ? error.message : null;
    },
  };
}

Deno.serve(createAdminManageUserHandler({ allowedOrigin, createBackend: createSupabaseBackend }));
