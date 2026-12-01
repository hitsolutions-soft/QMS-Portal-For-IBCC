import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  Activity, AlertCircle, ArrowUpRight,
  Fingerprint, KeyRound, LockKeyhole, RefreshCw, Shield, ShieldCheck, Eye, EyeOff, Copy, Check,
} from 'lucide-react';
import type { Session } from '@supabase/supabase-js';
import { loadPortalAccess, loadRecentAuditLogs, loadPortalUsers } from './lib/data';
import { resolveAuthGate, verifyTotp, type AuthGateResult } from './lib/auth';
import { isSupabaseConfigured, supabase } from './lib/supabase';
import type { AuditLog, Branch, PageId, PortalAccess, PortalRole, PortalUser } from './lib/types';
import { roleLabels } from './lib/permissions';

// Components & Modals
import { Sidebar } from './components/layout/Sidebar';
import { Topbar } from './components/layout/Topbar';
import { BranchModal } from './components/modals/BranchModal';
import { InviteUserModal } from './components/modals/InviteUserModal';
import { UserDetailModal } from './components/modals/UserDetailModal';
import { AuditDetailModal } from './components/modals/AuditDetailModal';

// Five Primary Pages (per architecture directive)
import { ExecutiveDashboard } from './pages/ExecutiveDashboard';
import { BranchManagement } from './pages/BranchManagement';
import { UserManagement } from './pages/UserManagement';
import { AuditLogs } from './pages/AuditLogs';
import { SystemSettings } from './pages/SystemSettings';
import { PublicQueueTrack } from './pages/PublicQueueTrack';

function checkIsPublicTrack(): boolean {
  if (typeof window === 'undefined') return false;
  const hash = window.location.hash || '';
  const path = window.location.pathname || '';
  const search = window.location.search || '';
  if (hash.startsWith('#/track') || hash.startsWith('#track')) return true;
  if (path.startsWith('/track') || path.endsWith('/track') || path === '/track') return true;
  const params = new URLSearchParams(search);
  if (params.has('token') || params.has('t')) return true;
  const hashParams = new URLSearchParams(hash.includes('?') ? hash.split('?')[1] : '');
  if (hashParams.has('token') || hashParams.has('t')) return true;
  return false;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.';
}

export default function App() {
  const [isPublicTrack, setIsPublicTrack] = useState(checkIsPublicTrack);
  const [session, setSession] = useState<Session | null>(null);
  const [gate, setGate] = useState<AuthGateResult | null>(null);
  const [checking, setChecking] = useState(true);
  const [authError, setAuthError] = useState('');

  useEffect(() => {
    function handleLocation() {
      setIsPublicTrack(checkIsPublicTrack());
    }
    window.addEventListener('hashchange', handleLocation);
    window.addEventListener('popstate', handleLocation);
    return () => {
      window.removeEventListener('hashchange', handleLocation);
      window.removeEventListener('popstate', handleLocation);
    };
  }, []);

  useEffect(() => {
    if (!supabase) {
      setChecking(false);
      setGate({ status: 'error', message: 'Supabase configuration is missing.' });
      return;
    }

    let active = true;
    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
    });

    void supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) setAuthError(error.message);
      setSession(data.session);
      setChecking(false);
    });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    let active = true;
    if (!session) {
      setGate({ status: 'signed-out' });
      setChecking(false);
      return;
    }
    setChecking(true);
    void resolveAuthGate(session).then((result) => {
      if (!active) return;
      setGate(result);
      setChecking(false);
    });
    return () => { active = false; };
  }, [session]);

  async function signOut() {
    if (!supabase) return;
    await supabase.auth.signOut();
    setSession(null);
    setGate({ status: 'signed-out' });
  }

  if (isPublicTrack) {
    return <PublicQueueTrack />;
  }

  if (!isSupabaseConfigured) return <ConfigurationScreen />;
  if (checking || !gate) return <LoadingScreen />;
  if (gate.status === 'signed-out') {
    return <LoginScreen error={authError} onClearError={() => setAuthError('')} />;
  }
  if (gate.status === 'error') {
    return <BlockingScreen title="Authentication could not be verified" detail={gate.message} onSignOut={signOut} />;
  }
  if (gate.status === 'mfa-enrollment-required') {
    return <MfaEnrollmentScreen onVerified={() => session && setSession({ ...session })} onSignOut={signOut} />;
  }
  if (gate.status === 'mfa-challenge') {
    return <MfaChallengeScreen factorId={gate.factorId} onVerified={() => session && setSession({ ...session })} onSignOut={signOut} />;
  }
  if (gate.status === 'ready') {
    return <PortalScreen session={gate.session} onSignOut={signOut} />;
  }
  return <LoadingScreen />;
}

