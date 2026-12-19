import { useState, useMemo } from 'react';
import {
  Users,
  UserPlus,
  ShieldCheck,
  Filter,
  CheckCircle2,
  XCircle,
  Key,
  Building2,
  UserCheck,
  AlertTriangle,
} from 'lucide-react';
import type { GlobalRole, PortalRole, PortalUser } from '../lib/types';
import {
  permissionMatrix,
  roleDescriptions,
  roleLabels,
} from '../lib/permissions';
import { Badge } from '../components/common/Badge';
import { SearchInput } from '../components/common/SearchInput';
import { EmptyState } from '../components/common/EmptyState';
import { StatCard } from '../components/common/StatCard';
import { PageHeader } from '../components/common/PageHeader';
import { BarList, DonutChart } from '../components/charts/Charts';

const ROLE_ORDER: PortalRole[] = ['super_admin', 'head_office_admin', 'head_office_auditor', 'branch_manager', 'branch_operator'];

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return (name.slice(0, 2) || 'U').toUpperCase();
}

function formatJoined(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-US', { timeZone: 'Asia/Karachi', month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '—';
  }
}

interface UserManagementProps {
  users: PortalUser[];
  roles: PortalRole[];
  currentUserId: string;
  onOpenInviteUser: () => void;
  onSelectUser: (user: PortalUser) => void;
}

