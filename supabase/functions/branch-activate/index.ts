import { createClient } from 'npm:@supabase/supabase-js@2';
import { createBranchActivateHandler } from './handler.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

const handler = createBranchActivateHandler({
  supabaseUrl,
  createRpcClient: () => {
    if (!supabaseUrl || !serviceRoleKey) {
      return null;
    }
    return createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  },
});

Deno.serve(handler);
