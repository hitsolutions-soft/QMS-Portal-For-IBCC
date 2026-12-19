// Password policy shared by the create-account, reset and change-password forms.
// Mirrors passwordPolicyError() in supabase/functions/admin-manage-user/handler.ts.

export function passwordPolicyError(password: string): string | null {
  if (password.length < 10 || password.length > 72) return 'Use 10 to 72 characters.';
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Include upper-case and lower-case letters and a number.';
  }
  return null;
}

// Excludes look-alike characters (0/O, 1/l/I) so a password read aloud or copied by hand stays correct.
const SETS = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '#@$%&*!?'];

export function generatePassword(length = 14): string {
  const all = SETS.join('');
  const pick = (chars: string) => chars[crypto.getRandomValues(new Uint32Array(1))[0] % chars.length];
  const chars = [...SETS.map(pick), ...Array.from({ length: length - SETS.length }, () => pick(all))];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
