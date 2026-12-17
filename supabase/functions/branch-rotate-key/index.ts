import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  createBranchRotateKeyHandler,
  type RotateDbClient,
  type RotateInstallationRecord,
} from './handler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

function createSupabaseRotateClient(): RotateDbClient | null {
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
        data: (data as RotateInstallationRecord | null) ?? null,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },

    async rotateInstallationKeyByHash(params) {
      const { data, error } = await supabase.rpc('branch_rotate_installation_key_by_hash', params);
      return {
        data,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },
  };
}

const handler = createBranchRotateKeyHandler({
  supabaseUrl,
  createDbClient: createSupabaseRotateClient,
});

Deno.serve(handler);
