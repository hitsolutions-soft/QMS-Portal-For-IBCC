import { useState } from 'react';
import { Modal } from '../common/Modal';
import type { Branch, BranchRole, GlobalRole, PortalUser } from '../../lib/types';
import { toggleUserActive, manageBranchMembership, manageGlobalRole } from '../../lib/data';
import { Badge } from '../common/Badge';
import { roleLabels } from '../../lib/permissions';
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  Plus,
  ShieldCheck,
  Trash2,
  UserX,
  UserCheck,
} from 'lucide-react';

interface UserDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: PortalUser | null;
  currentUserId: string;
  isSuperAdmin: boolean;
  branches: Branch[];
  onSuccess: () => void;
}

export function UserDetailModal({
  isOpen,
  onClose,
  user,
  currentUserId,
  isSuperAdmin,
  branches,
  onSuccess,
}: UserDetailModalProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Add membership state
  const [selectedBranchId, setSelectedBranchId] = useState(branches[0]?.id || '');
  const [selectedBranchRole, setSelectedBranchRole] = useState<BranchRole>('branch_operator');

  if (!user) return null;

  const isSelf = user.id === currentUserId;

  async function handleToggleActive() {
    if (!user) return;
    setError('');
    setSuccessMsg('');
    setBusy(true);
    try {
      await toggleUserActive(user.id, !user.is_active);
      setSuccessMsg(`User status updated to ${!user.is_active ? 'active' : 'deactivated'}.`);
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'Could not update user status.');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddMembership() {
    if (!user || !selectedBranchId) return;
    setError('');
    setSuccessMsg('');
    setBusy(true);
    try {
      await manageBranchMembership(user.id, selectedBranchId, selectedBranchRole, 'assign');
      setSuccessMsg('Branch membership assigned successfully.');
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'Failed to assign branch membership.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeMembership(branchId: string, role: BranchRole) {
    if (!user) return;
    setError('');
    setSuccessMsg('');
    setBusy(true);
    try {
      await manageBranchMembership(user.id, branchId, role, 'revoke');
      setSuccessMsg('Branch membership revoked.');
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'Failed to revoke membership.');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleGlobalRole(role: GlobalRole, currentHas: boolean) {
    if (!user) return;
    setError('');
    setSuccessMsg('');
    setBusy(true);
    try {
      await manageGlobalRole(user.id, role, currentHas ? 'revoke' : 'grant');
      setSuccessMsg(`Global role ${roleLabels[role]} ${currentHas ? 'revoked' : 'granted'}.`);
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'Failed to update global role.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="User Details & Permissions"
      subtitle={`Account review and membership assignments for ${user.display_name}`}
      maxWidth="680px"
    >
      <div className="user-detail-content">
        {/* Profile Card */}
        <div className="user-summary-card">
          <div className="avatar avatar-large">
            {user.display_name.slice(0, 1).toUpperCase()}
          </div>
          <div className="user-summary-meta">
            <div className="meta-row">
              <h3>{user.display_name}</h3>
              <Badge variant={user.is_active ? 'green' : 'red'}>
                {user.is_active ? 'Active Account' : 'Deactivated'}
              </Badge>
            </div>
            <p className="summary-email">{user.email}</p>
            <span className="summary-id">UUID: {user.id}</span>
          </div>

          {isSuperAdmin && !isSelf && (
            <button
              className={`button ${user.is_active ? 'button-danger' : 'button-secondary'}`}
              onClick={handleToggleActive}
              disabled={busy}
              style={{ marginLeft: 'auto' }}
            >
              {user.is_active ? (
                <>
                  <UserX size={14} /> Deactivate
                </>
              ) : (
                <>
                  <UserCheck size={14} /> Activate
                </>
              )}
            </button>
          )}
        </div>

        {error && (
          <div className="inline-error" style={{ margin: '14px 0' }}>
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {successMsg && (
          <div className="inline-success" style={{ margin: '14px 0' }}>
            <CheckCircle2 size={15} />
            <span>{successMsg}</span>
          </div>
        )}

        {/* Global Roles */}
        <div className="detail-section">
          <h4>
            <ShieldCheck size={16} /> Global Head Office Roles
          </h4>
          <div className="role-tags-container">
            {(['super_admin', 'head_office_admin', 'head_office_auditor'] as GlobalRole[]).map((r) => {
              const hasRole = user.global_roles.includes(r);
              return (
                <div key={r} className={`role-chip-card ${hasRole ? 'active' : ''}`}>
                  <div className="role-chip-info">
                    <strong>{roleLabels[r]}</strong>
                    <span>{hasRole ? 'Assigned' : 'Not Assigned'}</span>
                  </div>
                  {isSuperAdmin && (
                    <button
                      type="button"
                      className={`chip-action-btn ${hasRole ? 'remove' : 'add'}`}
                      disabled={busy || (r === 'super_admin' && isSelf)}
                      onClick={() => handleToggleGlobalRole(r, hasRole)}
                    >
                      {hasRole ? 'Revoke' : 'Grant'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Branch Memberships */}
        <div className="detail-section">
          <h4>
            <Building2 size={16} /> Branch Memberships &amp; Isolation
          </h4>

          {user.branch_memberships.length === 0 ? (
            <div className="empty-mini-state">
              <span>No branch memberships assigned. This account has no branch-level operational access.</span>
            </div>
          ) : (
            <div className="memberships-table-wrap">
              <table className="mini-table">
                <thead>
                  <tr>
                    <th>BRANCH</th>
                    <th>ASSIGNED ROLE</th>
                    <th>STATUS</th>
                    {isSuperAdmin && <th>ACTION</th>}
                  </tr>
                </thead>
                <tbody>
                  {user.branch_memberships.map((m) => (
                    <tr key={m.branch_id}>
                      <td>
                        <strong>{m.branch_name}</strong>
                        <span className="code-pill" style={{ marginLeft: '6px' }}>{m.branch_code}</span>
                      </td>
                      <td>
                        <Badge variant="blue">{roleLabels[m.role]}</Badge>
                      </td>
                      <td>
                        <Badge variant={m.is_active ? 'green' : 'amber'}>
                          {m.is_active ? 'Active' : 'Inactive'}
                        </Badge>
                      </td>
                      {isSuperAdmin && (
                        <td>
                          <button
                            className="icon-button danger-hover"
                            onClick={() => handleRevokeMembership(m.branch_id, m.role)}
                            disabled={busy}
                            title="Revoke membership"
                          >
                            <Trash2 size={14} />
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Add Membership Form */}
          {isSuperAdmin && (
            <div className="add-membership-form">
              <h5>Assign to Branch</h5>
              <div className="add-membership-controls">
                <select
                  value={selectedBranchId}
                  onChange={(e) => setSelectedBranchId(e.target.value)}
                  disabled={busy}
                >
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
                </select>

                <select
                  value={selectedBranchRole}
                  onChange={(e) => setSelectedBranchRole(e.target.value as BranchRole)}
                  disabled={busy}
                >
                  <option value="branch_manager">Branch Manager</option>
                  <option value="branch_operator">Branch Operator</option>
                </select>

                <button
                  type="button"
                  className="button button-primary"
                  onClick={handleAddMembership}
                  disabled={busy || !selectedBranchId}
                >
                  <Plus size={14} /> Assign
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
