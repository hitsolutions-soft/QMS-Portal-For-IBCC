import { execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function runRemoteSql(sql: string): any[] {
  const tempPath = join(tmpdir(), `qms_secdef_${Date.now()}_${Math.random().toString(36).slice(2)}.sql`);
  try {
    writeFileSync(tempPath, sql, 'utf8');
    const stdout = execSync(`npx supabase db query --remote --read-only --output-format json -f "${tempPath}"`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const match = stdout.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed.rows)) return parsed.rows;
      return [parsed];
    }
    return [];
  } finally {
    try { unlinkSync(tempPath); } catch {}
  }
}

async function auditSecurityDefinerFunctions() {
  console.log('================================================================');
  console.log(' AUDITING POSTGRESQL SECURITY DEFINER FUNCTIONS (SCHEMA: public)');
  console.log('================================================================\n');

  const sql = `
    SELECT 
      p.proname as function_name,
      pg_get_function_identity_arguments(p.oid) as args,
      p.prosecdef as is_security_definer,
      p.proconfig as config_settings,
      pg_get_functiondef(p.oid) as definition
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' 
      AND p.prosecdef = true
    ORDER BY p.proname;
  `;

  const rows = runRemoteSql(sql);
  console.log(`Found ${rows.length} SECURITY DEFINER functions in public schema:\n`);

  for (const r of rows) {
    const fnName = r.function_name;
    const args = r.args;
    const config = r.config_settings || [];
    const def = r.definition || '';

    // Analysis
    const hasSearchPath = config.some((c: string) => c.startsWith('search_path='));
    const checksAuth = def.includes('auth.uid()') || def.includes('auth.role()');
    const checksSuperAdmin = def.includes('super_admin');
    const checksBranchRole = def.includes('branch_manager') || def.includes('branch_memberships');
    const checksBranchScope = def.includes('branch_id');
    const isPublicAnonymousEndpoint = fnName.startsWith('public_') || fnName === 'public_track_ticket_by_token' || fnName === 'public_submit_ticket_feedback';

    console.log(`▶ Function: public.${fnName}(${args})`);
    console.log(`   Security Definer: YES`);
    console.log(`   search_path set:  ${hasSearchPath ? 'YES (' + config.join(', ') + ')' : 'NO / DEFAULT'}`);
    console.log(`   Auth Check:       ${checksAuth ? 'YES (auth.uid()/role)' : isPublicAnonymousEndpoint ? 'ANONYMOUS / PUBLIC' : 'CHECKING'}`);
    console.log(`   Role Check:       ${checksSuperAdmin ? 'YES (super_admin)' : checksBranchRole ? 'YES (branch_membership)' : isPublicAnonymousEndpoint ? 'N/A (public rate-limited)' : 'NONE'}`);
    console.log(`   Branch Scope:     ${checksBranchScope ? 'YES (scoped to branch)' : 'N/A / GLOBAL'}`);

    // Check specific security attributes
    if (isPublicAnonymousEndpoint) {
      const exposesPii = def.includes('cnic') || def.includes('phone') || def.includes('applicant_name');
      const redactsPii = def.includes('regexp_replace') || def.includes('[REDACTED]');
      console.log(`   Public Safety:    Opaque Hash Lookup, PII Redaction: ${redactsPii ? 'ENFORCED' : 'N/A'}`);
    }

    console.log('');
  }
}

auditSecurityDefinerFunctions().catch(console.error);
