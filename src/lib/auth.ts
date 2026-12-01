import type { Session } from '@supabase/supabase-js';
import { supabase } from './supabase';

export type AuthGateResult =
  | { status: 'signed-out' }
  | { status: 'mfa-challenge'; factorId: string }
  | { status: 'mfa-enrollment-required' }
  | { status: 'ready'; session: Session }
  | { status: 'error'; message: string };

export async function resolveAuthGate(session: Session | null): Promise<AuthGateResult> {
  if (!session) return { status: 'signed-out' };
  if (!supabase) return { status: 'error', message: 'Supabase is not configured.' };

  // In development mode, email/password login is allowed without mandatory TOTP enrollment or verification.
  if (import.meta.env.DEV) {
    try {
      const { data: assurance } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (assurance?.currentLevel === 'aal2') {
        return { status: 'ready', session };
      }
    } catch {
      // MFA endpoints may be disabled in the development Supabase project; continue with AAL1 session.
    }
    return { status: 'ready', session };
  }

  // Production: mandatory AAL2 / TOTP MFA enforcement.
  const [{ data: assurance, error: assuranceError }, { data: factors, error: factorsError }] =
    await Promise.all([
      supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
      supabase.auth.mfa.listFactors(),
    ]);

  if (assuranceError) return { status: 'error', message: assuranceError.message };
  if (factorsError) return { status: 'error', message: factorsError.message };

  if (assurance.currentLevel === 'aal2') return { status: 'ready', session };

  const verifiedTotp = factors.totp.find((factor) => factor.status === 'verified');
  if (verifiedTotp) return { status: 'mfa-challenge', factorId: verifiedTotp.id };

  return { status: 'mfa-enrollment-required' };
}

export async function verifyTotp(factorId: string, code: string): Promise<void> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({ factorId });
  if (challengeError) throw challengeError;

  const { error: verifyError } = await supabase.auth.mfa.verify({
    factorId,
    challengeId: challenge.id,
    code: code.replace(/\s/g, ''),
  });
  if (verifyError) throw verifyError;
}
