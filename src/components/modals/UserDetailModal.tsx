import { useState } from 'react';
import { Modal } from '../common/Modal';
import { CredentialSlip, PasswordField } from '../common/PasswordField';
import type { Branch, BranchRole, GlobalRole, PortalUser } from '../../lib/types';
import {
  adminSetUserPassword,
  deletePortalUser,
  manageBranchMembership,
  manageGlobalRole,
  toggleUserActive,
} from '../../lib/data';
import { generatePassword, passwordPolicyError } from '../../lib/passwords';
import { Badge } from '../common/Badge';
import { roleLabels } from '../../lib/permissions';
import {
  AlertCircle,
  Ban,
  Building2,
  CheckCircle2,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserCog,
  UserX,
} from 'lucide-react';

interface UserDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: PortalUser | null;
  currentUserId: string;
  isSuperAdmin: boolean;
  branches: Branch[];
  /** Reload users; the modal stays open on the refreshed record. */
  onChanged: () => void;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return (name.slice(0, 2) || 'U').toUpperCase();
}

export function UserDetailModal({
  isOpen,
  onClose,
  user,
  currentUserId,
  isSuperAdmin,
  branches,
  onChanged,
}: UserDetailModalProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [selectedBranchRole, setSelectedBranchRole] = useState<BranchRole>('branch_operator');
  const [newPassword, setNewPassword] = useState(generatePassword);
  const [mustChange, setMustChange] = useState(true);
  const [issuedPassword, setIssuedPassword] = useState('');
  const [confirmDelete, setConfirmDelete] = useState('');
  const [lastUserId, setLastUserId] = useState<string | null>(null);

  // Reset transient state when a different user is opened.
  if (user && user.id !== lastUserId) {
    setLastUserId(user.id);
    setError('');
    setSuccessMsg('');
    setIssuedPassword('');
    setConfirmDelete('');
    setNewPassword(generatePassword());
    setMustChange(true);
  }

  if (!user) return null;

  const isSelf = user.id === currentUserId;
  const canAdminister = isSuperAdmin && !isSelf;
  const assignedBranchIds = new Set(user.branch_memberships.filter((m) => m.is_active).map((m) => m.branch_id));
  const assignableBranches = branches.filter((b) => b.status === 'active' && !assignedBranchIds.has(b.id));
  const branchToAssign = assignableBranches.some((b) => b.id === selectedBranchId) ? selectedBranchId : assignableBranches[0]?.id ?? '';
  const hasAnyAccess = user.global_roles.length > 0 || user.branch_memberships.some((m) => m.is_active);

  async function run(action: () => Promise<void>, success: string, failure: string) {
    setError('');
    setSuccessMsg('');
    setBusy(true);
    try {
      await action();
      setSuccessMsg(success);
      onChanged();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : failure);
    } finally {
      setBusy(false);
    }
  }

  const u = user;

  function handleToggleActive() {
    void run(
      () => toggleUserActive(u.id, !u.is_active),
      u.is_active ? `${u.display_name} is suspended and can no longer use the portal.` : `${u.display_name} is active again.`,
      'Could not update the account status.',
    );
  }

  function handleAddMembership() {
    if (!branchToAssign) return;
    void run(
      () => manageBranchMembership(u.id, branchToAssign, selectedBranchRole, 'assign'),
      'Branch access assigned.',
      'Could not assign branch access.',
    );
  }

  function handleRevokeMembership(branchId: string, role: BranchRole) {
    void run(() => manageBranchMembership(u.id, branchId, role, 'revoke'), 'Branch access removed.', 'Could not remove branch access.');
  }

  function handleToggleGlobalRole(role: GlobalRole, currentHas: boolean) {
    void run(
      () => manageGlobalRole(u.id, role, currentHas ? 'revoke' : 'grant'),
      `${roleLabels[role]} ${currentHas ? 'removed' : 'granted'}.`,
      'Could not update the role.',
    );
  }

  function handleRemoveAllAccess() {
    void run(async () => {
      for (const role of u.global_roles) await manageGlobalRole(u.id, role, 'revoke');
      for (const m of u.branch_memberships.filter((x) => x.is_active)) await manageBranchMembership(u.id, m.branch_id, m.role, 'revoke');
    }, 'All roles and branch access removed.', 'Could not remove all access.');
  }

  function handleResetPassword() {
    const policyError = passwordPolicyError(newPassword);
    if (policyError) {
      setError(policyError);
      return;
    }
    const issued = newPassword;
    void run(async () => {
      await adminSetUserPassword(u.id, issued, mustChange);
      setIssuedPassword(issued);
      setNewPassword(generatePassword());
    }, mustChange ? 'Password reset. The user must choose a new one at next sign-in.' : 'Password reset.', 'Could not reset the password.');
  }

  async function handleDelete() {
    setError('');
    setSuccessMsg('');
    setBusy(true);
    try {
      await deletePortalUser(u.id);
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not delete the account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Manage User" subtitle="Access, password and account status" maxWidth="720px">
      <div className="user-detail-content">
        <div className="user-summary-card">
          <div className={`user-avatar user-avatar-lg ${u.is_active ? '' : 'inactive'}`} aria-hidden="true">
            {initials(u.display_name || u.email)}
          </div>
          <div className="user-summary-meta">
            <div className="meta-row">
              <h3>{u.display_name}{isSelf && <span className="self-tag"> (You)</span>}</h3>
              <Badge variant={u.is_active ? 'green' : 'gray'}>{u.is_active ? 'Active' : 'Suspended'}</Badge>
            </div>
            <p className="summary-email">{u.email}</p>
          </div>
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

        <div className="detail-section">
          <h4><ShieldCheck size={16} /> Head Office roles</h4>
          <div className="role-tags-container">
            {(['super_admin', 'head_office_admin', 'head_office_auditor'] as GlobalRole[]).map((r) => {
              const hasRole = u.global_roles.includes(r);
              return (
                <div key={r} className={`role-chip-card ${hasRole ? 'active' : ''}`}>
                  <div className="role-chip-info">
                    <strong>{roleLabels[r]}</strong>
                    <span>{hasRole ? 'Assigned' : 'Not assigned'}</span>
                  </div>
                  {isSuperAdmin && (
                    <button type="button" className={`chip-action-btn ${hasRole ? 'remove' : 'add'}`}
                      disabled={busy || (r === 'super_admin' && isSelf)} onClick={() => handleToggleGlobalRole(r, hasRole)}>
                      {hasRole ? 'Remove' : 'Grant'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="detail-section">
          <h4><Building2 size={16} /> Branch access</h4>
          {u.branch_memberships.length === 0 ? (
            <div className="empty-mini-state">
              <span>Not assigned to any branch.</span>
            </div>
          ) : (
            <div className="memberships-table-wrap">
              <table className="mini-table">
                <thead>
                  <tr>
                    <th>Branch</th>
                    <th>Role</th>
                    <th>Status</th>
                    {isSuperAdmin && <th className="col-right">Action</th>}
                  </tr>
                </thead>
                <tbody>
                  {u.branch_memberships.map((m) => (
                    <tr key={`${m.branch_id}-${m.role}`}>
                      <td>
                        <strong>{m.branch_name}</strong>
                        <span className="code-pill" style={{ marginLeft: 6 }}>{m.branch_code}</span>
                      </td>
                      <td>{roleLabels[m.role]}</td>
                      <td>
                        <span className={`status-line ${m.is_active ? 'ok' : ''}`}>{m.is_active ? 'Active' : 'Removed'}</span>
                      </td>
                      {isSuperAdmin && (
                        <td className="col-right">
                          {m.is_active && (
                            <button className="icon-button danger-hover" onClick={() => handleRevokeMembership(m.branch_id, m.role)}
                              disabled={busy} title="Remove branch access" aria-label={`Remove access to ${m.branch_name}`}>
                              <Trash2 size={14} />
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {isSuperAdmin && (
            <div className="add-membership-form">
              <h5>Assign to a branch</h5>
              {assignableBranches.length === 0 ? (
                <span className="field-hint">Already assigned to every active branch.</span>
              ) : (
                <div className="add-membership-controls">
                  <select value={branchToAssign} onChange={(e) => setSelectedBranchId(e.target.value)} disabled={busy} aria-label="Branch">
                    {assignableBranches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
                  </select>
                  <select value={selectedBranchRole} onChange={(e) => setSelectedBranchRole(e.target.value as BranchRole)} disabled={busy} aria-label="Branch role">
                    <option value="branch_manager">Branch Manager</option>
                    <option value="branch_operator">Branch Operator</option>
                  </select>
                  <button type="button" className="button button-primary" onClick={handleAddMembership} disabled={busy || !branchToAssign}>
                    <Plus size={14} /> Assign
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {canAdminister && (
          <div className="detail-section">
            <h4><KeyRound size={16} /> Password</h4>
            {issuedPassword ? (
              <>
                <CredentialSlip email={u.email} password={issuedPassword} />
                <button type="button" className="button btn-ghost" onClick={() => setIssuedPassword('')} style={{ marginTop: 8 }}>
                  Reset again
                </button>
              </>
            ) : (
              <div className="password-reset-form">
                <PasswordField id="reset-password" label="New password" value={newPassword} onChange={setNewPassword} disabled={busy} generator />
                <label className="checkbox-row">
                  <input type="checkbox" checked={mustChange} onChange={(e) => setMustChange(e.target.checked)} disabled={busy} />
                  <span>Ask the user to choose a new password at next sign-in <em>(recommended)</em></span>
                </label>
                <div>
                  <button type="button" className="button button-secondary" onClick={handleResetPassword} disabled={busy}>
                    <KeyRound size={14} /> Reset password
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {canAdminister && (
          <div className="detail-section">
            <h4><UserCog size={16} /> Account</h4>
            <div className="account-actions">
              <div className="account-action-row">
                <div>
                  <strong>{u.is_active ? 'Suspend account' : 'Reactivate account'}</strong>
                  <p>{u.is_active
                    ? 'Blocks all portal access. Roles are kept so the account can be restored later.'
                    : 'Restores portal access with the roles currently assigned.'}</p>
                </div>
                <button type="button" className={`button ${u.is_active ? 'button-secondary' : 'button-primary'}`} onClick={handleToggleActive} disabled={busy}>
                  {u.is_active ? <><UserX size={14} /> Suspend</> : <><UserCheck size={14} /> Reactivate</>}
                </button>
              </div>

              <div className="account-action-row">
                <div>
                  <strong>Remove all access</strong>
                  <p>Removes every Head Office role and branch assignment. The account stays, with no access.</p>
                </div>
                <button type="button" className="button button-secondary" onClick={handleRemoveAllAccess} disabled={busy || !hasAnyAccess}>
                  <Ban size={14} /> Remove access
                </button>
              </div>

              <div className="account-action-row danger">
                <div>
                  <strong>Delete account</strong>
                  <p>Permanently deletes the account and all of its access. System log entries are kept. This cannot be undone.</p>
                  <input type="text" className="confirm-input" value={confirmDelete} onChange={(e) => setConfirmDelete(e.target.value)}
                    placeholder={`Type ${u.email} to confirm`} aria-label="Type the email address to confirm deletion" disabled={busy} autoComplete="off" />
                </div>
                <button type="button" className="button button-danger" onClick={() => void handleDelete()}
                  disabled={busy || confirmDelete.trim().toLowerCase() !== u.email.toLowerCase()}>
                  <Trash2 size={14} /> Delete
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
