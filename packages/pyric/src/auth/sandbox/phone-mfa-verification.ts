/**
 * Phone MFA verification, enrollment finalization, and challenge resolution
 * helpers for `pyric/auth`.
 */

import { getClock } from '../../sandbox/clock.js';
import { randomUuid } from '../../sandbox/internal/random-uuid.js';
import { makeAuthError } from '../auth-errors.js';
import { FactorId } from '../factor-id.js';
import {
  MAX_MFA_FACTORS,
  addStoredMfaFactor,
  getProjectMfaState,
  getStoredMfaFactors,
  getStoredPhoneFactors,
  readBackendAuthHandle,
  setSessionSecondFactor,
} from '../mfa-store.js';
import { SandboxBackend } from '../sandbox-backend.js';
import { revokeTokensAt } from './project-store.js';
import { targetOf, type SandboxTarget } from '../target.js';
import { readMfaSessionState } from '../totp.js';
import { TARGET_SYMBOL, type Auth, type User } from '../types.js';
import type {
  ApplicationVerifier,
  PhoneMultiFactorEnrollInfoOptions,
  PhoneMultiFactorSignInInfoOptions,
} from '../types-mfa.js';
import {
  issuePhoneVerificationCode,
  validatePhoneNumber,
  verifyPhoneVerificationCode,
} from './phone-verification.js';

function authHandleForTarget(target: SandboxTarget): Auth {
  const existing = readBackendAuthHandle(target.backend);
  if (existing !== undefined) {
    return existing;
  }
  return {
    [TARGET_SYMBOL]: target,
    settings: { appVerificationDisabledForTesting: false },
  } as unknown as Auth;
}

function assertPhoneMfaEnrollmentEligible(
  target: SandboxTarget,
  uid: string,
  phoneNumber?: string,
): void {
  const store = SandboxBackend.projectStoreOf(target.backend);
  const stored = store.usersByUid.get(uid);
  if (stored === undefined) {
    throw makeAuthError('auth/user-not-found', `No user found for uid ${uid}.`);
  }
  if (stored.disabled) {
    throw makeAuthError(
      'auth/user-disabled',
      'The user account has been disabled by an administrator.',
    );
  }
  if (stored.isAnonymous) {
    throw makeAuthError(
      'auth/operation-not-allowed',
      'Anonymous users cannot enroll in multi-factor authentication.',
    );
  }
  if (stored.email !== null && !stored.emailVerified) {
    throw makeAuthError(
      'auth/unverified-email',
      'Email must be verified before enrolling in multi-factor authentication.',
    );
  }
  target.backend.assertRecentLogin(uid);
  if (getStoredMfaFactors(stored).length >= MAX_MFA_FACTORS) {
    throw makeAuthError(
      'auth/maximum-second-factor-count-exceeded',
      'The maximum allowed number of second factors on a user has been exceeded.',
    );
  }
  if (
    phoneNumber !== undefined &&
    getStoredPhoneFactors(stored).some((factor) => factor.phoneNumber === phoneNumber)
  ) {
    throw makeAuthError(
      'auth/second-factor-already-in-use',
      'The second factor is already enrolled on this account.',
    );
  }
}

/**
 * Start a phone MFA verification flow (enrollment or sign-in) from `PhoneInfoOptions`.
 */
