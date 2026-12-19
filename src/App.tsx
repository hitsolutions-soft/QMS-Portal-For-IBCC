import ibccLogo from './assets/ibcc-logo.png';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle, ArrowUpRight,
  LockKeyhole, RefreshCw, Shield, ShieldCheck, Eye, EyeOff,
} from 'lucide-react';
import type { Session } from '@supabase/supabase-js';
import { loadMyDisplayName, loadPortalAccess, loadRecentAuditLogs, loadPortalUsers } from './lib/data';
import {
  DEV_BYPASS_PORTAL_ACCESS,
  isDevAuthBypassEnabled,
  isDevBypassSession,
  resolveAuthGate,
  type AuthGateResult,
} from './lib/auth';
import { isSupabaseConfigured, supabase } from './lib/supabase';
import type { AuditLog, Branch, PageId, PortalAccess, PortalRole, PortalUser } from './lib/types';
import { roleLabels } from './lib/permissions';
import { applyTheme, useTheme } from './lib/theme';
import { useFullscreen } from './lib/fullscreen';
import { getPreferences, usePreferences } from './lib/preferences';

// Components & Modals
import { Sidebar } from './components/layout/Sidebar';
import { PAGE_TITLES, Topbar } from './components/layout/Topbar';
import { BranchModal } from './components/modals/BranchModal';
import { AddUserModal } from './components/modals/AddUserModal';
import { ChangePasswordModal } from './components/modals/ChangePasswordModal';
import { UserDetailModal } from './components/modals/UserDetailModal';
import { AuditDetailModal } from './components/modals/AuditDetailModal';
import { PrintHeader } from './components/common/PrintHeader';

// Primary Pages
import { ExecutiveDashboard } from './pages/ExecutiveDashboard';
import { BranchManagement } from './pages/BranchManagement';
import { ReportsPage } from './pages/ReportsPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { FeedbackManagement } from './pages/FeedbackManagement';
import { UserManagement } from './pages/UserManagement';
import { AuditLogs } from './pages/AuditLogs';
import { SystemSettings } from './pages/SystemSettings';
import { PublicApp } from './public/PublicApp';
import { PUBLIC_SERVICES_URL } from './lib/publicServicesUrl';
import { detectLegacyPublicRouteOnAdminHost } from './public/router';

const TAB_BRANCH_STORAGE_KEY = 'qms_tab_selected_branch_id';
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'qms_sidebar_collapsed';
const SIDEBAR_ID = 'portal-sidebar';

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}
const VALID_PAGES: ReadonlySet<PageId> = new Set([
  'dashboard',
  'branches',
  'reports',
  'analytics',
  'feedback',
  'users',
  'settings',
  'audit',
]);

function readInitialPageFromUrl(): PageId {
  if (typeof window === 'undefined') return 'dashboard';
  const raw = new URLSearchParams(window.location.search).get('page')?.trim().toLowerCase();
  if (raw === 'logs' || raw === 'system-logs') return 'audit';
  if (raw && VALID_PAGES.has(raw as PageId)) return raw as PageId;
  return getPreferences().landingPage;
}

function readInitialBranchFromTab(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('branch')?.trim();
  if (fromUrl) {
    if (fromUrl === 'all') {
      try {
        window.sessionStorage.removeItem(TAB_BRANCH_STORAGE_KEY);
      } catch {
        // Ignore storage access restrictions
      }
      return null;
    }
    try {
      window.sessionStorage.setItem(TAB_BRANCH_STORAGE_KEY, fromUrl);
    } catch {
      // Ignore storage access restrictions
    }
    return fromUrl;
  }
  if (params.has('page')) {
    try {
      window.sessionStorage.removeItem(TAB_BRANCH_STORAGE_KEY);
    } catch {
      // Ignore storage access restrictions
    }
    return null;
  }
  try {
    const stored = window.sessionStorage.getItem(TAB_BRANCH_STORAGE_KEY)?.trim();
    return stored && stored !== 'all' ? stored : null;
  } catch {
    return null;
  }
}


function getLegacyPublicRoute() {
  if (typeof window === 'undefined') return { isPublic: false, targetPath: '/' };
  return detectLegacyPublicRouteOnAdminHost(
    window.location.pathname,
    window.location.search,
    window.location.hash,
  );
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected error occurred.';
}

