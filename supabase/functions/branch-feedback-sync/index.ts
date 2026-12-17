import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  createBranchFeedbackSyncHandler,
  type FeedbackSyncDbClient,
  type FeedbackSyncInstallationRecord,
} from './handler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

function createSupabaseFeedbackSyncClient(): FeedbackSyncDbClient | null {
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
        data: (data as FeedbackSyncInstallationRecord | null) ?? null,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },

    async getFeedbackSyncPayload(params) {
      const { data, error } = await supabase.rpc('get_branch_feedback_sync_payload', params);
      return {
        data,
        error: error ? { message: error.message, code: error.code } : null,
      };
    },
  };
}

const handler = createBranchFeedbackSyncHandler({
  createDbClient: createSupabaseFeedbackSyncClient,
});

Deno.serve(handler);
