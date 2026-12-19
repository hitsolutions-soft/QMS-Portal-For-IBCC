import { useMemo } from 'react';
import {
  Settings,
  FileText,
  UserCheck,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  SlidersHorizontal,
  ShieldCheck,
} from 'lucide-react';
import type { PageId, PortalAccess, PortalRole, PortalUser } from '../lib/types';
import { canConfigureSecurity, roleLabels } from '../lib/permissions';
import type { Theme } from '../lib/theme';
import {
  RECOMMENDED_PREFERENCES,
  updatePreferences,
  usePreferences,
  type PortalPreferences,
} from '../lib/preferences';
import { PageHeader } from '../components/common/PageHeader';

interface SystemSettingsProps {
  access: PortalAccess;
  roles: PortalRole[];
  users: PortalUser[];
  sessionEmail: string;
  theme: Theme;
  onChangeTheme: (theme: Theme) => void;
}

type Option<T> = { value: T; label: string };

const pageOptions: Option<PageId>[] = [
  { value: 'dashboard', label: 'Dashboard' },
  { value: 'branches', label: 'Branches' },
  { value: 'reports', label: 'Reports' },
  { value: 'analytics', label: 'Analytics' },
  { value: 'feedback', label: 'Feedback' },
  { value: 'audit', label: 'System Logs' },
];

const rangeOptions: Option<PortalPreferences['defaultDateRange']>[] = [
  { value: 'today', label: 'Today' },
  { value: 'last_7_days', label: 'Last 7 days' },
  { value: 'last_30_days', label: 'Last 30 days' },
  { value: 'this_month', label: 'This month' },
];

const refreshOptions: Option<PortalPreferences['dashboardRefreshSeconds']>[] = [
  { value: 0, label: 'Off (realtime updates only)' },
  { value: 30, label: 'Every 30 seconds' },
  { value: 60, label: 'Every minute' },
  { value: 120, label: 'Every 2 minutes' },
];

const idleOptions: Option<PortalPreferences['idleSignOutMinutes']>[] = [
  { value: 0, label: 'Never' },
  { value: 15, label: 'After 15 minutes' },
  { value: 30, label: 'After 30 minutes' },
  { value: 60, label: 'After 60 minutes' },
];

const densityOptions: Option<PortalPreferences['tableDensity']>[] = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
];

const logOptions: Option<PortalPreferences['auditLogLimit']>[] = [
  { value: 100, label: 'Latest 100 entries' },
  { value: 250, label: 'Latest 250 entries' },
  { value: 500, label: 'Latest 500 entries' },
];

