import { useState, type FormEvent } from 'react';
import { AlertCircle, Building2, CheckCircle2, RefreshCw, ShieldCheck, UserPlus } from 'lucide-react';
import { Modal } from '../common/Modal';
import { CredentialSlip, PasswordField } from '../common/PasswordField';
import type { Branch, BranchRole } from '../../lib/types';
import { createPortalUser } from '../../lib/data';
import { generatePassword, passwordPolicyError } from '../../lib/passwords';

interface AddUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  branches: Branch[];
  onSuccess: () => void;
}

export function AddUserModal({ isOpen, onClose, branches, onSuccess }: AddUserModalProps) {
  const activeBranches = branches.filter((b) => b.status === 'active');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [scopeType, setScopeType] = useState<'global' | 'branch'>('branch');
  const [globalRole, setGlobalRole] = useState<'head_office_admin' | 'head_office_auditor'>('head_office_admin');
  const [branchId, setBranchId] = useState('');
  const selectedBranchId = activeBranches.some((b) => b.id === branchId) ? branchId : activeBranches[0]?.id ?? '';
  const [branchRole, setBranchRole] = useState<BranchRole>('branch_manager');
  const [password, setPassword] = useState(generatePassword);
  const [mustChange, setMustChange] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<{ email: string; password: string; name: string } | null>(null);

  function reset() {
    setEmail('');
    setDisplayName('');
    setPassword(generatePassword());
    setMustChange(true);
    setError('');
    setCreated(null);
  }

  function close() {
    reset();
    onClose();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const policyError = passwordPolicyError(password);
    if (policyError) {
      setError(policyError);
      return;
    }
    setError('');
    setBusy(true);
    try {
      const cleanEmail = email.trim().toLowerCase();
      await createPortalUser({
        email: cleanEmail,
        display_name: displayName.trim(),
        password,
        must_change_password: mustChange,
        access: scopeType === 'global'
          ? { type: 'global', role: globalRole }
          : { type: 'branch', branch_id: selectedBranchId, role: branchRole as 'branch_manager' | 'branch_operator' },
      });
      setCreated({ email: cleanEmail, password, name: displayName.trim() });
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The account could not be created.');
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <Modal isOpen={isOpen} onClose={close} title="Account Created" subtitle={`${created.name} can now sign in to the portal`}>
        <div className="inline-success" style={{ marginBottom: 14 }}>
          <CheckCircle2 size={15} />
          <span>
            {mustChange
              ? 'The user will be asked to choose their own password at first sign-in.'
              : 'The user can sign in with this password.'}
          </span>
        </div>
        <CredentialSlip email={created.email} password={created.password} />
        <div className="modal-actions">
          <button type="button" className="button button-secondary" onClick={reset}>Add another user</button>
          <button type="button" className="button button-primary" onClick={close}>Done</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal isOpen={isOpen} onClose={close} title="Add User" subtitle="Create a portal account and assign its access">
      <form onSubmit={handleSubmit} className="standard-form">
        <div className="form-row">
          <div className="form-group">
            <label htmlFor="user-display-name">Full name</label>
            <input id="user-display-name" type="text" disabled={busy} value={displayName}
              onChange={(e) => setDisplayName(e.target.value)} placeholder="e.g. Fatima Ali" required minLength={2} maxLength={100} />
          </div>
          <div className="form-group">
            <label htmlFor="user-email">Work email</label>
            <input id="user-email" type="email" disabled={busy} value={email} autoComplete="off"
              onChange={(e) => setEmail(e.target.value)} placeholder="staff@organization.org" required maxLength={254} />
          </div>
        </div>

        <div className="form-group">
          <label>Access</label>
          <div className="scope-toggle-group">
            <button type="button" className={`scope-toggle-btn ${scopeType === 'branch' ? 'active' : ''}`}
              onClick={() => setScopeType('branch')} disabled={busy}>
              <Building2 size={16} />
              <div>
                <strong>Branch staff</strong>
                <span>Access to one branch</span>
              </div>
            </button>
            <button type="button" className={`scope-toggle-btn ${scopeType === 'global' ? 'active' : ''}`}
              onClick={() => setScopeType('global')} disabled={busy}>
              <ShieldCheck size={16} />
              <div>
                <strong>Head Office</strong>
                <span>Access to all branches</span>
              </div>
            </button>
          </div>
        </div>

        {scopeType === 'global' ? (
          <div className="form-group">
            <label htmlFor="global-role-select">Role</label>
            <select id="global-role-select" disabled={busy} value={globalRole}
              onChange={(e) => setGlobalRole(e.target.value as 'head_office_admin' | 'head_office_auditor')}>
              <option value="head_office_admin">Head Office Admin: manage branches and operations</option>
              <option value="head_office_auditor">Head Office Auditor: read-only, all branches</option>
            </select>
            <span className="field-hint">Super Admin can be granted later from the user's access page.</span>
          </div>
        ) : (
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="branch-select">Branch</label>
              <select id="branch-select" disabled={busy} value={selectedBranchId} onChange={(e) => setBranchId(e.target.value)} required>
                {activeBranches.length === 0 ? (
                  <option value="">No active branches</option>
                ) : (
                  activeBranches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)
                )}
              </select>
            </div>
            <div className="form-group">
              <label htmlFor="branch-role-select">Role</label>
              <select id="branch-role-select" disabled={busy} value={branchRole} onChange={(e) => setBranchRole(e.target.value as BranchRole)}>
                <option value="branch_manager">Branch Manager</option>
                <option value="branch_operator">Branch Operator</option>
              </select>
            </div>
          </div>
        )}

        <PasswordField id="new-user-password" label="Password" value={password} onChange={setPassword} disabled={busy} generator />

        <label className="checkbox-row">
          <input type="checkbox" checked={mustChange} onChange={(e) => setMustChange(e.target.checked)} disabled={busy} />
          <span>Ask the user to choose a new password at first sign-in <em>(recommended)</em></span>
        </label>

        {error && (
          <div className="inline-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="button button-secondary" onClick={close} disabled={busy}>Cancel</button>
          <button type="submit" className="button button-primary" disabled={busy || (scopeType === 'branch' && !selectedBranchId)}>
            {busy ? <><RefreshCw size={15} className="spin" /> Creating…</> : <><UserPlus size={15} /> Create account</>}
          </button>
        </div>
      </form>
    </Modal>
  );
}
