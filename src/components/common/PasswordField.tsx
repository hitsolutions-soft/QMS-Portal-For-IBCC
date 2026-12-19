import { useState } from 'react';
import { Check, Copy, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { generatePassword, passwordPolicyError } from '../../lib/passwords';

interface PasswordFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Show Generate and Copy buttons (admin-issued passwords). */
  generator?: boolean;
  autoComplete?: string;
  hint?: string;
  showPolicy?: boolean;
}

export function PasswordField({
  id, label, value, onChange, disabled, generator, autoComplete = 'new-password', hint, showPolicy = true,
}: PasswordFieldProps) {
  const [visible, setVisible] = useState(Boolean(generator));
  const [copied, setCopied] = useState(false);
  const policyError = value ? passwordPolicyError(value) : null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="form-group">
      <label htmlFor={id}>{label}</label>
      <div className="password-field">
        <input
          id={id}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          autoComplete={autoComplete}
          spellCheck={false}
          maxLength={72}
          required
        />
        <button type="button" className="password-field-btn" onClick={() => setVisible((v) => !v)} disabled={disabled}
          title={visible ? 'Hide password' : 'Show password'} aria-label={visible ? 'Hide password' : 'Show password'}>
          {visible ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>
        {generator && (
          <>
            <button type="button" className="password-field-btn" onClick={() => { onChange(generatePassword()); setVisible(true); }}
              disabled={disabled} title="Generate a new password" aria-label="Generate a new password">
              <RefreshCw size={15} />
            </button>
            <button type="button" className="password-field-btn" onClick={() => void copy()} disabled={disabled || !value}
              title="Copy password" aria-label="Copy password">
              {copied ? <Check size={15} /> : <Copy size={15} />}
            </button>
          </>
        )}
      </div>
      {showPolicy && (
        <span className={`field-hint ${policyError ? 'field-hint-error' : ''}`}>
          {policyError ?? hint ?? 'At least 10 characters with upper-case and lower-case letters and a number.'}
        </span>
      )}
    </div>
  );
}

/** One-time display of sign-in details after an admin creates an account or resets a password. */
export function CredentialSlip({ email, password }: { email: string; password: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(`Portal: ${window.location.origin}\nEmail: ${email}\nPassword: ${password}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="credential-slip">
      <dl>
        <div><dt>Portal</dt><dd>{window.location.origin}</dd></div>
        <div><dt>Email</dt><dd>{email}</dd></div>
        <div><dt>Password</dt><dd className="credential-secret">{password}</dd></div>
      </dl>
      <button type="button" className="button button-secondary" onClick={() => void copy()}>
        {copied ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy sign-in details</>}
      </button>
      <p className="field-hint">This password is shown only once. Share it with the user through a private channel.</p>
    </div>
  );
}
