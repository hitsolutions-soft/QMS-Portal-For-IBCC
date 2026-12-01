import { useState, type FormEvent } from 'react';
import { Modal } from '../common/Modal';
import type { Branch, BranchRole } from '../../lib/types';
import { inviteUser } from '../../lib/data';
import { AlertCircle, RefreshCw, Send, ShieldCheck, Building2 } from 'lucide-react';

interface InviteUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  branches: Branch[];
  onSuccess: () => void;
}

export function InviteUserModal({ isOpen, onClose, branches, onSuccess }: InviteUserModalProps) {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [scopeType, setScopeType] = useState<'global' | 'branch'>('global');
  const [globalRole, setGlobalRole] = useState<'head_office_admin' | 'head_office_auditor'>('head_office_admin');
  const [branchId, setBranchId] = useState(branches[0]?.id || '');
  const [branchRole, setBranchRole] = useState<BranchRole>('branch_manager');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setBusy(true);

    try {
      const access =
        scopeType === 'global'
          ? ({ type: 'global', role: globalRole } as const)
          : ({ type: 'branch', branch_id: branchId, role: branchRole } as const);

      const res = await inviteUser({
        email: email.trim().toLowerCase(),
        display_name: displayName.trim(),
        access,
      });

      if (res.success) {
        setSuccessMsg(`Invitation dispatched to ${email}. The user will receive an onboarding link.`);
        setTimeout(() => {
          onSuccess();
          onClose();
        }, 1500);
      } else {
        setError('Invitation could not be created.');
      }
    } catch (err: any) {
      setError(err?.message || 'Server failed to process invitation. Confirm SMTP credentials or Edge Function.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Invite Portal User"
      subtitle="Issue an invitation email with a pre-configured role assignment"
    >
      <form onSubmit={handleSubmit} className="standard-form">
        <div className="form-group">
          <label htmlFor="user-email">Work Email Address</label>
          <input
            id="user-email"
            type="email"
            disabled={busy}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="staff@organization.org"
            required
            maxLength={254}
          />
        </div>

        <div className="form-group">
          <label htmlFor="user-display-name">Display Name</label>
          <input
            id="user-display-name"
            type="text"
            disabled={busy}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="e.g. Fatima Ali"
            required
            minLength={2}
            maxLength={100}
          />
        </div>

        <div className="form-group">
          <label>Access Scope</label>
          <div className="scope-toggle-group">
            <button
              type="button"
              className={`scope-toggle-btn ${scopeType === 'global' ? 'active' : ''}`}
              onClick={() => setScopeType('global')}
              disabled={busy}
            >
              <ShieldCheck size={16} />
              <div>
                <strong>Head Office (Global)</strong>
                <span>Organization-wide access</span>
              </div>
            </button>

            <button
              type="button"
              className={`scope-toggle-btn ${scopeType === 'branch' ? 'active' : ''}`}
              onClick={() => setScopeType('branch')}
              disabled={busy}
            >
              <Building2 size={16} />
              <div>
                <strong>Branch Scoped</strong>
                <span>Isolated to one branch</span>
              </div>
            </button>
          </div>
        </div>

        {scopeType === 'global' ? (
          <div className="form-group">
            <label htmlFor="global-role-select">Assigned Head Office Role</label>
            <select
              id="global-role-select"
              disabled={busy}
              value={globalRole}
              onChange={(e) => setGlobalRole(e.target.value as any)}
            >
              <option value="head_office_admin">Head Office Admin (Management & Operations)</option>
              <option value="head_office_auditor">Head Office Auditor (Read-Only Compliance)</option>
            </select>
            <span className="field-hint">
              Super Admin roles are excluded from invitation endpoints for security protection.
            </span>
          </div>
        ) : (
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="branch-select">Assigned Branch</label>
              <select
                id="branch-select"
                disabled={busy}
                value={branchId}
                onChange={(e) => setBranchId(e.target.value)}
                required
              >
                {branches.length === 0 ? (
                  <option value="">No branches registered yet</option>
                ) : (
                  branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))
                )}
              </select>
            </div>

            <div className="form-group">
              <label htmlFor="branch-role-select">Branch Role</label>
              <select
                id="branch-role-select"
                disabled={busy}
                value={branchRole}
                onChange={(e) => setBranchRole(e.target.value as BranchRole)}
              >
                <option value="branch_manager">Branch Manager</option>
                <option value="branch_operator">Branch Operator</option>
              </select>
            </div>
          </div>
        )}

        {error && (
          <div className="inline-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {successMsg && (
          <div className="inline-success">
            <ShieldCheck size={15} />
            <span>{successMsg}</span>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="button button-primary" disabled={busy || (scopeType === 'branch' && !branchId)}>
            {busy ? (
              <>
                <RefreshCw size={15} className="spin" /> Sending Invitation…
              </>
            ) : (
              <>
                <Send size={15} /> Send Invitation
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}
