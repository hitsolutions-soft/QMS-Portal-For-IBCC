import { createClient } from '@supabase/supabase-js';

const supabaseUrl = (
  typeof import.meta.env !== 'undefined' ? (import.meta.env.VITE_SUPABASE_URL ?? '') : ''
).trim();
const supabasePublishableKey = (
  typeof import.meta.env !== 'undefined'
    ? (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_SUPABASE_ANON_KEY || '')
    : ''
).trim();

export const isSupabaseConfigured = Boolean(
  supabaseUrl && supabasePublishableKey && !supabaseUrl.includes('YOUR_PROJECT_REF'),
);

// A tab-scoped store limits persistence on shared Head Office workstations.
// It is still JavaScript-accessible: XSS prevention and a strict CSP remain essential.
export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabasePublishableKey, {
      auth: {
        storage: typeof window !== 'undefined' ? window.sessionStorage : undefined,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
      global: {
        headers: { 'X-Client-Info': 'qms-head-office-portal/0.1.0' },
      },
    })
  : null;
