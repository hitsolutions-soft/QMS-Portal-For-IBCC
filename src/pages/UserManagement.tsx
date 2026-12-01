import { useState, useMemo } from 'react';
import {
  Users,
  UserPlus,
  ShieldCheck,
  Filter,
  CheckCircle2,
  XCircle,
  Key,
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
      {/* Tab Navigation Header */}
      <div className="module-tabs-header">
        <button
          className={`tab-btn ${activeTab === 'users' ? 'active' : ''}`}
          onClick={() => setActiveTab('users')}
        >
          <Users size={16} />
          <span>User Directory ({users.length})</span>
        </button>
        <button
          className={`tab-btn ${activeTab === 'matrix' ? 'active' : ''}`}
          onClick={() => setActiveTab('matrix')}
        >
          <Key size={16} />
          <span>Role Permissions Matrix</span>
        </button>
      </div>

      {activeTab === 'users' ? (
        <>
          {/* Toolbar */}
          <div className="toolbar-card">
            <div className="toolbar-left">
              <SearchInput
                value={searchQuery}
                onChange={setSearchQuery}
                placeholder="Search users by name, email, or UUID…"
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
                  onChange={(e) => setStatusFilter(e.target.value as any)}
                  className="toolbar-select"
                >
                  <option value="all">All Statuses</option>
                  <option value="active">Active Only</option>
                  <option value="inactive">Deactivated Only</option>
                </select>
              </div>
            </div>

            <div className="toolbar-right">
              {isSuperAdmin && (
                <button className="btn btn-primary" onClick={onOpenInviteUser}>
                  <UserPlus size={15} /> Invite Portal User
                </button>
              )}
            </div>
          </div>

          {/* User Directory Table */}
          <section className="panel directory-panel">
            <div className="panel-heading">
              <div>
                <h2>Provisioned Portal Accounts</h2>
                <p>Authenticated identity records and RBAC privilege grants</p>
              </div>
              <span className="record-count">
                SHOWING {filteredUsers.length} OF {users.length}
              </span>
            </div>

            {filteredUsers.length === 0 ? (
              <EmptyState
                icon={<Users size={28} />}
                title="No users found"
                text={
                  users.length === 0
                    ? 'No user records are currently registered.'
                    : `No users match "${searchQuery}". Reset filters to see all accounts.`
                }
              />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>USER / IDENTITY</th>
                      <th>STATUS</th>
                      <th>GLOBAL ROLES</th>
                      <th>BRANCH MEMBERSHIPS</th>
                      <th>ACTIONS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUsers.map((user) => {
                      const isSelf = user.id === currentUserId;
                      return (
                        <tr key={user.id} onClick={() => onSelectUser(user)}>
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
                            <Badge variant={user.is_active ? 'green' : 'red'}>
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

                          <td>
                            <button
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

            <div className="panel-footnote">
              <ShieldCheck size={14} />
              {isSuperAdmin
                ? 'Super Admins can invite new users, assign memberships, and toggle account activation.'
                : 'Head Office role has read-only visibility into portal user permissions.'}
            </div>
          </section>
        </>
      ) : (
        /* Role Permissions Matrix Tab */
        <section className="panel matrix-panel">
          <div className="panel-heading">
            <div>
              <h2>RBAC Security Authorization Matrix</h2>
              <p>Database-enforced permission capabilities by role tier</p>
            </div>
            <span className="record-count">5 ROLES DEFINED</span>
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
                  <th>CAPABILITY / OPERATION</th>
                  <th>TIER</th>
                  <th>SUPER ADMIN</th>
                  <th>HO ADMIN</th>
                  <th>HO AUDITOR</th>
                  <th>BRANCH MGR</th>
                  <th>OPERATOR</th>
                </tr>
              </thead>
              <tbody>
                {permissionMatrix.map((item, idx) => (
                  <tr key={idx}>
                    <td>
                      <strong>{item.capability}</strong>
                    </td>
                    <td>
                      <span className="category-pill">{item.category}</span>
                    </td>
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
            Privilege enforcement is enforced in PostgreSQL row-level security and stored procedures. Client-side navigation does not bypass server authorization.
          </div>
        </section>
      )}
    </div>
  );
}