export function UserManagement({
  users,
  roles,
  currentUserId,
  onOpenInviteUser,
  onSelectUser,
}: UserManagementProps) {
  const isSuperAdmin = roles.includes('super_admin');
  const [activeTab, setActiveTab] = useState<'users' | 'matrix'>('users');
  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [sortBy, setSortBy] = useState<'name' | 'recent'>('name');

  const stats = useMemo(() => {
    const active = users.filter((u) => u.is_active).length;
    const suspended = users.length - active;
    const globalAdmins = users.filter((u) => u.global_roles.length > 0).length;
    const branchScoped = users.filter((u) => u.branch_memberships.length > 0).length;
    const byRole = ROLE_ORDER.map((role) => ({
      role,
      count: users.filter(
        (u) => u.is_active && (u.global_roles.includes(role as GlobalRole) || u.branch_memberships.some((m) => m.role === role && m.is_active))
      ).length,
    }));
    const activeSuperAdmins = users.filter((u) => u.is_active && u.global_roles.includes('super_admin')).length;
    const noRole = users.filter((u) => u.is_active && u.global_roles.length === 0 && !u.branch_memberships.some((m) => m.is_active));
    const suspendedWithAccess = users.filter(
      (u) => !u.is_active && (u.global_roles.length > 0 || u.branch_memberships.some((m) => m.is_active))
    );
    return { total: users.length, active, suspended, globalAdmins, branchScoped, byRole, activeSuperAdmins, noRole, suspendedWithAccess };
  }, [users]);

  const reviewItems = useMemo(() => {
    const items: Array<{ id: string; title: string; detail: string; user?: PortalUser }> = [];
    if (stats.activeSuperAdmins === 1) {
      items.push({
        id: 'single-sa',
        title: 'Only one active Super Admin',
        detail: 'Assign a second Super Admin so user and security administration is not blocked if this account is unavailable.',
      });
    }
    for (const u of stats.noRole) {
      items.push({ id: `norole-${u.id}`, title: `${u.display_name} has no role`, detail: 'The account is active but cannot open any portal page. Assign a role or suspend it.', user: u });
    }
    for (const u of stats.suspendedWithAccess) {
      items.push({ id: `susp-${u.id}`, title: `${u.display_name} is suspended but keeps role assignments`, detail: 'Remove the roles so access is not restored by mistake if the account is reactivated.', user: u });
    }
    return items;
  }, [stats]);

  const filteredUsers = useMemo(() => {
    return users.filter((u) => {
      const matchesSearch =
        u.display_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        u.email.toLowerCase().includes(searchQuery.toLowerCase()) ||
        u.id.toLowerCase().includes(searchQuery.toLowerCase());

      const matchesStatus =
        statusFilter === 'all'
          ? true
          : statusFilter === 'active'
          ? u.is_active
          : !u.is_active;

      const matchesRole =
        roleFilter === 'all'
          ? true
          : u.global_roles.includes(roleFilter as GlobalRole) ||
            u.branch_memberships.some((m) => m.role === roleFilter);

      return matchesSearch && matchesStatus && matchesRole;
    }).sort((a, b) =>
      sortBy === 'recent' ? b.created_at.localeCompare(a.created_at) : a.display_name.localeCompare(b.display_name)
    );
  }, [users, searchQuery, statusFilter, roleFilter, sortBy]);

  return (
    <div className="module-container">
      <PageHeader
        icon={<Users size={20} />}
        title="User Management"
        subtitle="Manage Head Office accounts, branch assignments, and portal roles"
        actions={
          isSuperAdmin ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenInviteUser}>
              <UserPlus size={14} /> Add User
            </button>
          ) : undefined
        }
      />

      {/* User KPI Summary */}
      <div className="metric-grid">
        <StatCard
          label="Total Users"
          value={String(stats.total)}
          detail="Registered portal accounts"
          icon={<Users size={16} />}
        />
        <StatCard
          label="Active Users"
          value={String(stats.active)}
          detail={stats.suspended > 0 ? `${stats.suspended} suspended` : 'All accounts active'}
          icon={<UserCheck size={16} />}
        />
        <StatCard
          label="Head Office Staff"
          value={String(stats.globalAdmins)}
          detail="Super Admin, Admin & Auditor"
          icon={<ShieldCheck size={16} />}
        />
        <StatCard
          label="Branch Staff"
          value={String(stats.branchScoped)}
          detail="Assigned to specific branches"
          icon={<Building2 size={16} />}
        />
      </div>

      <div className="viz-grid-3">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Accounts by Role</h2>
              <p>Active accounts holding each role</p>
            </div>
          </div>
          <div className="panel-body">
            <BarList
              rows={stats.byRole.map((r) => ({ key: r.role, label: roleLabels[r.role], value: r.count }))}
              onSelect={(role) => {
                setActiveTab('users');
                setRoleFilter(role);
              }}
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Account Status</h2>
              <p>Active and suspended portal accounts</p>
            </div>
          </div>
          <div className="panel-body" style={{ justifyContent: 'center' }}>
            <DonutChart
              size={120}
              segments={[
                { key: 'active', label: 'Active', value: stats.active, color: 'var(--series-3)' },
                { key: 'suspended', label: 'Suspended', value: stats.suspended, color: 'var(--viz-neutral)' },
              ]}
              centerValue={String(stats.total)}
              centerLabel="accounts"
              ariaLabel="Active and suspended accounts"
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Access Review</h2>
              <p>Recommended clean-up of account access</p>
            </div>
          </div>
          {reviewItems.length === 0 ? (
            <div className="finding-empty">
              <CheckCircle2 size={16} />
              <span>No access issues found. Every active account has a role.</span>
            </div>
          ) : (
            <ul className="check-list">
              {reviewItems.slice(0, 4).map((item) => (
                <li key={item.id} className="check-item attention">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>{item.title}</strong>
                    <p>{item.detail}</p>
                  </div>
                  {item.user && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => onSelectUser(item.user!)}>
                      Review
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Tab Navigation Header */}
      <div className="module-tabs-header">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'users' ? 'active' : ''}`}
          onClick={() => setActiveTab('users')}
        >
          <Users size={15} />
          <span>Users ({users.length})</span>
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'matrix' ? 'active' : ''}`}
          onClick={() => setActiveTab('matrix')}
        >
          <Key size={15} />
          <span>Role Permissions</span>
        </button>
      </div>

      {activeTab === 'users' ? (
        <>
          {/* Filter Strip */}
          <div className="toolbar-card">
            <div className="toolbar-left">
              <SearchInput
                value={searchQuery}
                onChange={setSearchQuery}
                placeholder="Search by name or email…"
                className="filter-search"
              />

              <div className="filter-select-wrap">
                <Filter size={14} className="filter-icon" />
                <select
                  value={roleFilter}
                  onChange={(e) => setRoleFilter(e.target.value)}
                  className="toolbar-select"
                >
                  <option value="all">All Roles</option>
                  <option value="super_admin">Super Admin</option>
                  <option value="head_office_admin">Head Office Admin</option>
                  <option value="head_office_auditor">Head Office Auditor</option>
                  <option value="branch_manager">Branch Manager</option>
                  <option value="branch_operator">Branch Operator</option>
                </select>
              </div>

              <div className="filter-select-wrap">
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')}
                  className="toolbar-select"
                >
                  <option value="all">All Statuses</option>
                  <option value="active">Active Only</option>
                  <option value="inactive">Suspended Only</option>
                </select>
              </div>

              <div className="filter-select-wrap">
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as 'name' | 'recent')}
                  className="toolbar-select"
                  aria-label="Sort users"
                >
                  <option value="name">Sort: Name</option>
                  <option value="recent">Sort: Recently added</option>
                </select>
              </div>
            </div>

            <div className="toolbar-right">
              <span className="record-count">
                {filteredUsers.length} of {users.length} users
              </span>
            </div>
          </div>

          {/* User Directory Table */}
          <section className="panel directory-panel">
            <div className="panel-heading">
              <div>
                <h2>Portal Users</h2>
                <p>Open a user to change access, reset the password, suspend or delete the account</p>
              </div>
            </div>

            {filteredUsers.length === 0 ? (
              <EmptyState
                icon={<Users size={28} />}
                title={users.length === 0 ? 'No users found' : 'No matching users'}
                text={
                  users.length === 0
                    ? 'No user records are currently registered in this Head Office portal.'
                    : searchQuery
                    ? `No users match "${searchQuery}". Reset filters to see all accounts.`
                    : 'No users match the selected role or status filter. Reset filters to view all accounts.'
                }
                action={
                  users.length === 0 && isSuperAdmin ? (
                    <button type="button" className="btn btn-primary btn-sm" onClick={onOpenInviteUser}>
                      <UserPlus size={14} /> Add First User
                    </button>
                  ) : searchQuery || roleFilter !== 'all' || statusFilter !== 'all' ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setSearchQuery('');
                        setRoleFilter('all');
                        setStatusFilter('all');
                      }}
                    >
                      Reset Filters
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>User</th>
                      <th>Status</th>
                      <th>Access</th>
                      <th>Added</th>
                      <th className="col-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUsers.map((user) => {
                      const isSelf = user.id === currentUserId;
                      const activeMemberships = user.branch_memberships.filter((m) => m.is_active);
                      return (
                        <tr key={user.id} className="clickable-row" onClick={() => onSelectUser(user)}>
                          <td>
                            <div className="user-cell">
                              <div className={`user-avatar ${user.is_active ? '' : 'inactive'}`} aria-hidden="true">
                                {initials(user.display_name || user.email)}
                              </div>
                              <div>
                                <strong>
                                  {user.display_name} {isSelf && <span className="self-tag">(You)</span>}
                                </strong>
                                <span className="sub-id">{user.email}</span>
                              </div>
                            </div>
                          </td>

                          <td>
                            <span className={`status-line ${user.is_active ? 'ok' : ''}`}>
                              {user.is_active ? 'Active' : 'Suspended'}
                            </span>
                          </td>

                          <td>
                            <div className="access-chips">
                              {user.global_roles.length === 0 && activeMemberships.length === 0 ? (
                                <span className="muted-dash">No role assigned</span>
                              ) : (
                                <>
                                  {user.global_roles.map((gr) => (
                                    <Badge key={gr} variant={gr === 'super_admin' ? 'violet' : 'blue'} size="sm">
                                      {roleLabels[gr]}
                                    </Badge>
                                  ))}
                                  {activeMemberships.slice(0, 3).map((bm) => (
                                    <Badge key={bm.branch_id} variant="gray" size="sm">
                                      {`${roleLabels[bm.role]} · ${bm.branch_name || bm.branch_code}`}
                                    </Badge>
                                  ))}
                                  {activeMemberships.length > 3 && (
                                    <Badge variant="gray" size="sm">{`+${activeMemberships.length - 3} branches`}</Badge>
                                  )}
                                </>
                              )}
                            </div>
                          </td>

                          <td>
                            <span className="sub-id">{formatJoined(user.created_at)}</span>
                          </td>

                          <td className="col-right">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectUser(user);
                              }}
                            >
                              Manage
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : (
        <section className="panel matrix-panel">
          <div className="panel-heading">
            <div>
              <h2>Role Permissions</h2>
              <p>Access and operational capabilities for each portal role</p>
            </div>
            <span className="record-count">5 roles</span>
          </div>

          <div className="role-summary-cards">
            {(['super_admin', 'head_office_admin', 'head_office_auditor', 'branch_manager', 'branch_operator'] as PortalRole[]).map(
              (r) => (
                <div key={r} className="role-card">
                  <div className="role-card-header">
                    <Badge variant={r === 'super_admin' ? 'violet' : r.startsWith('head_office') ? 'blue' : 'amber'}>
                      {roleLabels[r]}
                    </Badge>
                  </div>
                  <p>{roleDescriptions[r]}</p>
                </div>
              )
            )}
          </div>

          <div className="table-wrap">
            <table className="matrix-table">
              <thead>
                <tr>
                  <th>Capability / Operation</th>
                  <th>Tier</th>
                  <th className="center-cell">Super Admin</th>
                  <th className="center-cell">HO Admin</th>
                  <th className="center-cell">HO Auditor</th>
                  <th className="center-cell">Branch Mgr</th>
                  <th className="center-cell">Operator</th>
                </tr>
              </thead>
              <tbody>
                {permissionMatrix.map((item, idx) => (
                  <tr key={idx}>
                    <td><strong>{item.capability}</strong></td>
                    <td><span className="category-pill">{item.category}</span></td>
                    <td className="center-cell">
                      {item.super_admin ? <CheckCircle2 size={16} className="perm-yes" /> : <XCircle size={16} className="perm-no" />}
                    </td>
                    <td className="center-cell">
                      {item.head_office_admin ? <CheckCircle2 size={16} className="perm-yes" /> : <XCircle size={16} className="perm-no" />}
                    </td>
                    <td className="center-cell">
                      {item.head_office_auditor ? <CheckCircle2 size={16} className="perm-yes" /> : <XCircle size={16} className="perm-no" />}
                    </td>
                    <td className="center-cell">
                      {item.branch_manager ? <CheckCircle2 size={16} className="perm-yes" /> : <XCircle size={16} className="perm-no" />}
                    </td>
                    <td className="center-cell">
                      {item.branch_operator ? <CheckCircle2 size={16} className="perm-yes" /> : <XCircle size={16} className="perm-no" />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="panel-footnote">
            <Key size={14} />
            Permissions are applied automatically based on each user&apos;s assigned role.
          </div>
        </section>
      )}
    </div>
  );
}
