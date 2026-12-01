import { Menu, RefreshCw, ChevronRight, ShieldCheck } from 'lucide-react';
import type { PageId } from '../../lib/types';

interface TopbarProps {
  activePage: PageId;
  onOpenSidebar: () => void;
  onRefresh: () => void;
  refreshing: boolean;
  displayName: string;
  primaryRole: string;
}

const pageTitles: Record<PageId, { label: string; section: string }> = {
  dashboard: { label: 'Dashboard', section: 'Executive Overview' },
  branches: { label: 'Branch Management', section: 'Branch Operations' },
  users: { label: 'User Management', section: 'Administration' },
  audit: { label: 'Audit Trails', section: 'Governance & Security' },
  settings: { label: 'Settings', section: 'System Configuration' },
};

export function Topbar({
  activePage,
  onOpenSidebar,
  onRefresh,
  refreshing,
  displayName,
  primaryRole,
}: TopbarProps) {
  const current = pageTitles[activePage] || { label: 'Portal', section: 'QMS' };

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          className="icon-button menu-toggle"
          onClick={onOpenSidebar}
          aria-label="Open navigation"
        >
          <Menu size={20} />
        </button>
        <div className="breadcrumb">
          <span>QMS</span>
          <ChevronRight size={13} className="crumb-separator" />
          <span>{current.section}</span>
          <ChevronRight size={13} className="crumb-separator" />
          <strong>{current.label}</strong>
        </div>
      </div>

      <div className="topbar-actions">
        <div className="cloud-status">
          <span className="status-dot" />
          <span className="cloud-text">CENTRAL CLOUD READY</span>
        </div>

        <button
          className="icon-button"
          title="Refresh portal data"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="Refresh data"
        >
          <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
        </button>

        <div className="topbar-divider" />

        <div className="topbar-account" title={`${displayName} (${primaryRole})`}>
          <div className="avatar avatar-small">
            {displayName.slice(0, 1).toUpperCase()}
          </div>
          <div className="topbar-user-info">
            <span className="user-name">{displayName}</span>
            <span className="user-role-badge">
              <ShieldCheck size={10} /> {primaryRole}
            </span>
          </div>
        </div>
      </div>
    </header>
  );
}
