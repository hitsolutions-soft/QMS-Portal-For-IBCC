import {
  Menu, PanelLeftClose, PanelLeftOpen, RefreshCw, ChevronRight, Building2,
  Moon, Sun, Maximize2, Minimize2, KeyRound,
} from 'lucide-react';
import type { Branch, PageId } from '../../lib/types';
import type { Theme } from '../../lib/theme';

interface TopbarProps {
  activePage: PageId;
  selectedBranch: Branch | null;
  onOpenSidebar: () => void;
  onToggleCollapse: () => void;
  sidebarOpen: boolean;
  sidebarCollapsed: boolean;
  sidebarId: string;
  theme: Theme;
  onToggleTheme: () => void;
  fullscreenSupported: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  displayName: string;
  primaryRole: string;
  onOpenAccount: () => void;
}

export const PAGE_TITLES: Record<PageId, { label: string; section: string }> = {
  dashboard: { label: 'Dashboard', section: 'Dashboards & Reports' },
  branches: { label: 'Branches', section: 'Dashboards & Reports' },
  reports: { label: 'Reports', section: 'Dashboards & Reports' },
  analytics: { label: 'Analytics', section: 'Dashboards & Reports' },
  feedback: { label: 'Feedback', section: 'Dashboards & Reports' },
  users: { label: 'User Management', section: 'Administration' },
  settings: { label: 'Settings', section: 'Administration' },
  audit: { label: 'System Logs', section: 'Administration' },
};

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase() || 'HO';
}

export function Topbar({
  activePage,
  selectedBranch,
  onOpenSidebar,
  onToggleCollapse,
  sidebarOpen,
  sidebarCollapsed,
  sidebarId,
  theme,
  onToggleTheme,
  fullscreenSupported,
  isFullscreen,
  onToggleFullscreen,
  onRefresh,
  refreshing,
  displayName,
  primaryRole,
  onOpenAccount,
}: TopbarProps) {
  const current = PAGE_TITLES[activePage] || { label: 'Portal', section: 'QMS' };
  const nextThemeLabel = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  const fullscreenLabel = isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen';
  const collapseLabel = sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar';

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-button menu-toggle"
          onClick={onOpenSidebar}
          aria-label="Open navigation menu"
          aria-controls={sidebarId}
          aria-expanded={sidebarOpen}
          data-sidebar-trigger=""
        >
          <Menu size={19} />
        </button>
        <button
          type="button"
          className="icon-button sidebar-collapse-toggle"
          onClick={onToggleCollapse}
          title={collapseLabel}
          aria-label={collapseLabel}
          aria-controls={sidebarId}
          aria-expanded={!sidebarCollapsed}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
        </button>

        <div className="breadcrumb">
          <span>HITZ QMS</span>
          <ChevronRight size={13} className="crumb-separator" />
          <span>{current.section}</span>
          <ChevronRight size={13} className="crumb-separator" />
          <strong>{current.label}</strong>
        </div>

        {selectedBranch && (
          <span
            className="topbar-branch-pill"
            title={`Active tab branch scope: ${selectedBranch.name} (${selectedBranch.code})`}
          >
            <Building2 size={12} />
            <span className="topbar-branch-pill-text">
              {selectedBranch.name} ({selectedBranch.code})
            </span>
          </span>
        )}
      </div>

      <div className="topbar-actions">
        <div className="cloud-status">
          <span className="status-dot" />
          <span>Head Office Cloud</span>
        </div>

        <button
          type="button"
          className="icon-button"
          title="Refresh portal data"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="Refresh data"
        >
          <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
        </button>

        <button
          type="button"
          className="icon-button topbar-tool theme-toggle"
          onClick={onToggleTheme}
          title={nextThemeLabel}
          aria-label={nextThemeLabel}
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>

        {fullscreenSupported && (
          <button
            type="button"
            className={`icon-button topbar-tool fullscreen-toggle ${isFullscreen ? 'is-active' : ''}`}
            onClick={onToggleFullscreen}
            title={fullscreenLabel}
            aria-label={fullscreenLabel}
            aria-pressed={isFullscreen}
          >
            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        )}

        <div className="topbar-divider" />

        <button
          type="button"
          className="topbar-account"
          onClick={onOpenAccount}
          title={`${displayName} (${primaryRole}) · My account: name and password`}
          aria-label={`${displayName}, ${primaryRole}. My account: change name or password`}
        >
          <div className="avatar avatar-small" aria-hidden="true">
            {getInitials(displayName)}
          </div>
          <div className="topbar-user-info">
            <span className="user-name">{displayName}</span>
            <span className="user-role-badge">{primaryRole}</span>
          </div>
          <KeyRound size={14} className="topbar-account-key" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
