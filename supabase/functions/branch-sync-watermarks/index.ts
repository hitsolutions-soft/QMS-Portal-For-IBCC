import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  createBranchSyncWatermarksHandler,
  type WatermarkInstallationRecord,
  type WatermarksDbClient,
} from './handler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

function createSupabaseWatermarksClient(): WatermarksDbClient | null {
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
        .select('id, branch_id, installation_code, display_name, status, revoked_at, sync_protocol_version, sync_protocol_upgraded_at')
        .eq('api_key_hash', apiKeyHash)
        .single();

      return {
        data: (data as WatermarkInstallationRecord | null) ?? null,
        error: error ? { message: error.message } : null,
      };
    },

    async getWatermarks(installationId: string) {
      const { data, error } = await supabase.rpc('get_branch_sync_watermarks', {
        p_installation_id: installationId,
      });

      return {
        data,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },
  };
}

const handler = createBranchSyncWatermarksHandler({
  createDbClient: createSupabaseWatermarksClient,
});

Deno.serve(handler);
