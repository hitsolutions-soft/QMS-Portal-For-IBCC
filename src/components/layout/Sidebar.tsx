import { useEffect, useRef, useState } from 'react';
import {
  LayoutDashboard,
  Building2,
  FileBarChart2,
  TrendingUp,
  MessageSquareText,
  Users,
  Settings,
  ScrollText,
  LockKeyhole,
  LogOut,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { PageId, PortalRole } from '../../lib/types';
import { roleLabels } from '../../lib/permissions';

interface SidebarProps {
  id: string;
  activePage: PageId;
  onNavigate: (page: PageId) => void;
  isOpen: boolean;
  isCollapsed: boolean;
  onClose: () => void;
  roles: PortalRole[];
  displayName: string;
  sessionEmail?: string;
  branchCount: number;
  onSignOut: () => void;
}

interface NavEntry {
  id: PageId;
  label: string;
  icon: LucideIcon;
  badge?: string;
  locked?: boolean;
}

/** Matches the CSS breakpoint where the sidebar becomes an off-canvas drawer. */
export const MOBILE_DRAWER_QUERY = '(max-width: 768px)';

function useIsMobileDrawer(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(MOBILE_DRAWER_QUERY).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(MOBILE_DRAWER_QUERY);
    const onChange = () => setIsMobile(query.matches);
    query.addEventListener('change', onChange);
    onChange();
    return () => query.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase() || 'HO';
}

export function Sidebar({
  id,
  activePage,
  onNavigate,
  isOpen,
  isCollapsed,
  onClose,
  roles,
  displayName,
  sessionEmail: _sessionEmail,
  branchCount,
  onSignOut,
}: SidebarProps) {
  const isHO = roles.some(
    (r) => r === 'super_admin' || r === 'head_office_admin' || r === 'head_office_auditor'
  );
  const canViewReports =
    isHO || roles.includes('branch_manager');
  const primaryRole = roles[0] ? roleLabels[roles[0]] : 'Portal User';
  const isMobile = useIsMobileDrawer();
  const drawerOpen = isMobile && isOpen;
  const asideRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // Leaving the mobile breakpoint closes the drawer so it cannot reappear stale.
  useEffect(() => {
    if (!isMobile && isOpen) onClose();
  }, [isMobile, isOpen, onClose]);

  // Open drawer: lock page scroll, move focus in, close on Esc, keep Tab inside.
  useEffect(() => {
    if (!drawerOpen) return;
    const aside = asideRef.current;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    document.body.classList.add('sidebar-drawer-open');
    // Wait a frame: the drawer only becomes visible (and focusable) once its open styles apply.
    const focusFrame = requestAnimationFrame(() => closeButtonRef.current?.focus({ preventScroll: true }));

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !aside) return;
      const focusable = Array.from(aside.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', onKeyDown);
      document.body.classList.remove('sidebar-drawer-open');
      // Return focus to the menu button (or wherever it came from) if it was inside the drawer.
      if (!aside || aside.contains(document.activeElement) || document.activeElement === document.body) {
        const trigger = document.querySelector<HTMLElement>('[data-sidebar-trigger]');
        (trigger ?? previouslyFocused)?.focus();
      }
    };
  }, [drawerOpen, onClose]);

  const operationsNav: NavEntry[] = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    {
      id: 'branches',
      label: 'Branches',
      icon: Building2,
      badge: branchCount > 0 ? String(branchCount) : undefined,
    },
    ...(canViewReports
      ? [
          { id: 'reports' as PageId, label: 'Reports', icon: FileBarChart2 },
          { id: 'analytics' as PageId, label: 'Analytics', icon: TrendingUp },
          { id: 'feedback' as PageId, label: 'Feedback', icon: MessageSquareText },
        ]
      : []),
  ];

  const administrationNav: NavEntry[] = [
    ...(isHO ? [{ id: 'users' as PageId, label: 'User Management', icon: Users }] : []),
    ...(isHO ? [{ id: 'settings' as PageId, label: 'Settings', icon: Settings }] : []),
    { id: 'audit', label: 'System Logs', icon: ScrollText, locked: true },
  ];

  function renderGroup(title: string, items: NavEntry[]) {
    if (items.length === 0) return null;
    return (
      <div className="nav-group" role="group" aria-label={title}>
        <div className="workspace-label" aria-hidden="true">{title}</div>
        <div className="side-nav">
          {items.map((item) => {
            const Icon = item.icon;
            const isActive = activePage === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${isActive ? 'active' : ''}`}
                title={isCollapsed && !isMobile ? item.label : undefined}
                aria-label={item.badge ? `${item.label} (${item.badge})` : undefined}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  onNavigate(item.id);
                  onClose();
                }}
              >
                <span className="nav-icon-tile" aria-hidden="true">
                  <Icon size={15} />
                </span>
                <span className="nav-item-label">{item.label}</span>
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
      <aside
        id={id}
        ref={asideRef}
        className={`sidebar ${isOpen ? 'sidebar-open' : ''} ${isCollapsed ? 'sidebar-collapsed' : ''}`}
        aria-label="Portal navigation"
        role={drawerOpen ? 'dialog' : undefined}
        aria-modal={drawerOpen ? true : undefined}
        aria-hidden={isMobile && !isOpen ? true : undefined}
      >
        <div className="sidebar-brand">
          <div className="brand-mark" aria-hidden="true">
            QMS
          </div>
          <div className="sidebar-brand-text">
            <strong>HITZ QMS</strong>
            <span>Head Office Portal</span>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button sidebar-close"
            onClick={onClose}
            aria-label="Close navigation menu"
            title="Close navigation menu"
          >
            <X size={18} />
          </button>
        </div>

        <nav className="sidebar-scrollable" aria-label="Portal sections">
          {renderGroup('DASHBOARDS & REPORTS', operationsNav)}
          {renderGroup('ADMINISTRATION', administrationNav)}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-user">
            <div className="avatar" aria-hidden="true">
              {getInitials(displayName)}
            </div>
            <div className="user-meta">
              <strong title={displayName}>{displayName}</strong>
              <span className="role-pill-dark">{primaryRole}</span>
            </div>
            <button
              type="button"
              className="icon-button"
              onClick={onSignOut}
              title="Sign out"
              aria-label="Sign out"
            >
              <LogOut size={15} />
            </button>
          </div>
        </div>
      </aside>
      <div
        className={`sidebar-scrim ${drawerOpen ? 'is-visible' : ''}`}
        onClick={onClose}
        aria-hidden="true"
      />
    </>
  );
}