export default function App() {
  const [legacyPublicRoute, setLegacyPublicRoute] = useState(getLegacyPublicRoute);
  const [session, setSession] = useState<Session | null>(null);
  const [sessionLoaded, setSessionLoaded] = useState(!supabase);
  const [bypassDismissed, setBypassDismissed] = useState(false);
  const [gate, setGate] = useState<AuthGateResult | null>(null);
  const [checking, setChecking] = useState(true);
  const [authError, setAuthError] = useState('');
  const devBypassActive = isDevAuthBypassEnabled() && !bypassDismissed;

  useEffect(() => {
    function handleLocation() {
      setLegacyPublicRoute(getLegacyPublicRoute());
    }
    window.addEventListener('hashchange', handleLocation);
    window.addEventListener('popstate', handleLocation);
    return () => {
      window.removeEventListener('hashchange', handleLocation);
      window.removeEventListener('popstate', handleLocation);
    };
  }, []);

  useEffect(() => {
    if (legacyPublicRoute.isPublic && PUBLIC_SERVICES_URL && typeof window !== 'undefined') {
      const destination = `${PUBLIC_SERVICES_URL}${legacyPublicRoute.targetPath}`;
      if (window.location.href !== destination) {
        window.location.replace(destination);
      }
    }
  }, [legacyPublicRoute]);

  useEffect(() => {
    if (legacyPublicRoute.isPublic) {
      return;
    }
    if (!supabase) {
      setSessionLoaded(true);
      if (!isDevAuthBypassEnabled()) {
        setChecking(false);
        setGate({ status: 'error', message: 'Supabase configuration is missing.' });
      }
      return;
    }

    let active = true;
    const client = supabase;
    const { data: listener } = client.auth.onAuthStateChange(() => {
      // Sessions are tab-scoped (sessionStorage), but supabase-js also relays other tabs' sign-ins.
      // Read this tab's own store so another account signed in elsewhere never leaks in.
      // Deferred: awaiting auth calls inside this callback can deadlock supabase-js.
      setTimeout(() => {
        void client.auth.getSession().then(({ data }) => {
          if (!active) return;
          if (data.session) setBypassDismissed(false);
          setSession(data.session);
        });
      }, 0);
    });

    void supabase.auth
      .getSession()
      .then(({ data, error }) => {
        if (!active) return;
        if (error) setAuthError(error.message);
        setSession(data.session);
      })
      .finally(() => {
        if (active) setSessionLoaded(true);
      });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, [legacyPublicRoute.isPublic]);

  useEffect(() => {
    if (legacyPublicRoute.isPublic || !sessionLoaded) {
      return;
    }
    if (!supabase && !devBypassActive) {
      return;
    }
    let active = true;
    // A refreshed or updated session for the same user re-validates without unmounting the portal.
    const sameUserRefresh = gate?.status === 'ready' && session?.user.id === gate.session.user.id;
    if (!sameUserRefresh) setChecking(true);
    void resolveAuthGate(session, { allowDevBypass: !bypassDismissed }).then((result) => {
      if (!active) return;
      setGate(result);
      setChecking(false);
    });
    return () => { active = false; };
  }, [session, sessionLoaded, bypassDismissed, devBypassActive, legacyPublicRoute.isPublic]);

  async function signOut() {
    setBypassDismissed(true);
    if (supabase) {
      await supabase.auth.signOut();
    }
    setSession(null);
    setGate({ status: 'signed-out' });
  }

  if (legacyPublicRoute.isPublic) {
    // Public citizen pages have their own light styling; never show them with portal dark tokens.
    applyTheme('light');
    if (PUBLIC_SERVICES_URL) {
      return <LoadingScreen />;
    }
    return <PublicApp standaloneMode={false} />;
  }

  if (!isSupabaseConfigured && !devBypassActive) return <ConfigurationScreen />;
  if (checking || !gate) return <LoadingScreen />;
  if (gate.status === 'signed-out') {
    return <LoginScreen error={authError} onClearError={() => setAuthError('')} />;
  }
  if (gate.status === 'error') {
    return <BlockingScreen title="Authentication could not be verified" detail={gate.message} onSignOut={signOut} />;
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
        <div className="story-content">
          <img className="login-logo" src={ibccLogo} alt="Inter Boards Coordination Commission logo" width={112} height={112} />
          <p className="login-org">IBCC</p>
          <p className="eyebrow">CENTRAL OPERATIONS &amp; GOVERNANCE</p>
          <h1>One command view.<br /><span>Every branch.</span></h1>
        </div>
      </section>
      <section className="login-panel">
        <form className="login-form" onSubmit={submit}>
          <img className="login-logo-compact" src={ibccLogo} alt="" width={64} height={64} />
          <h2>Sign in</h2>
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
          <button className="button button-primary login-submit" disabled={busy} type="submit">{busy ? <><RefreshCw className="spin" size={16} /> Verifying…</> : <>Sign in <ArrowUpRight size={17} /></>}</button>
        </form>
      </section>
    </div>
  );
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
  const [activePage, setActivePage] = useState<PageId>(readInitialPageFromUrl);
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(readInitialBranchFromTab);
  const [branchDetailTargetId, setBranchDetailTargetId] = useState<string | null>(() =>
    readInitialPageFromUrl() === 'branches' ? readInitialBranchFromTab() : null
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const { theme, setTheme, toggleTheme } = useTheme();
  const preferences = usePreferences();
  const { supported: fullscreenSupported, isFullscreen, toggleFullscreen } = useFullscreen();
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, sidebarCollapsed ? '1' : '0');
    } catch {
      // Ignore storage access restrictions
    }
  }, [sidebarCollapsed]);
  const [refreshing, setRefreshing] = useState(false);
  const hasInitializedUrlRef = useRef(false);

  // Modal Dialog States
  const [branchModalOpen, setBranchModalOpen] = useState(false);
  const [branchToEdit, setBranchToEdit] = useState<Branch | null>(null);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [profileName, setProfileName] = useState<string | null>(null);

  // The profile holds the user's chosen name; the session copy can be missing or out of date.
  useEffect(() => {
    let active = true;
    void loadMyDisplayName(session.user.id).then((name) => {
      if (active) setProfileName(name);
    });
    return () => {
      active = false;
    };
  }, [session.user.id]);
  const [selectedUser, setSelectedUser] = useState<PortalUser | null>(null);
  const [selectedLog, setSelectedLog] = useState<AuditLog | null>(null);

  const devBypassSession = isDevBypassSession(session);

  function updateTabBranch(nextBranchId: string | null) {
    setSelectedBranchId(nextBranchId);
    if (typeof window !== 'undefined') {
      try {
        if (nextBranchId) {
          window.sessionStorage.setItem(TAB_BRANCH_STORAGE_KEY, nextBranchId);
        } else {
          window.sessionStorage.removeItem(TAB_BRANCH_STORAGE_KEY);
        }
      } catch {
        // Ignore storage errors
      }
    }
  }

  function openBranchInNewTab(branchId: string, targetPage: PageId = 'dashboard') {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.set('page', targetPage);
    url.searchParams.set('branch', branchId);
    url.hash = '';
    window.open(url.toString(), '_blank');
  }

  // Keep current tab URL synchronized with active page & tab-scoped branch selection
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.set('page', activePage);
    if (selectedBranchId) {
      url.searchParams.set('branch', selectedBranchId);
    } else {
      url.searchParams.delete('branch');
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl) {
      if (hasInitializedUrlRef.current) {
        window.history.pushState(null, '', nextUrl);
      } else {
        window.history.replaceState(null, '', nextUrl);
      }
    }
    hasInitializedUrlRef.current = true;
  }, [activePage, selectedBranchId]);

  // Synchronize per-tab state when user uses browser Back / Forward navigation
  useEffect(() => {
    if (typeof window === 'undefined') return;
    function handlePopState() {
      const nextPage = readInitialPageFromUrl();
      const nextBranch = readInitialBranchFromTab();
      setActivePage(nextPage);
      setSelectedBranchId(nextBranch);
      setBranchDetailTargetId(nextPage === 'branches' ? nextBranch : null);
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  async function refresh() {
    if (devBypassSession) {
      setAccess(DEV_BYPASS_PORTAL_ACCESS);
      setLogs([]);
      setUsers([]);
      setDataError('');
      setLoadingData(false);
      setRefreshing(false);
      return;
    }
    if (!supabase) return;
    setRefreshing(true);
    setDataError('');
    try {
      const [nextAccess, nextLogs] = await Promise.all([
        loadPortalAccess(session.user.id),
        loadRecentAuditLogs({ limit: getPreferences().auditLogLimit }),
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
  }, [session.user.id, preferences.auditLogLimit]);

  // Automatic sign-out after the configured idle period (Settings → Session).
  const signOutRef = useRef(onSignOut);
  signOutRef.current = onSignOut;
  useEffect(() => {
    const minutes = preferences.idleSignOutMinutes;
    if (!minutes || typeof window === 'undefined') return;
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => signOutRef.current(), minutes * 60_000);
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => {
      clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, reset));
    };
  }, [preferences.idleSignOutMinutes]);

  // Clear invalid selected branch IDs if the branch is no longer in authorized registered branches
  useEffect(() => {
    if (!access || !selectedBranchId) return;
    const exists = access.branches.some((b) => b.id === selectedBranchId);
    if (!exists) {
      updateTabBranch(null);
      setBranchDetailTargetId(null);
    }
  }, [access, selectedBranchId]);

  const roles = useMemo<PortalRole[]>(() => [
    ...(access?.globalRoles ?? []),
    ...(access?.memberships.map((membership) => membership.role) ?? []),
  ], [access]);

  const hasGlobalAccess = (access?.globalRoles.length ?? 0) > 0;
  const canViewReports = hasGlobalAccess || roles.includes('branch_manager');
  const displayName =
    profileName || session.user.user_metadata?.display_name || session.user.email?.split('@')[0] || 'Portal User';
  const primaryRole = roles[0] ? roleLabels[roles[0]] : 'No role assigned';
  const mustChangePassword = session.user.user_metadata?.must_change_password === true;

  const selectedBranch = useMemo(
    () => (selectedBranchId && access ? access.branches.find((b) => b.id === selectedBranchId) ?? null : null),
    [access, selectedBranchId]
  );

  // Reflect per-tab branch selection in browser tab title
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title = selectedBranch
      ? `${selectedBranch.name} (${selectedBranch.code}) · IBCC Head Office`
      : 'IBCC — Head Office Portal';
  }, [selectedBranch]);

  // Guard role-restricted routes if accessed directly via query string
  const effectivePage: PageId = useMemo(() => {
    if ((activePage === 'users' || activePage === 'settings') && !hasGlobalAccess) {
      return 'dashboard';
    }
    if ((activePage === 'reports' || activePage === 'analytics' || activePage === 'feedback') && !canViewReports) {
      return 'dashboard';
    }
    return activePage;
  }, [activePage, hasGlobalAccess, canViewReports]);

  function handleNavigate(page: PageId) {
    if (page === 'dashboard') {
      updateTabBranch(null);
      setBranchDetailTargetId(null);
    } else if (page === 'branches') {
      setBranchDetailTargetId(null);
    }
    setActivePage(page);
  }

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
    <div className={`app-shell density-${preferences.tableDensity}`}>
      {/* Sidebar Navigation */}
      <Sidebar
        id={SIDEBAR_ID}
        activePage={effectivePage}
        onNavigate={handleNavigate}
        isOpen={sidebarOpen}
        isCollapsed={sidebarCollapsed}
        onClose={closeSidebar}
        roles={roles}
        displayName={displayName}
        sessionEmail={session.user.email}
        branchCount={access?.branches.length ?? 0}
        onSignOut={onSignOut}
      />

      <main className="main-area">
        {/* Top Header Bar */}
        <Topbar
          activePage={effectivePage}
          selectedBranch={selectedBranch}
          onOpenSidebar={() => setSidebarOpen(true)}
          onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
          sidebarOpen={sidebarOpen}
          sidebarCollapsed={sidebarCollapsed}
          sidebarId={SIDEBAR_ID}
          theme={theme}
          onToggleTheme={toggleTheme}
          fullscreenSupported={fullscreenSupported}
          isFullscreen={isFullscreen}
          onToggleFullscreen={() => void toggleFullscreen()}
          onRefresh={() => void refresh()}
          refreshing={refreshing}
          displayName={displayName}
          primaryRole={primaryRole}
          onOpenAccount={() => setPasswordModalOpen(true)}
        />

        <div className="page-content">
          <PrintHeader
            pageTitle={PAGE_TITLES[effectivePage]?.label ?? 'Portal'}
            printedBy={displayName}
            role={primaryRole}
          />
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
              {effectivePage === 'dashboard' && (
                <ExecutiveDashboard
                  access={access}
                  logs={logs}
                  roles={roles}
                  hasGlobalAccess={hasGlobalAccess}
                  isDevBypass={devBypassSession}
                  selectedBranchId={selectedBranchId}
                  onChangeSelectedBranch={updateTabBranch}
                  onOpenBranchInNewTab={openBranchInNewTab}
                  onNavigate={handleNavigate}
                  onOpenBranchDetail={(branchId) => {
                    updateTabBranch(branchId);
                    setBranchDetailTargetId(branchId);
                    setActivePage('branches');
                  }}
                  onOpenAddBranch={() => {
                    setBranchToEdit(null);
                    setBranchModalOpen(true);
                  }}
                  onOpenInviteUser={() => setInviteModalOpen(true)}
                />
              )}

              {effectivePage === 'branches' && (
                <BranchManagement
                  access={access}
                  roles={roles}
                  hasGlobalAccess={hasGlobalAccess}
                  initialSelectedBranchId={branchDetailTargetId}
                  onOpenBranchInNewTab={openBranchInNewTab}
                  onSelectBranchScope={updateTabBranch}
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

              {effectivePage === 'reports' && (
                <ReportsPage
                  access={access}
                  hasGlobalAccess={hasGlobalAccess}
                  isDevBypass={devBypassSession}
                  selectedBranchId={selectedBranchId}
                  onChangeSelectedBranch={updateTabBranch}
                  onOpenBranchInNewTab={openBranchInNewTab}
                />
              )}

              {effectivePage === 'analytics' && (
                <AnalyticsPage
                  access={access}
                  hasGlobalAccess={hasGlobalAccess}
                  isDevBypass={devBypassSession}
                  selectedBranchId={selectedBranchId}
                  onChangeSelectedBranch={updateTabBranch}
                  onOpenBranchInNewTab={openBranchInNewTab}
                />
              )}

              {effectivePage === 'feedback' && (
                <FeedbackManagement
                  access={access}
                  hasGlobalAccess={hasGlobalAccess}
                  selectedBranchId={selectedBranchId}
                  onChangeSelectedBranch={updateTabBranch}
                />
              )}

              {effectivePage === 'users' && (
                <UserManagement
                  users={users}
                  roles={roles}
                  currentUserId={session.user.id}
                  onOpenInviteUser={() => setInviteModalOpen(true)}
                  onSelectUser={setSelectedUser}
                />
              )}

              {effectivePage === 'settings' && (
                <SystemSettings
                  access={access}
                  roles={roles}
                  users={users}
                  sessionEmail={session.user.email || 'internal'}
                  theme={theme}
                  onChangeTheme={setTheme}
                />
              )}

              {effectivePage === 'audit' && (
                <AuditLogs
                  logs={logs}
                  users={users}
                  branches={access.branches}
                  hasGlobalAccess={hasGlobalAccess}
                  selectedBranchId={selectedBranchId}
                  onSelectLog={setSelectedLog}
                />
              )}
            </>
          )}

          <footer className="page-footer">
            <span>HITZ QMS · IBCC Head Office Portal</span>
            <span>{session.user.email || displayName}</span>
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
        <AddUserModal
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
          user={selectedUser ? users.find((u) => u.id === selectedUser.id) ?? selectedUser : null}
          currentUserId={session.user.id}
          isSuperAdmin={roles.includes('super_admin')}
          branches={access.branches}
          onChanged={() => void refresh()}
        />
      )}

      <ChangePasswordModal
        isOpen={passwordModalOpen || mustChangePassword}
        onClose={() => setPasswordModalOpen(false)}
        email={session.user.email ?? ''}
        required={mustChangePassword}
        onSignOut={onSignOut}
        displayName={displayName}
        onNameSaved={(name) => {
          setProfileName(name);
          void refresh();
        }}
      />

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
