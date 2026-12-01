import { useState, useEffect, type FormEvent } from 'react';
import { Modal } from '../common/Modal';
import type { Branch, BranchStatus } from '../../lib/types';
import { createBranch, updateBranch } from '../../lib/data';
import { AlertCircle, RefreshCw, CheckCircle2 } from 'lucide-react';

interface BranchModalProps {
  isOpen: boolean;
  onClose: () => void;
  branch?: Branch | null;
  onSuccess: () => void;
}

const timezones = [
  'Asia/Karachi',
  'Asia/Dubai',
  'Asia/Riyadh',
  'Asia/Dhaka',
  'Europe/London',
  'America/New_York',
  'UTC',
];

export function BranchModal({ isOpen, onClose, branch, onSuccess }: BranchModalProps) {
  const isEditing = Boolean(branch);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [status, setStatus] = useState<BranchStatus>('active');
  const [timezone, setTimezone] = useState('Asia/Karachi');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (branch) {
      setCode(branch.code);
      setName(branch.name);
      setStatus(branch.status);
      setTimezone(branch.timezone);
    } else {
      setCode('');
      setName('');
      setStatus('active');
      setTimezone('Asia/Karachi');
    }
    setError('');
  }, [branch, isOpen]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);

    try {
      if (isEditing && branch) {
        await updateBranch({
          id: branch.id,
          name: name.trim(),
          status,
          timezone,
        });
      } else {
        await createBranch({
          code: code.trim().toUpperCase(),
          name: name.trim(),
          status,
          timezone,
        });
      }
      onSuccess();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to save branch record.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isEditing ? 'Configure Branch' : 'Register New Branch'}
      subtitle={
        isEditing
          ? `Update configuration and operational status for ${branch?.code}`
          : 'Provision a new branch node into the Head Office registry'
      }
    >
      <form onSubmit={handleSubmit} className="standard-form">
        <div className="form-group">
          <label htmlFor="branch-code">Branch Code (Identifier)</label>
          <input
            id="branch-code"
            type="text"
            disabled={isEditing || busy}
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="e.g. LHR_01, ISB_MAIN"
            pattern="^[A-Z0-9_-]{2,24}$"
            title="2 to 24 uppercase alphanumeric characters, dashes or underscores"
            required
            maxLength={24}
          />
          {!isEditing && (
            <span className="field-hint">Unique uppercase code, 2-24 characters (e.g. LHR_CENTRAL). Cannot be changed after creation.</span>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="branch-name">Branch Name</label>
          <input
            id="branch-name"
            type="text"
            disabled={busy}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Lahore Central Branch"
            required
            minLength={2}
            maxLength={120}
          />
        </div>

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="branch-status">Operational Status</label>
            <select
              id="branch-status"
              disabled={busy}
              value={status}
              onChange={(e) => setStatus(e.target.value as BranchStatus)}
            >
              <option value="active">Active (Serving)</option>
              <option value="maintenance">Maintenance</option>
              <option value="inactive">Inactive (Suspended)</option>
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="branch-timezone">Timezone</label>
            <select
              id="branch-timezone"
              disabled={busy}
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
            >
              {timezones.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <div className="inline-error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="button button-primary" disabled={busy}>
            {busy ? (
              <>
                <RefreshCw size={15} className="spin" /> Saving…
              </>
            ) : (
              <>
                <CheckCircle2 size={15} /> {isEditing ? 'Save Changes' : 'Register Branch'}
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}
