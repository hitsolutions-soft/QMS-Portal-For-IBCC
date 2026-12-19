import { useState, type FormEvent } from 'react';
import { AlertCircle, CheckCircle2, KeyRound, LogOut, RefreshCw } from 'lucide-react';
import { Modal } from '../common/Modal';
import { PasswordField } from '../common/PasswordField';
import { changeOwnPassword } from '../../lib/data';
import { passwordPolicyError } from '../../lib/passwords';

interface ChangePasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
  email: string;
  /** First sign-in after an admin issued the password: the dialog cannot be dismissed. */
  required?: boolean;
  onSignOut: () => void;
}

export function ChangePasswordModal({ isOpen, onClose, email, required, onSignOut }: ChangePasswordModalProps) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  function close() {
    if (required && !done) return;
    setCurrent('');
    setNext('');
    setConfirm('');
    setError('');
    setDone(false);
    onClose();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const policyError = passwordPolicyError(next);
    if (policyError) return setError(policyError);
    if (next !== confirm) return setError('The new passwords do not match.');
    if (next === current) return setError('Choose a password different from the current one.');
    setError('');
    setBusy(true);
    try {
      await changeOwnPassword(email, current, next);
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The password could not be changed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={required ? 'Set Your Password' : 'Change Password'}
      subtitle={required ? 'Your administrator issued a temporary password. Choose your own to continue.' : email}
      maxWidth="460px"
      dismissible={!required || done}
    >
      {done ? (
        <>
          <div className="inline-success">
            <CheckCircle2 size={15} />
            <span>Your password has been changed. Use it the next time you sign in.</span>
          </div>
          <div className="modal-actions">
            <button type="button" className="button button-primary" onClick={close}>Continue</button>
          </div>
        </>
      ) : (
        <form onSubmit={handleSubmit} className="standard-form">
          <PasswordField id="current-password" label={required ? 'Temporary password' : 'Current password'} value={current}
            onChange={setCurrent} disabled={busy} autoComplete="current-password" showPolicy={false} />
          <PasswordField id="new-password" label="New password" value={next} onChange={setNext} disabled={busy} />
          <PasswordField id="confirm-password" label="Confirm new password" value={confirm} onChange={setConfirm} disabled={busy} showPolicy={false} />

          {error && (
            <div className="inline-error">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}

          <div className="modal-actions">
            {required ? (
              <button type="button" className="button button-secondary" onClick={onSignOut} disabled={busy}>
                <LogOut size={14} /> Sign out
              </button>
            ) : (
              <button type="button" className="button button-secondary" onClick={close} disabled={busy}>Cancel</button>
            )}
            <button type="submit" className="button button-primary" disabled={busy || !current || !next || !confirm}>
              {busy ? <><RefreshCw size={15} className="spin" /> Saving…</> : <><KeyRound size={15} /> Change password</>}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
