import {
  LayoutDashboard,
  Building2,
  Users,
  ShieldCheck,
  Settings,
  LockKeyhole,
  LogOut,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { PageId, PortalRole } from '../../lib/types';
import { roleLabels } from '../../lib/permissions';

interface SidebarProps {
  activePage: PageId;
  onNavigate: (page: PageId) => void;
  isOpen: boolean;
  onClose: () => void;
  roles: PortalRole[];
  displayName: string;
  onSignOut: () => void;
}

interface NavEntry {
  id: PageId;
  label: string;
  icon: LucideIcon;
  badge?: string;
  locked?: boolean;
}

export function Sidebar({
  activePage,
  onNavigate,
  isOpen,
  onClose,
  roles,
  displayName,
  onSignOut,
}: SidebarProps) {
  const isHO = roles.some((r) => r === 'super_admin' || r === 'head_office_admin' || r === 'head_office_auditor');
  const primaryRole = roles[0] ? roleLabels[roles[0]] : 'Portal User';

  // EXACT FIVE PRIMARY NAVIGATION SECTIONS:
  // 1. DASHBOARD
  // 2. BRANCH MANAGEMENT
  // 3. USER MANAGEMENT
  // 4. AUDIT TRAILS
  // 5. SETTINGS
  const primaryNav: NavEntry[] = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'branches', label: 'Branch Management', icon: Building2 },
    ...(isHO ? [{ id: 'users' as PageId, label: 'User Management', icon: Users }] : []),
    { id: 'audit', label: 'Audit Trails', icon: ShieldCheck, locked: true },
    ...(isHO ? [{ id: 'settings' as PageId, label: 'Settings', icon: Settings }] : []),
  ];

  function renderGroup(title: string, items: NavEntry[]) {
    if (items.length === 0) return null;
    return (
      <div className="nav-group">
        <div className="workspace-label">{title}</div>
        <div className="side-nav">
          {items.map((item) => {
            const Icon = item.icon;
            const isActive = activePage === item.id;
            return (
              <button
                key={item.id}
                className={`nav-item ${isActive ? 'active' : ''}`}
                onClick={() => {
                  onNavigate(item.id);
                  onClose();
                }}
              >
                <Icon size={17} />
                <span>{item.label}</span>
                {item.locked && (
                  <span className="nav-lock" title="Immutable append-only access">
                    <LockKeyhole size={12} />
                  </span>
                )}
                {item.badge && <span className="nav-badge">{item.badge}</span>}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <>
      <aside className={`sidebar ${isOpen ? 'sidebar-open' : ''}`}>
        <div className="sidebar-brand">
          <div className="brand-mark">
            <ShieldCheck size={22} />
          </div>
          <div>
            <strong>HITZ QMS</strong>
            <span>HEAD OFFICE PORTAL</span>
          </div>
          <button className="icon-button sidebar-close" onClick={onClose} aria-label="Close navigation">
            <X size={18} />
          </button>
        </div>

        <div className="sidebar-scrollable">
          {renderGroup('CENTRAL NAVIGATION', primaryNav)}
        </div>

        <div className="sidebar-footer">
          <div className="sidebar-security">
            <div className="security-pulse">
              <span />
            </div>
            <div>
              <strong>Security Active</strong>
              <span>{import.meta.env.DEV ? 'Dev Session (AAL1)' : 'MFA Verified (AAL2)'}</span>
            </div>
          </div>

          <div className="sidebar-user">
            <div className="avatar">{displayName.slice(0, 1).toUpperCase()}</div>
            <div className="user-meta">
              <strong>{displayName}</strong>
              <span>{primaryRole}</span>
            </div>
            <button className="icon-button" onClick={onSignOut} title="Sign out" aria-label="Sign out">
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>
      {isOpen && <div className="sidebar-scrim" onClick={onClose} />}
    </>
  );
}
