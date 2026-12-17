import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  createBranchSyncIngestHandler,
  type IngestDbClient,
  type IngestInstallationRecord,
} from './handler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

function createSupabaseIngestClient(): IngestDbClient | null {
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
        .select('id, branch_id, installation_code, display_name, status, revoked_at, sync_protocol_version')
        .eq('api_key_hash', apiKeyHash)
        .maybeSingle();

      return {
        data: (data as IngestInstallationRecord | null) ?? null,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },

    async rpc(fn: string, args: Record<string, unknown>) {
      const { data, error } = await supabase.rpc(fn, args);
      return {
        data,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },
  };
}

const handler = createBranchSyncIngestHandler({
  createDbClient: createSupabaseIngestClient,
});

Deno.serve(handler);