function ConfigurationScreen() {
  return (
    <div className="config-screen">
      <div className="config-card">
        <div className="brand-mark"><ShieldCheck size={26} /></div>
        <p className="eyebrow">QMS / HEAD OFFICE</p>
        <h1>Portal configuration required</h1>
        <p className="muted">The portal has no Supabase project configured. Add the project URL and publishable key to your local environment before signing in.</p>
        <div className="code-panel">
          <div>VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co</div>
          <div>VITE_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY</div>
        </div>
        <p className="security-note"><LockKeyhole size={15} /> Never add a service-role or secret key to a VITE_ variable.</p>
      </div>
    </div>
  );
}

function LoadingScreen() {
  return <div className="center-screen"><div className="loading-orbit"><Shield size={22} /></div><p>Verifying secure session…</p></div>;
}

function BlockingScreen({ title, detail, onSignOut }: { title: string; detail: string; onSignOut: () => void }) {
  return (
    <div className="center-screen">
      <div className="blocking-card">
        <div className="warning-icon"><AlertCircle size={24} /></div>
        <h2>{title}</h2><p>{detail}</p>
        <button className="button button-primary" onClick={onSignOut}>Return to sign in</button>
      </div>
    </div>
  );
}

function LoginScreen({ error, onClearError }: { error: string; onClearError: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    onClearError();
    setLocalError('');
    if (!supabase) return;
    setBusy(true);
    const { error: loginError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (loginError) setLocalError('Sign-in failed. Check your credentials or contact the QMS administrator.');
    setBusy(false);
  }

  return (
    <div className="login-layout">
      <section className="login-story">
        <div className="brand-lockup"><div className="brand-mark"><ShieldCheck size={25} /></div><span>HITZ <b>QMS</b></span></div>
        <div className="story-content">
          <p className="eyebrow">CENTRAL OPERATIONS &amp; GOVERNANCE</p>
          <h1>One command view.<br /><span>Every branch.</span></h1>
          <p className="story-copy">A secure central workspace for monitoring queue operations, branch performance and accountability across all regional offices.</p>
          <div className="story-assurances">
            <div><ShieldCheck size={18} /><span>PostgreSQL Row-Level Security Enforced</span></div>
            <div><Fingerprint size={18} /><span>Multi-Factor Authentication (AAL2 TOTP)</span></div>
            <div><Activity size={18} /><span>Tamper-Proof Immutable Audit Logging</span></div>
          </div>
        </div>
        <div className="story-footer">PRIVATE MANAGEMENT SYSTEM <span>•</span> AUTHORIZED USERS ONLY</div>
      </section>
      <section className="login-panel">
        <div className="login-panel-top"><span>HEAD OFFICE PORTAL</span><span className="secure-label"><LockKeyhole size={13} /> SECURE ACCESS</span></div>
        <form className="login-form" onSubmit={submit}>
          <div className="form-icon"><KeyRound size={22} /></div>
          <p className="eyebrow">WELCOME BACK</p>
          <h2>Sign in to continue</h2>
          <p className="muted">Use your invitation-provisioned account credentials to access the portal.</p>
          <label htmlFor="email">Work Email</label>
          <input
            id="email"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="name@organization.gov.pk"
            required
            maxLength={254}
          />
          <label htmlFor="password">Password</label>
          <div style={{ position: 'relative' }}>
            <input
              id="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="Enter your password"
              required
              maxLength={128}
              style={{ paddingRight: '42px' }}
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              style={{
                position: 'absolute',
                right: '12px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: '#64748b',
                display: 'grid',
                placeItems: 'center',
                padding: '4px',
              }}
              title={showPassword ? 'Hide password' : 'Show password'}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
            >
              {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          {(localError || error) && <div className="inline-error"><AlertCircle size={16} /><span>{localError || error}</span></div>}
          <button className="button button-primary login-submit" disabled={busy} type="submit">{busy ? <><RefreshCw className="spin" size={16} /> Verifying…</> : <>Sign in securely <ArrowUpRight size={17} /></>}</button>
          <div className="login-footnote">
            <ShieldCheck size={16} />{' '}
            {import.meta.env.DEV
              ? 'Development mode: email/password sign-in active (TOTP MFA bypassed).'
              : 'MFA verification is required after password authentication.'}
          </div>
        </form>
        <div className="login-panel-bottom"><span>Access is monitored and recorded.</span><span>QMS HO · v0.1.0-complete</span></div>
      </section>
    </div>
  );
}

function MfaChallengeScreen({ factorId, onVerified, onSignOut }: { factorId: string; onVerified: () => void; onSignOut: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(''); setBusy(true);
    try {
      await verifyTotp(factorId, code);
      onVerified();
    } catch {
      setError('The verification code was not accepted. Check the authenticator app and try again.');
    } finally { setBusy(false); }
  }

  return (
    <MfaShell title="Verify your identity" description="Enter the current six-digit code from your registered authenticator app.">
      <form onSubmit={submit} className="mfa-form">
        <label htmlFor="totp-code">Authenticator code</label>
        <input id="totp-code" className="otp-input" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,8}" value={code} onChange={(event) => setCode(event.target.value.replace(/[^0-9 ]/g, '').slice(0, 8))} placeholder="000 000" required />
        {error && <div className="inline-error"><AlertCircle size={15} />{error}</div>}
        <button className="button button-primary" disabled={busy || code.replace(/\s/g, '').length < 6}>{busy ? 'Verifying…' : 'Verify and continue'}</button>
      </form>
      <button className="text-button" onClick={onSignOut}>Sign out</button>
    </MfaShell>
  );
}

function MfaEnrollmentScreen({ onVerified, onSignOut }: { onVerified: () => void; onSignOut: () => void }) {
  const [factorId, setFactorId] = useState('');
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  async function beginEnrollment() {
    if (!supabase) return;
    setBusy(true); setError('');
    try {
      const { data: existingFactors, error: listError } = await supabase.auth.mfa.listFactors();
      if (listError) throw listError;
      const staleUnverified = (existingFactors?.all ?? []).filter(
        (f) => f.factor_type === 'totp' && f.status === 'unverified'
      );
      for (const stale of staleUnverified) {
        const { error: unenrollError } = await supabase.auth.mfa.unenroll({ factorId: stale.id });
        if (unenrollError) throw unenrollError;
      }
      const { data, error: enrollError } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'QMS Head Office Authenticator' });
      if (enrollError) throw enrollError;
      setFactorId(data.id);
      setSecret(data.totp.secret);
    } catch (enrollError) { setError(getErrorMessage(enrollError)); }
    finally { setBusy(false); }
  }

  async function copySecret() {
    if (!secret) return;
    await navigator.clipboard.writeText(secret);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function confirmEnrollment(event: FormEvent) {
    event.preventDefault();
    if (!factorId || !supabase) return;
    setBusy(true); setError('');
    try {
      await verifyTotp(factorId, code);
      onVerified();
    } catch {
      setError('Verification failed. Confirm the secret is entered correctly in your authenticator app.');
    } finally { setBusy(false); }
  }

  return (
    <MfaShell title="Set up mandatory MFA" description="Before entering the portal, register an authenticator app. This account is not allowed to access QMS data without MFA.">
      {!factorId ? (
        <button className="button button-primary" onClick={beginEnrollment} disabled={busy}>{busy ? 'Preparing setup…' : 'Set up authenticator'}</button>
      ) : (
        <form className="mfa-form" onSubmit={confirmEnrollment}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '16px' }}>
            <label style={{ margin: 0 }}>Manual setup key</label>
            <button
              type="button"
              onClick={copySecret}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                fontSize: '11px',
                color: copied ? '#059669' : '#0284c7',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? 'Copied' : 'Copy Key'}
            </button>
          </div>
          <div className="secret-box">{secret}</div>
          <p className="tiny-note" style={{ marginTop: '6px' }}>Add this key to Google Authenticator, Microsoft Authenticator, or 1Password. Keep it private.</p>
          <label htmlFor="enroll-code" style={{ marginTop: '16px' }}>Enter the six-digit code</label>
          <input id="enroll-code" className="otp-input" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="000000" required />
          <button className="button button-primary" disabled={busy || code.length !== 6}>{busy ? 'Activating MFA…' : 'Activate MFA and continue'}</button>
        </form>
      )}
      {error && <div className="inline-error"><AlertCircle size={15} />{error}</div>}
      <button className="text-button" onClick={onSignOut}>Sign out</button>
    </MfaShell>
  );
}

