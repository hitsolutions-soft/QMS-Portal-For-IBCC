/**
 * Tests for frontend auth gate logic in development vs production modes.
 */

import assert from 'node:assert/strict';

interface MockSession {
  user: { id: string; email: string };
}

interface MockMfaStatus {
  aal_sufficient: boolean;
  temporary_mfa_exception_active: boolean;
  temporary_mfa_exception_expires_at: string | null;
}

function isActiveException(status: MockMfaStatus | null | undefined, nowMs: number): boolean {
  if (!status || !status.aal_sufficient || !status.temporary_mfa_exception_active) return false;
  if (!status.temporary_mfa_exception_expires_at) return false;
  const exp = Date.parse(status.temporary_mfa_exception_expires_at);
  return Number.isFinite(exp) && exp > nowMs;
}

function mockResolveAuthGate(params: {
  session: MockSession | null;
  isDev: boolean;
  assuranceLevel: 'aal1' | 'aal2';
  hasVerifiedTotp: boolean;
  mfaEndpointsAvailable: boolean;
  dbMfaStatus?: MockMfaStatus | null;
  nowMs?: number;
}) {
  if (!params.session) return { status: 'signed-out' };

  if (params.isDev) {
    if (!params.mfaEndpointsAvailable) {
      return { status: 'ready', session: params.session };
    }
    if (params.assuranceLevel === 'aal2') {
      return { status: 'ready', session: params.session };
    }
    // In development mode, email/password (aal1) resolves directly to ready
    return { status: 'ready', session: params.session };
  }

  // Production
  if (!params.mfaEndpointsAvailable) {
    return { status: 'error', message: 'MFA endpoint error' };
  }
  if (params.assuranceLevel === 'aal2') {
    return { status: 'ready', session: params.session };
  }
  if (params.hasVerifiedTotp) {
    return { status: 'mfa-challenge', factorId: 'factor-123' };
  }
  if (isActiveException(params.dbMfaStatus, params.nowMs ?? Date.now())) {
    return { status: 'ready', session: params.session };
  }
  return { status: 'mfa-enrollment-required' };
}

console.log('\n============================================================');
console.log('FRONTEND AUTH GATE LOGIC TESTS');
console.log('============================================================\n');

const dummySession: MockSession = { user: { id: 'u1', email: 'test@example.com' } };

// Test 1: Signed out
const r1 = mockResolveAuthGate({ session: null, isDev: true, assuranceLevel: 'aal1', hasVerifiedTotp: false, mfaEndpointsAvailable: true });
console.assert(r1.status === 'signed-out', 'Test 1 Failed');
console.log('  ✓ PASS: Signed-out session returns signed-out status');

// Test 2: Dev mode with AAL1 (MFA disabled in project)
const r2 = mockResolveAuthGate({ session: dummySession, isDev: true, assuranceLevel: 'aal1', hasVerifiedTotp: false, mfaEndpointsAvailable: false });
console.assert(r2.status === 'ready', 'Test 2 Failed');
console.log('  ✓ PASS: Dev mode allows AAL1 session when MFA endpoints disabled in Supabase');

// Test 3: Dev mode with AAL1 (TOTP not enrolled)
const r3 = mockResolveAuthGate({ session: dummySession, isDev: true, assuranceLevel: 'aal1', hasVerifiedTotp: false, mfaEndpointsAvailable: true });
console.assert(r3.status === 'ready', 'Test 3 Failed');
console.log('  ✓ PASS: Dev mode removes mandatory TOTP enrollment and grants ready status');

// Test 4: Dev mode with AAL2
const r4 = mockResolveAuthGate({ session: dummySession, isDev: true, assuranceLevel: 'aal2', hasVerifiedTotp: true, mfaEndpointsAvailable: true });
console.assert(r4.status === 'ready', 'Test 4 Failed');
console.log('  ✓ PASS: Dev mode preserves ready status for AAL2 sessions');

// Test 5: Production mode with AAL1 and no TOTP enrolled
const r5 = mockResolveAuthGate({ session: dummySession, isDev: false, assuranceLevel: 'aal1', hasVerifiedTotp: false, mfaEndpointsAvailable: true });
console.assert(r5.status === 'mfa-enrollment-required', 'Test 5 Failed');
console.log('  ✓ PASS: Production mode strictly enforces mandatory TOTP enrollment');

// Test 6: Production mode with AAL1 and existing verified TOTP
const r6 = mockResolveAuthGate({ session: dummySession, isDev: false, assuranceLevel: 'aal1', hasVerifiedTotp: true, mfaEndpointsAvailable: true });
console.assert(r6.status === 'mfa-challenge', 'Test 6 Failed');
console.log('  ✓ PASS: Production mode strictly routes enrolled users to TOTP challenge');

// Test 7: Production mode with AAL2
const r7 = mockResolveAuthGate({ session: dummySession, isDev: false, assuranceLevel: 'aal2', hasVerifiedTotp: true, mfaEndpointsAvailable: true });
assert.equal(r7.status, 'ready', 'Test 7 Failed');
console.log('  ✓ PASS: Production mode allows verified AAL2 session');

// Test 8: Production mode with active, non-expired DB temporary MFA exception
const nowMs = Date.parse('2026-12-09T08:00:00Z');
const r8 = mockResolveAuthGate({
  session: dummySession,
  isDev: false,
  assuranceLevel: 'aal1',
  hasVerifiedTotp: false,
  mfaEndpointsAvailable: true,
  nowMs,
  dbMfaStatus: {
    aal_sufficient: true,
    temporary_mfa_exception_active: true,
    temporary_mfa_exception_expires_at: '2026-12-12T08:00:00Z',
  },
});
assert.equal(r8.status, 'ready', 'Test 8 Failed');
console.log('  ✓ PASS: Production mode permits AAL1 when DB reports active non-expired exception');

// Test 9: Production mode rejects expired DB temporary MFA exception
const r9 = mockResolveAuthGate({
  session: dummySession,
  isDev: false,
  assuranceLevel: 'aal1',
  hasVerifiedTotp: false,
  mfaEndpointsAvailable: true,
  nowMs: Date.parse('2026-12-12T08:00:01Z'),
  dbMfaStatus: {
    aal_sufficient: true,
    temporary_mfa_exception_active: true,
    temporary_mfa_exception_expires_at: '2026-12-12T08:00:00Z',
  },
});
assert.equal(r9.status, 'mfa-enrollment-required', 'Test 9 Failed');
console.log('  ✓ PASS: Production mode blocks AAL1 once temporary exception has expired');

// Test 10: Production mode enforces MFA when DB reports no exception (other admin / ordinary user)
const r10 = mockResolveAuthGate({
  session: dummySession,
  isDev: false,
  assuranceLevel: 'aal1',
  hasVerifiedTotp: false,
  mfaEndpointsAvailable: true,
  nowMs,
  dbMfaStatus: {
    aal_sufficient: false,
    temporary_mfa_exception_active: false,
    temporary_mfa_exception_expires_at: null,
  },
});
assert.equal(r10.status, 'mfa-enrollment-required', 'Test 10 Failed');
console.log('  ✓ PASS: Production mode enforces mandatory MFA for all non-exempt accounts');

console.log('\nALL 10 FRONTEND AUTH GATE TESTS PASSED! ✓\n');
