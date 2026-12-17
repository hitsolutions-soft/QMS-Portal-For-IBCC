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

  const stats = useMemo(() => {
    const active = users.filter((u) => u.is_active).length;
    const suspended = users.length - active;
    const globalAdmins = users.filter((u) => u.global_roles.length > 0).length;
    const branchScoped = users.filter((u) => u.branch_memberships.length > 0).length;
    return { total: users.length, active, suspended, globalAdmins, branchScoped };
  }, [users]);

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
    });
  }, [users, searchQuery, statusFilter, roleFilter]);

  return (
    <div className="module-container">
      <PageHeader
        icon={<Users size={20} />}
        title="User Management"
        subtitle="Manage Head Office accounts, branch assignments, and portal roles"
        actions={
          isSuperAdmin ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenInviteUser}>
              <UserPlus size={14} /> Invite User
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
          icon={<Users size={18} />}
          tone="blue"
          accent="blue"
        />
        <StatCard
          label="Active Users"
          value={String(stats.active)}
          detail={stats.suspended > 0 ? `${stats.suspended} suspended` : 'All accounts active'}
          icon={<UserCheck size={18} />}
          tone="green"
        />
        <StatCard
          label="Head Office Staff"
          value={String(stats.globalAdmins)}
          detail="Super Admin, Admin & Auditor"
          icon={<ShieldCheck size={18} />}
          tone="violet"
        />
        <StatCard
          label="Branch Staff"
          value={String(stats.branchScoped)}
          detail="Assigned to specific branches"
          icon={<Building2 size={18} />}
          tone="slate"
        />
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
                  <option value="inactive">Deactivated Only</option>
                </select>
              </div>
            </div>

            <div className="toolbar-right">
              <span className="record-count">
                SHOWING {filteredUsers.length} OF {users.length}
              </span>
            </div>
          </div>

          {/* User Directory Table */}
          <section className="panel directory-panel">
            <div className="panel-heading">
              <div>
                <h2>Portal Users</h2>
                <p>Select any user to manage roles, branch assignments, or account status</p>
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
                      <UserPlus size={14} /> Invite First User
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
                      <th>Head Office Roles</th>
                      <th>Branch Assignments</th>
                      <th className="col-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUsers.map((user) => {
                      const isSelf = user.id === currentUserId;
                      return (
                        <tr key={user.id} className="clickable-row" onClick={() => onSelectUser(user)}>
                          <td>
                            <div className="table-branch">
                              <div className="avatar avatar-small">
                                {user.display_name.slice(0, 1).toUpperCase()}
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
                            <Badge variant={user.is_active ? 'green' : 'red'} dot>
                              {user.is_active ? 'Active' : 'Suspended'}
                            </Badge>
                          </td>

                          <td>
                            <div className="tags-cell">
                              {user.global_roles.length === 0 ? (
                                <span className="muted-dash">—</span>
                              ) : (
                                user.global_roles.map((gr) => (
                                  <Badge key={gr} variant={gr === 'super_admin' ? 'violet' : 'blue'}>
                                    {roleLabels[gr]}
                                  </Badge>
                                ))
                              )}
                            </div>
                          </td>

                          <td>
                            <div className="tags-cell">
                              {user.branch_memberships.length === 0 ? (
                                <span className="muted-dash">—</span>
                              ) : (
                                user.branch_memberships.map((bm) => (
                                  <Badge key={bm.branch_id} variant="gray">
                                    {bm.branch_name || bm.branch_code}: {roleLabels[bm.role]}
                                  </Badge>
                                ))
                              )}
                            </div>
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
                              Manage Access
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
            <span className="record-count">5 ROLES</span>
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
