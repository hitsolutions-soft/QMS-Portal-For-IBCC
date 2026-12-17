import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  createBranchRevokeHandler,
  type RevokeDbClient,
  type RevokeInstallationRecord,
} from './handler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

function createSupabaseRevokeClient(): RevokeDbClient | null {
  if (!supabaseUrl || !serviceRoleKey) {
    return null;
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  return {
    async findInstallationByKeyHash(apiKeyHash: string) {
      const { data, error } = await supabase
        .from('branch_installations')
        .select('id, branch_id, installation_code, display_name, status, revoked_at')
        .eq('api_key_hash', apiKeyHash)
        .maybeSingle();

      return {
        data: (data as RevokeInstallationRecord | null) ?? null,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },

    async revokeInstallationByKeyHash(params) {
      const { data, error } = await supabase.rpc('branch_revoke_installation_by_key_hash', params);
      return {
        data,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },
  };
}

const handler = createBranchRevokeHandler({
  createDbClient: createSupabaseRevokeClient,
});

Deno.serve(handler);