export async function startPhoneMfaVerification(
  auth: Auth,
  options: PhoneMultiFactorEnrollInfoOptions | PhoneMultiFactorSignInInfoOptions,
  applicationVerifier?: ApplicationVerifier,
  explicitTenantId?: string | null,
): Promise<string> {
  const session = options.session;
  if (session === undefined || session === null) {
    throw makeAuthError(
      'auth/missing-multi-factor-session',
      'A MultiFactorSession is required for multi-factor phone verification.',
    );
  }
  const sessionState = readMfaSessionState(session);
  if (sessionState === undefined) {
    throw makeAuthError(
      'auth/invalid-multi-factor-session',
      'The multi-factor session is invalid.',
    );
  }

  if ('phoneNumber' in options) {
    if (sessionState.kind !== 'enroll') {
      throw makeAuthError(
        'auth/invalid-multi-factor-session',
        'Phone MFA enrollment requires a MultiFactorSession from multiFactor(user).getSession().',
      );
    }
    const validPhone = validatePhoneNumber(options.phoneNumber);
    await sessionState.user.getIdToken();
    assertPhoneMfaEnrollmentEligible(sessionState.target, sessionState.user.uid, validPhone);
    return await issuePhoneVerificationCode(auth, {
      phoneNumber: validPhone,
      smsType: 'MULTI_FACTOR_ENROLLMENT',
      kind: 'mfa-enroll',
      applicationVerifier,
      explicitTenantId: explicitTenantId ?? sessionState.user.tenantId ?? null,
      uid: sessionState.user.uid,
      requirePhoneProvider: false,
    });
  }

  if (sessionState.kind !== 'signIn') {
    throw makeAuthError(
      'auth/invalid-multi-factor-session',
      'Phone MFA sign-in requires a MultiFactorSession from getMultiFactorResolver().session.',
    );
  }
  const enrollmentId = options.multiFactorHint?.uid ?? options.multiFactorUid;
  if (typeof enrollmentId !== 'string' || enrollmentId.trim().length === 0) {
    throw makeAuthError(
      'auth/missing-multi-factor-info',
      'A multiFactorHint or multiFactorUid is required to verify a phone second factor.',
    );
  }
  return await startPhoneMfaSignInVerification(auth, {
    mfaPendingCredential: sessionState.mfaPendingCredential,
    enrollmentId,
    applicationVerifier,
    explicitTenantId,
  });
}

/**
 * Start a phone MFA sign-in verification directly from `(mfaPendingCredential, enrollmentId)`.
 * Used by both in-page `PhoneAuthProvider` and the SharedWorker host.
 */
export async function startPhoneMfaSignInVerification(
  auth: Auth,
  params: {
    mfaPendingCredential: string;
    enrollmentId: string;
    applicationVerifier?: ApplicationVerifier;
    explicitTenantId?: string | null;
  },
): Promise<string> {
  const target = targetOf(auth);
  const store = SandboxBackend.projectStoreOf(target.backend);
  const mfaState = getProjectMfaState(store);
  const challenge = mfaState.pendingChallenges.get(params.mfaPendingCredential);
  if (challenge === undefined) {
    throw makeAuthError(
      'auth/invalid-multi-factor-session',
      'The multi-factor pending credential is invalid or has already been used.',
    );
  }
  const nowMs = getClock(target.sandbox).now();
  if (nowMs > challenge.expiresAtMs) {
    mfaState.pendingChallenges.delete(params.mfaPendingCredential);
    throw makeAuthError('auth/code-expired', 'The multi-factor session has expired.');
  }
  const stored = store.usersByUid.get(challenge.uid);
  if (stored === undefined) {
    throw makeAuthError('auth/user-not-found', `No user found for uid ${challenge.uid}.`);
  }
  target.backend.assertSignInAllowed(stored.uid);
  const factor = getStoredPhoneFactors(stored).find((entry) => entry.uid === params.enrollmentId);
  if (factor === undefined) {
    throw makeAuthError(
      'auth/multi-factor-info-not-found',
      `No enrolled phone factor found for id '${params.enrollmentId}'.`,
    );
  }

  return await issuePhoneVerificationCode(auth, {
    phoneNumber: factor.phoneNumber,
    smsType: 'MULTI_FACTOR_SIGN_IN',
    kind: 'mfa-signIn',
    applicationVerifier: params.applicationVerifier,
    explicitTenantId: params.explicitTenantId ?? challenge.tenantId,
    uid: stored.uid,
    enrollmentId: factor.uid,
    mfaPendingCredential: params.mfaPendingCredential,
    requirePhoneProvider: false,
  });
}