function PreferenceRow<K extends keyof PortalPreferences>({
  name,
  title,
  description,
  options,
  value,
}: {
  name: K;
  title: string;
  description: string;
  options: Option<PortalPreferences[K]>[];
  value: PortalPreferences[K];
}) {
  const recommended = RECOMMENDED_PREFERENCES[name];
  const recommendedLabel = options.find((o) => o.value === recommended)?.label;
  const id = `pref-${name}`;
  return (
    <div className="pref-row">
      <div>
        <label htmlFor={id}>
          <strong>
            {title}
            {value === recommended ? (
              <span className="pref-recommended">Recommended</span>
            ) : (
              <span className="pref-recommended pref-differs">Recommended: {recommendedLabel}</span>
            )}
          </strong>
        </label>
        <p>{description}</p>
      </div>
      <select
        id={id}
        value={String(value)}
        onChange={(e) => {
          const picked = options.find((o) => String(o.value) === e.target.value);
          if (picked) updatePreferences({ [name]: picked.value } as Partial<PortalPreferences>);
        }}
      >
        {options.map((o) => (
          <option key={String(o.value)} value={String(o.value)}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function SystemSettings({ access, roles, users, sessionEmail, theme, onChangeTheme }: SystemSettingsProps) {
  const isSuperAdmin = canConfigureSecurity(roles);
  const preferences = usePreferences();
  const primaryRoleLabel = roles[0] ? roleLabels[roles[0]] : 'Head Office Staff';
  const activeBranches = access.branches.filter((b) => b.status === 'active');

  const differsFromRecommended = (Object.keys(RECOMMENDED_PREFERENCES) as Array<keyof PortalPreferences>).filter(
    (k) => preferences[k] !== RECOMMENDED_PREFERENCES[k]
  ).length;

  const checks = useMemo(() => {
    const list: Array<{ id: string; ok: boolean; title: string; detail: string }> = [];
    list.push({
      id: 'idle',
      ok: preferences.idleSignOutMinutes > 0 && preferences.idleSignOutMinutes <= 30,
      title: 'Automatic sign-out on unattended workstations',
      detail:
        preferences.idleSignOutMinutes > 0
          ? `This workstation signs out after ${preferences.idleSignOutMinutes} idle minutes.${preferences.idleSignOutMinutes > 30 ? ' 30 minutes or less is recommended.' : ''}`
          : 'Turned off. Enable it below (30 minutes recommended) so shared PCs are not left signed in.',
    });
    list.push({
      id: 'refresh',
      ok: preferences.dashboardRefreshSeconds > 0,
      title: 'Dashboard refresh safety net',
      detail:
        preferences.dashboardRefreshSeconds > 0
          ? 'The live dashboard reloads periodically in addition to realtime updates.'
          : 'Only realtime updates are used. If the realtime connection drops, figures can go stale until the page is reloaded.',
    });
    if (users.length > 0) {
      const superAdmins = users.filter((u) => u.is_active && u.global_roles.includes('super_admin')).length;
      list.push({
        id: 'sa',
        ok: superAdmins >= 2,
        title: 'At least two active Super Admins',
        detail:
          superAdmins >= 2
            ? `${superAdmins} active Super Admin accounts.`
            : `${superAdmins} active Super Admin account. Add a second so administration is not blocked if one is unavailable.`,
      });
      const noRole = users.filter((u) => u.is_active && u.global_roles.length === 0 && !u.branch_memberships.some((m) => m.is_active)).length;
      list.push({
        id: 'roles',
        ok: noRole === 0,
        title: 'Every active account has a role',
        detail: noRole === 0 ? 'All active accounts have a Head Office role or branch assignment.' : `${noRole} active account(s) have no role. Review them in User Management.`,
      });
    }
    const qrOff = activeBranches.filter((b) => b.qr_tracking_enabled === false);
    list.push({
      id: 'qr',
      ok: qrOff.length === 0,
      title: 'Public QR queue tracking at active branches',
      detail:
        qrOff.length === 0
          ? `Enabled at all ${activeBranches.length} active branches.`
          : `Disabled at ${qrOff.map((b) => b.name).join(', ')}. Enable it from the branch's settings so visitors can follow their ticket.`,
    });
    const maintenance = access.branches.filter((b) => b.status === 'maintenance');
    list.push({
      id: 'maintenance',
      ok: maintenance.length === 0,
      title: 'No branches left in maintenance',
      detail:
        maintenance.length === 0
          ? 'All branches are active or deliberately inactive.'
          : `${maintenance.map((b) => b.name).join(', ')} ${maintenance.length === 1 ? 'is' : 'are'} in maintenance. Set back to active once work is complete.`,
    });
    return list;
  }, [preferences, users, access.branches, activeBranches]);

  const openChecks = checks.filter((c) => !c.ok).length;

  return (
    <div className="module-container">
      <PageHeader
        icon={<Settings size={20} />}
        title="Settings"
        subtitle="Workstation preferences, recommended configuration and Head Office service standards"
        actions={
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              updatePreferences(RECOMMENDED_PREFERENCES);
            }}
            disabled={differsFromRecommended === 0}
            title="Apply the recommended value to every preference"
          >
            <RotateCcw size={14} /> Apply recommended settings
          </button>
        }
      />

      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>Configuration Review</h2>
            <p>Recommended checks for this portal and workstation</p>
          </div>
          <span className={`status-line ${openChecks === 0 ? 'ok' : 'warn'}`}>
            {openChecks === 0 ? 'All checks passed' : `${openChecks} of ${checks.length} need attention`}
          </span>
        </div>
        <ul className="check-list">
          {checks.map((c) => (
            <li key={c.id} className={`check-item ${c.ok ? 'ok' : 'attention'}`}>
              {c.ok ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
              <div>
                <strong>{c.title}</strong>
                <p>{c.detail}</p>
              </div>
              <span />
            </li>
          ))}
        </ul>
      </section>

      <div className="viz-grid-2 even">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Display &amp; Navigation</h2>
              <p>Saved on this computer and applied immediately</p>
            </div>
            <SlidersHorizontal size={16} className="text-muted" />
          </div>
          <div className="pref-list">
            <div className="pref-row">
              <div>
                <label htmlFor="pref-theme">
                  <strong>Colour theme</strong>
                </label>
                <p>Light suits bright offices and printing; dark suits control-room screens.</p>
              </div>
              <select id="pref-theme" value={theme} onChange={(e) => onChangeTheme(e.target.value as Theme)}>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </div>
            <PreferenceRow
              name="landingPage"
              title="Start page"
              description="Page opened after signing in when no page is given in the address."
              options={pageOptions}
              value={preferences.landingPage}
            />
            <PreferenceRow
              name="defaultDateRange"
              title="Default report period"
              description="Period selected when Reports and Analytics open."
              options={rangeOptions}
              value={preferences.defaultDateRange}
            />
            <PreferenceRow
              name="tableDensity"
              title="Table density"
              description="Compact rows fit more branches and log entries on screen."
              options={densityOptions}
              value={preferences.tableDensity}
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Live Data &amp; Session</h2>
              <p>Data refresh and workstation security</p>
            </div>
            <ShieldCheck size={16} className="text-muted" />
          </div>
          <div className="pref-list">
            <PreferenceRow
              name="idleSignOutMinutes"
              title="Automatic sign-out"
              description="Signs out this browser after a period with no mouse or keyboard activity."
              options={idleOptions}
              value={preferences.idleSignOutMinutes}
            />
            <PreferenceRow
              name="dashboardRefreshSeconds"
              title="Dashboard auto-refresh"
              description="Full reload of today's dashboard figures, in addition to realtime updates."
              options={refreshOptions}
              value={preferences.dashboardRefreshSeconds}
            />
            <PreferenceRow
              name="auditLogLimit"
              title="System log history"
              description="Number of recent log entries loaded into System Logs."
              options={logOptions}
              value={preferences.auditLogLimit}
            />
          </div>
        </section>
      </div>

      <div className="content-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Service Standards</h2>
              <p>Organisation-wide standards applied by the server (read-only)</p>
            </div>
            <FileText size={16} className="text-muted" />
          </div>

          <div className="settings-table-wrap" style={{ flex: 1 }}>
            <div className="setting-row">
              <div>
                <strong>Citizen wait-time target</strong>
                <span>Used for &ldquo;within target&rdquo; figures in reports and analytics</span>
              </div>
              <span className="mono">15 minutes</span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Branch heartbeat threshold</strong>
                <span>A branch is offline after this long without contact</span>
              </div>
              <span className="mono">45 seconds (5 s heartbeat)</span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Operating timezone</strong>
                <span>Calendar used for daily counts and reports</span>
              </div>
              <span className="mono">Asia/Karachi (PKT, UTC+5)</span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Public QR tracking link expiry</strong>
                <span>Validity of citizen receipt tracking links</span>
              </div>
              <span className="mono">4 hours</span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Audit log retention</strong>
                <span>Minimum administrative record retention period</span>
              </div>
              <span className="mono">7 years</span>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Account &amp; Scope</h2>
              <p>Signed-in user and visible branches</p>
            </div>
            <UserCheck size={16} className="text-muted" />
          </div>

          <div className="settings-table-wrap" style={{ flex: 1 }}>
            <div className="setting-row">
              <div>
                <strong>Signed-in account</strong>
                <span>Current portal user</span>
              </div>
              <span className="mono">{sessionEmail}</span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Assigned role</strong>
                <span>Portal permission tier</span>
              </div>
              <span className="mono">{primaryRoleLabel}</span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Administrative authority</strong>
                <span>Branch and user configuration capability</span>
              </div>
              <span className="mono">{isSuperAdmin ? 'Full administration' : 'Standard access'}</span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Branches in scope</strong>
                <span>Registered IBCC branches visible to this account</span>
              </div>
              <span className="mono">
                {access.branches.length} registered · {activeBranches.length} active
              </span>
            </div>
            <div className="setting-row">
              <div>
                <strong>Portal version</strong>
                <span>IBCC Head Office QMS Portal</span>
              </div>
              <span className="mono">v0.1.0</span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