function MfaShell({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <div className="center-screen"><div className="mfa-card"><div className="brand-mark"><Fingerprint size={25} /></div><p className="eyebrow">MULTI-FACTOR AUTHENTICATION</p><h2>{title}</h2><p className="muted">{description}</p>{children}<div className="mfa-security"><LockKeyhole size={14} /> Protected by database-level MFA enforcement</div></div></div>;
}

/* ==========================================================================
   PORTAL SCREEN — ENTERPRISE HEAD OFFICE DASHBOARD
   ========================================================================== */

function PortalScreen({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const [access, setAccess] = useState<PortalAccess | null>(null);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [users, setUsers] = useState<PortalUser[]>([]);
  const [dataError, setDataError] = useState('');
  const [loadingData, setLoadingData] = useState(true);
  const [activePage, setActivePage] = useState<PageId>('dashboard');
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Modal Dialog States
  const [branchModalOpen, setBranchModalOpen] = useState(false);
  const [branchToEdit, setBranchToEdit] = useState<Branch | null>(null);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [selectedUser, setSelectedUser] = useState<PortalUser | null>(null);
  const [selectedLog, setSelectedLog] = useState<AuditLog | null>(null);

  async function refresh() {
    if (!supabase) return;
    setRefreshing(true);
    setDataError('');
    try {
      const [nextAccess, nextLogs] = await Promise.all([
        loadPortalAccess(session.user.id),
        loadRecentAuditLogs({ limit: 100 }),
      ]);
      setAccess(nextAccess);
      setLogs(nextLogs);

      // Load portal users for HO roles
      const isHO = (nextAccess.globalRoles ?? []).length > 0;
      if (isHO) {
        try {
          const nextUsers = await loadPortalUsers();
          setUsers(nextUsers);
        } catch {
          // Non-blocking if table permissions restrict
        }
      }
    } catch (error) {
      setDataError(getErrorMessage(error));
    } finally {
      setLoadingData(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [session.user.id]);

  const roles = useMemo<PortalRole[]>(() => [
    ...(access?.globalRoles ?? []),
    ...(access?.memberships.map((membership) => membership.role) ?? []),
  ], [access]);

  const hasGlobalAccess = (access?.globalRoles.length ?? 0) > 0;
  const displayName = session.user.user_metadata?.display_name || session.user.email?.split('@')[0] || 'Portal User';
  const primaryRole = roles[0] ? roleLabels[roles[0]] : 'No role assigned';

  if (!loadingData && access && roles.length === 0) {
    return (
      <BlockingScreen
        title="No portal access assigned"
        detail="Your account is authenticated, but no QMS role is assigned. Contact a Super Admin to request access."
        onSignOut={onSignOut}
      />
    );
  }

  return (
    <div className="app-shell">
      {/* Sidebar Navigation */}
      <Sidebar
        activePage={activePage}
        onNavigate={setActivePage}
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        roles={roles}
        displayName={displayName}
        onSignOut={onSignOut}
      />

      <main className="main-area">
        {/* Top Header Bar */}
        <Topbar
          activePage={activePage}
          onOpenSidebar={() => setSidebarOpen(true)}
          onRefresh={() => void refresh()}
          refreshing={refreshing}
          displayName={displayName}
          primaryRole={primaryRole}
        />

        <div className="page-content">
          {dataError && (
            <div className="data-error">
              <AlertCircle size={17} />
              <div>
                <strong>Could not load portal data</strong>
                <span>{dataError}</span>
              </div>
              <button onClick={() => void refresh()}>Retry</button>
            </div>
          )}

          {loadingData ? (
            <div className="loading-panel">
              <div className="loading-orbit small">
                <Shield size={17} />
              </div>
              Loading authorized portal scope and security configurations…
            </div>
          ) : access && (
            <>
              {activePage === 'dashboard' && (
                <ExecutiveDashboard
                  access={access}
                  logs={logs}
                  roles={roles}
                  hasGlobalAccess={hasGlobalAccess}
                  onNavigate={setActivePage}
                  onSelectBranch={(branchId) => {
                    setSelectedBranchId(branchId);
                    setActivePage('branches');
                  }}
                  onOpenAddBranch={() => {
                    setBranchToEdit(null);
                    setBranchModalOpen(true);
                  }}
                  onOpenInviteUser={() => setInviteModalOpen(true)}
                />
              )}

              {activePage === 'branches' && (
                <BranchManagement
                  access={access}
                  roles={roles}
                  hasGlobalAccess={hasGlobalAccess}
                  initialSelectedBranchId={selectedBranchId}
                  onOpenAddBranch={() => {
                    setBranchToEdit(null);
                    setBranchModalOpen(true);
                  }}
                  onEditBranch={(branch) => {
                    setBranchToEdit(branch);
                    setBranchModalOpen(true);
                  }}
                />
              )}

              {activePage === 'users' && (
                <UserManagement
                  users={users}
                  roles={roles}
                  currentUserId={session.user.id}
                  onOpenInviteUser={() => setInviteModalOpen(true)}
                  onSelectUser={setSelectedUser}
                />
              )}

              {activePage === 'audit' && (
                <AuditLogs
                  logs={logs}
                  branches={access.branches}
                  hasGlobalAccess={hasGlobalAccess}
                  onSelectLog={setSelectedLog}
                />
              )}

              {activePage === 'settings' && (
                <SystemSettings
                  access={access}
                  roles={roles}
                  sessionEmail={session.user.email || 'internal'}
                />
              )}
            </>
          )}

          <footer className="page-footer">
            <span>HITZ QMS · CENTRAL HEAD OFFICE</span>
            <span>
              <LockKeyhole size={12} /> Authenticated session: {session.user.email}
            </span>
            <span>HEAD OFFICE PORTAL v0.1.0-complete</span>
          </footer>
        </div>
      </main>

      {/* Modal Dialogs */}
      <BranchModal
        isOpen={branchModalOpen}
        onClose={() => setBranchModalOpen(false)}
        branch={branchToEdit}
        onSuccess={() => void refresh()}
      />

      {access && (
        <InviteUserModal
          isOpen={inviteModalOpen}
          onClose={() => setInviteModalOpen(false)}
          branches={access.branches}
          onSuccess={() => void refresh()}
        />
      )}

      {access && (
        <UserDetailModal
          isOpen={Boolean(selectedUser)}
          onClose={() => setSelectedUser(null)}
          user={selectedUser}
          currentUserId={session.user.id}
          isSuperAdmin={roles.includes('super_admin')}
          branches={access.branches}
          onSuccess={() => {
            void refresh();
            setSelectedUser(null);
          }}
        />
      )}

      {access && (
        <AuditDetailModal
          isOpen={Boolean(selectedLog)}
          onClose={() => setSelectedLog(null)}
          log={selectedLog}
          branches={access.branches}
        />
      )}
    </div>
  );
}