/** Finalize Phone MFA enrollment on the backend given `(verificationId, verificationCode)`. */
export async function finalizePhoneMfaEnrollmentOnBackend(args: {
  user: User;
  target: SandboxTarget;
  verificationId: string;
  verificationCode: string;
  displayName?: string | null;
}): Promise<void> {
  const { user, target, verificationId, verificationCode, displayName } = args;
  assertPhoneMfaEnrollmentEligible(target, user.uid);
  const authHandle = authHandleForTarget(target);
  const entry = verifyPhoneVerificationCode(authHandle, {
    verificationId,
    verificationCode,
    tenantId: user.tenantId ?? target.backend.getTenantId(),
    allowedKinds: ['mfa-enroll', 'any'],
    requirePhoneProvider: false,
  });
  if (entry === null) {
    throw makeAuthError(
      'auth/invalid-verification-id',
      'The verification ID used to create the phone auth credential is invalid.',
    );
  }
  if (entry.uid !== undefined && entry.uid !== user.uid) {
    throw makeAuthError(
      'auth/invalid-multi-factor-session',
      'The phone verification session does not belong to this user.',
    );
  }

  assertPhoneMfaEnrollmentEligible(target, user.uid, entry.phoneNumber);
  const store = SandboxBackend.projectStoreOf(target.backend);
  const stored = store.usersByUid.get(user.uid)!;
  const nowMs = getClock(target.sandbox).now();

  addStoredMfaFactor(stored, {
    uid: `phone-${randomUuid()}`,
    displayName: displayName ?? null,
    enrollmentTime: new Date(nowMs).toUTCString(),
    factorId: FactorId.PHONE,
    phoneNumber: entry.phoneNumber,
  });

  revokeTokensAt(store, user.uid, nowMs);
  target.backend.recordAuthentication(user.uid, user);
  const claims = SandboxBackend.getEffectiveClaims(target.backend, user.uid);
  target.backend.getIdTokenResultFor(user.uid, claims, true, user.tenantId, user);
}

/** Complete a pending Phone MFA sign-in or reauthentication challenge on the backend. */
export async function resolvePhoneMfaChallengeOnBackend(args: {
  auth: Auth;
  mfaPendingCredential: string;
  verificationId: string;
  verificationCode: string;
}): Promise<{
  uid: string;
  tenantId: string | null;
  operationType: 'signIn' | 'reauthenticate' | 'link';
  signInProvider: string;
  providerId: string | null;
  user?: User;
}> {
  const { auth, mfaPendingCredential, verificationId, verificationCode } = args;
  const target = targetOf(auth);
  const store = SandboxBackend.projectStoreOf(target.backend);
  const mfaState = getProjectMfaState(store);
  const challenge = mfaState.pendingChallenges.get(mfaPendingCredential);
  if (challenge === undefined) {
    throw makeAuthError(
      'auth/invalid-multi-factor-session',
      'The multi-factor pending credential is invalid or has already been used.',
    );
  }
  const nowMs = getClock(target.sandbox).now();
  if (nowMs > challenge.expiresAtMs) {
    mfaState.pendingChallenges.delete(mfaPendingCredential);
    throw makeAuthError('auth/code-expired', 'The multi-factor session has expired.');
  }
  const stored = store.usersByUid.get(challenge.uid);
  if (stored === undefined) {
    throw makeAuthError('auth/user-not-found', `No user found for uid ${challenge.uid}.`);
  }
  if (stored.disabled) {
    throw makeAuthError(
      'auth/user-disabled',
      'The user account has been disabled by an administrator.',
    );
  }
  target.backend.assertSignInAllowed(stored.uid);

  const entry = verifyPhoneVerificationCode(auth, {
    verificationId,
    verificationCode,
    tenantId: challenge.tenantId,
    allowedKinds: ['mfa-signIn', 'any'],
    requirePhoneProvider: false,
  });
  if (entry === null) {
    throw makeAuthError(
      'auth/invalid-verification-id',
      'The verification ID used to create the phone auth credential is invalid.',
    );
  }
  if (
    entry.mfaPendingCredential !== undefined &&
    entry.mfaPendingCredential !== mfaPendingCredential
  ) {
    throw makeAuthError(
      'auth/invalid-multi-factor-session',
      'The phone verification session does not match this multi-factor challenge.',
    );
  }
  const matchingFactor = getStoredPhoneFactors(stored).find(
    (factor) =>
      factor.phoneNumber === entry.phoneNumber &&
      (entry.enrollmentId === undefined || factor.uid === entry.enrollmentId),
  );
  if (matchingFactor === undefined) {
    throw makeAuthError(
      'auth/multi-factor-info-not-found',
      'No matching enrolled phone second factor found for this verification session.',
    );
  }

  mfaState.pendingChallenges.delete(mfaPendingCredential);
  setSessionSecondFactor(target.backend, stored.uid, FactorId.PHONE);
  return {
    uid: stored.uid,
    tenantId: challenge.tenantId,
    operationType: challenge.operationType,
    signInProvider: challenge.signInProvider,
    providerId: challenge.providerId,
    user: challenge.user,
  };
}
