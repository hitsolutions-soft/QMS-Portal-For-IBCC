/**
 * Tests for password-only frontend auth gate logic, MFA removal, and dev-only auth bypass safety.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '@supabase/supabase-js';
import {
  DEV_BYPASS_PORTAL_ACCESS,
  DEV_BYPASS_USER_ID,
  createDevBypassSession,
  evaluateDevAuthBypass,
  isDevAuthBypassEnabled,
  isDevBypassSession,
  resolveAuthGate,
} from '../src/lib/auth.ts';

function createRealUserSession(id: string, email: string): Session {
  const nowIso = new Date().toISOString();
  return {
    access_token: 'mock-aal1-jwt',
    refresh_token: 'mock-refresh-token',
    expires_in: 3600,
    token_type: 'bearer',
    user: {
      id,
      aud: 'authenticated',
      role: 'authenticated',
      email,
      created_at: nowIso,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { display_name: 'Registered User' },
    },
  };
}

function collectFiles(dir: string, extRegex: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, extRegex));
    } else if (extRegex.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  console.log('\n============================================================');
  console.log('FRONTEND PASSWORD-ONLY AUTH GATE & SAFETY TESTS');
  console.log('============================================================\n');

  // ---------------------------------------------------------------------------
  // Suite 1: Password-Only Auth Gate & MFA Removal Checks
  // ---------------------------------------------------------------------------
  const rSignedOut = await resolveAuthGate(null, { devBypassEnabled: false });
  assert.equal(rSignedOut.status, 'signed-out', 'Signed-out user must receive signed-out status');
  console.log('  ✓ PASS: Signed-out session returns signed-out status when bypass is off');

  // Outside Vite with no configured supabase client, a real session reports config error rather than MFA prompt
  const realUser = createRealUserSession('0b60c490-a0e0-4b19-a4ba-29bf6e9b2b01', 'ibcc.qmsportal@gmail.com');
  const rNoClient = await resolveAuthGate(realUser, { devBypassEnabled: false });
  assert.equal(rNoClient.status, 'error', 'Missing Supabase client must return configuration error');
  console.log('  ✓ PASS: Missing Supabase client returns safe configuration error (no MFA prompt)');

  // Verify MFA enrollment/challenge/bypass symbols are removed from frontend auth & portal chrome
  const checkedAuthFiles = [
    join(process.cwd(), 'src', 'lib', 'auth.ts'),
    join(process.cwd(), 'src', 'App.tsx'),
    join(process.cwd(), 'src', 'components', 'layout', 'Sidebar.tsx'),
    join(process.cwd(), 'src', 'pages', 'SystemSettings.tsx'),
    join(process.cwd(), 'supabase', 'functions', 'admin-invite-user', 'index.ts'),
  ];
  for (const file of checkedAuthFiles) {
    const content = readFileSync(file, 'utf8');
    assert.equal(
      /supabase\.auth\.mfa|callerClient\.auth\.mfa|getAuthenticatorAssuranceLevel|MfaEnrollmentScreen|MfaChallengeScreen|isTempPasswordOnlyEmail|TEMP_PASSWORD_ONLY_ADMIN_EMAIL|verifyTotp/i.test(
        content,
      ),
      false,
      `Residual MFA/TOTP gate reference detected in ${file}`,
    );
  }
  console.log('  ✓ PASS: Zero MFA/TOTP enrollment, challenge, or temporary bypass code in frontend & Edge Functions');

  // Verify admin-invite-user Edge Function preserves JWT, active profile, and super_admin checks
  const inviteFn = readFileSync(
    join(process.cwd(), 'supabase', 'functions', 'admin-invite-user', 'index.ts'),
    'utf8',
  );
  assert.ok(inviteFn.includes('callerClient.auth.getUser()'), 'admin-invite-user must verify caller JWT');
  assert.ok(inviteFn.includes(".from('profiles')"), 'admin-invite-user must verify caller profile is_active');
  assert.ok(inviteFn.includes("item.role === 'super_admin'"), 'admin-invite-user must enforce super_admin role');
  console.log('  ✓ PASS: admin-invite-user Edge Function enforces JWT auth, active profile, and super_admin RBAC');

  // Verify admin-manage-user (create with password / reset password / delete) keeps the same gates
  const manageIndex = readFileSync(join(process.cwd(), 'supabase', 'functions', 'admin-manage-user', 'index.ts'), 'utf8');
  const manageHandler = readFileSync(join(process.cwd(), 'supabase', 'functions', 'admin-manage-user', 'handler.ts'), 'utf8');
  assert.ok(manageIndex.includes('callerClient.auth.getUser()'), 'admin-manage-user must verify caller JWT');
  assert.ok(manageIndex.includes(".from('profiles').select('is_active')"), 'admin-manage-user must verify caller profile is_active');
  assert.ok(manageIndex.includes("item.role === 'super_admin'"), 'admin-manage-user must enforce super_admin role');
  assert.ok(manageHandler.includes('isActiveSuperAdmin(callerId)'), 'admin-manage-user handler must gate every action on an active Super Admin');
  assert.ok(manageHandler.includes('userId === callerId'), 'admin-manage-user must refuse self-delete and self password reset');
  assert.ok(!/console\.(log|info|warn|error)\([^)]*password/i.test(manageHandler + manageIndex), 'admin-manage-user must never log passwords');
  console.log('  ✓ PASS: admin-manage-user Edge Function enforces JWT auth, active Super Admin, self-protection, and no password logging');

  // Verify password-only migration structure & reconciled remote migration presence
  const reconciledMigrationPath = join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261209000100_temp_super_admin_72h_mfa_exception.sql',
  );
  const passwordOnlyMigrationPath = join(
    process.cwd(),
    'supabase',
    'migrations',
    '20261213000100_enable_password_only_auth.sql',
  );
  assert.ok(existsSync(reconciledMigrationPath), 'Reconciled migration 20261209000100 must exist locally');
  assert.ok(existsSync(passwordOnlyMigrationPath), 'Password-only migration 20261213000100 must exist locally');

  const pwSql = readFileSync(passwordOnlyMigrationPath, 'utf8');
  assert.ok(pwSql.includes('DROP FUNCTION IF EXISTS public.get_my_session_mfa_status();'), 'Must drop unused MFA status RPC');
  assert.ok(pwSql.includes("'temp_super_admin_aal1_expires_at'"), 'Must clean up expired temp MFA exception settings');
  assert.ok(pwSql.includes('ALTER FUNCTION private.is_aal_sufficient() OWNER TO postgres;'), 'Must explicitly set safe postgres owner on private.is_aal_sufficient()');
  assert.ok(pwSql.includes('rolbypassrls'), 'Must verify BYPASSRLS privilege on function owner role');
  assert.ok(pwSql.includes("SET search_path = ''"), 'Must pin empty search_path on SECURITY DEFINER function');
  assert.ok(pwSql.includes("(SELECT auth.jwt() ->> 'aal') IN ('aal1', 'aal2')"), 'Must fail closed on missing/invalid aal claims without coalesce fallback');
  assert.equal(/coalesce\s*\([^)]*'aal'[^)]*,\s*'aal1'\)/i.test(pwSql), false, 'Must not default missing aal claim to aal1');
  assert.ok(pwSql.includes('u.email_confirmed_at IS NOT NULL'), 'Must enforce confirmed email on auth.users');
  assert.ok(pwSql.includes('p.is_active = true'), 'Must enforce active profile status');
  assert.ok(pwSql.includes('u.deleted_at IS NULL'), 'Must reject deleted auth users');
  assert.ok(pwSql.includes('u.banned_until IS NULL OR u.banned_until <= now()'), 'Must reject banned auth users');
  assert.ok(!/DISABLE ROW LEVEL SECURITY/i.test(pwSql), 'Migration must never disable RLS');
  console.log('  ✓ PASS: Migrations 20261209000100 (reconciled) and 20261213000100 (hardened password-only auth) verified');

  // ---------------------------------------------------------------------------
  // Suite 2: Development-Only Authentication Bypass Guard Tests
  // ---------------------------------------------------------------------------
  assert.equal(
    isDevAuthBypassEnabled(),
    false,
    'Bypass must default to false outside Vite dev server',
  );

  for (const flag of [undefined, '', 'false', 'FALSE', '0', '1', 'yes']) {
    assert.equal(
      evaluateDevAuthBypass({
        isDev: true,
        isProd: false,
        mode: 'development',
        bypassFlag: flag,
        hostname: '127.0.0.1',
      }),
      false,
      `Bypass must stay disabled for flag=${String(flag)}`,
    );
  }
  console.log('  ✓ PASS: Bypass requires explicit VITE_DEV_AUTH_BYPASS=true');

  for (const host of ['127.0.0.1', 'localhost', '[::1]', '::1']) {
    assert.equal(
      evaluateDevAuthBypass({
        isDev: true,
        isProd: false,
        mode: 'development',
        bypassFlag: 'true',
        hostname: host,
      }),
      true,
      `Bypass should activate in local dev on ${host}`,
    );
  }
  console.log('  ✓ PASS: Bypass activates in local development on loopback hostnames');

  assert.equal(
    evaluateDevAuthBypass({
      isDev: false,
      isProd: true,
      mode: 'production',
      bypassFlag: 'true',
      hostname: '127.0.0.1',
    }),
    false,
  );
  assert.equal(
    evaluateDevAuthBypass({
      isDev: true,
      isProd: true,
      mode: 'development',
      bypassFlag: 'true',
      hostname: '127.0.0.1',
    }),
    false,
  );
  assert.equal(
    evaluateDevAuthBypass({
      isDev: true,
      isProd: false,
      mode: 'production',
      bypassFlag: 'true',
      hostname: '127.0.0.1',
    }),
    false,
  );
  console.log('  ✓ PASS: Bypass cannot activate in production builds or non-development modes');

  for (const vercelEnv of ['production', 'preview', 'staging']) {
    assert.equal(
      evaluateDevAuthBypass({
        isDev: true,
        isProd: false,
        mode: 'development',
        bypassFlag: 'true',
        vercelEnv,
        hostname: 'localhost',
      }),
      false,
      `Bypass must be blocked when VITE_VERCEL_ENV=${vercelEnv}`,
    );
  }
  console.log('  ✓ PASS: Bypass cannot activate on Vercel production or preview environments');

  for (const host of ['qms-office-portal.vercel.app', 'qms.ibcc.edu.pk', '192.168.1.25', '0.0.0.0']) {
    assert.equal(
      evaluateDevAuthBypass({
        isDev: true,
        isProd: false,
        mode: 'development',
        bypassFlag: 'true',
        hostname: host,
      }),
      false,
      `Bypass must be blocked on non-loopback host ${host}`,
    );
  }
  console.log('  ✓ PASS: Bypass cannot activate on non-local hostnames');

  // ---------------------------------------------------------------------------
  // Suite 3: resolveAuthGate & Synthetic Dev Bypass Session Behavior
  // ---------------------------------------------------------------------------
  const gateBypassOn = await resolveAuthGate(null, { devBypassEnabled: true });
  assert.equal(gateBypassOn.status, 'ready');
  if (gateBypassOn.status === 'ready') {
    assert.equal(isDevBypassSession(gateBypassOn.session), true);
    assert.equal(gateBypassOn.session.user.id, DEV_BYPASS_USER_ID);
    assert.equal(gateBypassOn.session.access_token, '');
    assert.equal(gateBypassOn.session.refresh_token, '');
  }
  assert.deepEqual(DEV_BYPASS_PORTAL_ACCESS.globalRoles, ['super_admin']);
  console.log('  ✓ PASS: resolveAuthGate opens ready session directly when dev bypass is active');

  const gateDismissed = await resolveAuthGate(null, {
    devBypassEnabled: true,
    allowDevBypass: false,
  });
  assert.equal(gateDismissed.status, 'signed-out');
  console.log('  ✓ PASS: Sign-out dismissal cleanly restores normal signed-out login screen');

  const synthetic = createDevBypassSession();
  const rejectedSynthetic = await resolveAuthGate(synthetic, { devBypassEnabled: false });
  assert.equal(rejectedSynthetic.status, 'signed-out');
  console.log('  ✓ PASS: Synthetic dev bypass session is rejected whenever bypass is disabled');

  // ---------------------------------------------------------------------------
  // Suite 4: Secret Hygiene & Production Bundle Elimination Check
  // ---------------------------------------------------------------------------
  const srcFiles = collectFiles(join(process.cwd(), 'src'), /\.(ts|tsx)$/);
  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8');
    assert.equal(
      /SUPABASE_SERVICE_ROLE_KEY|VITE_.*SERVICE_ROLE|sb_secret_/i.test(text),
      false,
      `Forbidden service-role reference detected in ${file}`,
    );
  }

  const envExample = readFileSync(join(process.cwd(), '.env.example'), 'utf8');
  assert.equal(
    /^\s*VITE_DEV_AUTH_BYPASS\s*=\s*true\b/im.test(envExample),
    false,
    '.env.example must not enable VITE_DEV_AUTH_BYPASS=true by default',
  );
  console.log('  ✓ PASS: Zero service-role key exposure and safe .env.example defaults');

  const distAssetsDir = join(process.cwd(), 'dist', 'assets');
  if (existsSync(distAssetsDir)) {
    const jsBundles = collectFiles(distAssetsDir, /\.js$/);
    for (const bundle of jsBundles) {
      const code = readFileSync(bundle, 'utf8');
      assert.equal(
        code.includes('00000000-0000-0000-0000-00000000de01') ||
          code.includes('local_dev_bypass') ||
          code.includes('dev-bypass@localhost'),
        false,
        `Dev auth bypass payload leaked into production bundle ${bundle}`,
      );
    }
    console.log(`  ✓ PASS: Verified dev auth bypass code is dead-code-eliminated from production bundle (${jsBundles.length} JS asset(s))`);
  }

  console.log('\nALL FRONTEND PASSWORD-ONLY AUTH GATE & SAFETY TESTS PASSED! ✓\n');
}

await main();
