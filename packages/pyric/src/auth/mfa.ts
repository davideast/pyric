/**
 * Public MFA entry points (`multiFactor`, `getMultiFactorResolver`) and backend
 * enrollment/unenrollment/resolution helpers for `pyric/auth`.
 */

import { getClock } from '../sandbox/clock.js';
import { randomUuid } from '../sandbox/internal/random-uuid.js';
import { userInternal } from './action-codes.js';
import type { StoredUser } from './sandbox-backend-types.js';
import { USER_INTERNAL } from './types.js';
import { makeAuthError } from './auth-errors.js';
import { FactorId } from './factor-id.js';
import {
  MAX_MFA_FACTORS,
  addStoredTotpFactor,
  getProjectMfaState,
  getPublicEnrolledFactorsForUid,
  getStoredMfaFactors,
  getStoredTotpFactors,
  removeStoredMfaFactor,
  setSessionSecondFactor,
} from './mfa-store.js';
import { readPhoneAssertionPayload } from './phone-mfa.js';
import {
  finalizePhoneMfaEnrollmentOnBackend,
  resolvePhoneMfaChallengeOnBackend,
} from './sandbox/phone-mfa-verification.js';
import { SandboxBackend } from './sandbox-backend.js';
import { revokeTokensAt } from './sandbox/project-store.js';
import { targetOf, type SandboxTarget } from './target.js';
import {
  createEnrollMfaSession,
  createSignInMfaSession,
  readMfaSessionState,
  readTotpAssertionPayload,
  readTotpSecretSessionInfo,
} from './totp.js';
import { verifyTotpCode } from './totp-crypto.js';
import type { Auth, User, UserCredential } from './types.js';
import type {
  MultiFactorAssertion,
  MultiFactorError,
  MultiFactorInfo,
  MultiFactorResolver,
  MultiFactorSession,
  MultiFactorUser,
} from './types-mfa.js';

const multiFactorUserCache = new WeakMap<User, MultiFactorUser>();

function ensureValidMfaOtp(code: string): void {
  if (typeof code !== 'string' || code.trim().length === 0) {
    throw makeAuthError('auth/missing-verification-code', 'The verification code is missing.');
  }
}

function requireActiveStoredUser(target: SandboxTarget, uid: string) {
  const store = SandboxBackend.projectStoreOf(target.backend);
  const stored = store.usersByUid.get(uid);
  if (stored === undefined) {
    throw makeAuthError('auth/user-not-found', `No user found for uid ${uid}.`);
  }
  if (stored.disabled) {
    throw makeAuthError('auth/user-disabled', 'The user account has been disabled by an administrator.');
  }
  return { store, stored };
}

/** Finalize TOTP enrollment on the backend given `(sessionInfo, verificationCode)`. */
export async function finalizeTotpEnrollmentOnBackend(args: {
  user: User;
  target: SandboxTarget;
  sessionInfo: string;
  verificationCode: string;
  displayName?: string | null;
}): Promise<void> {
  const { user, target, sessionInfo, verificationCode, displayName } = args;
  ensureValidMfaOtp(verificationCode);
  const { store, stored } = requireActiveStoredUser(target, user.uid);
  if (stored.isAnonymous) {
    throw makeAuthError('auth/operation-not-allowed', 'Anonymous users cannot enroll in multi-factor authentication.');
  }
  if (stored.email !== null && !stored.emailVerified) {
    throw makeAuthError(
      'auth/unverified-email',
      'Email must be verified before enrolling in multi-factor authentication.',
    );
  }
  target.backend.assertRecentLogin(user.uid);
  if (getStoredMfaFactors(stored).length >= MAX_MFA_FACTORS) {
    throw makeAuthError(
      'auth/maximum-second-factor-count-exceeded',
      'The maximum allowed number of second factors on a user has been exceeded.',
    );
  }

  const mfaState = getProjectMfaState(store);
  const pending = mfaState.pendingEnrollments.get(sessionInfo);
  if (pending === undefined || pending.uid !== user.uid) {
    throw makeAuthError('auth/invalid-multi-factor-session', 'The TOTP enrollment session is invalid.');
  }
  const nowMs = getClock(target.sandbox).now();
  if (nowMs > pending.expiresAtMs) {
    mfaState.pendingEnrollments.delete(sessionInfo);
    throw makeAuthError('auth/code-expired', 'The TOTP enrollment session has expired.');
  }

  const valid = await verifyTotpCode(pending.secretKey, verificationCode, nowMs, {
    periodSec: pending.codeIntervalSeconds,
    digits: pending.codeLength,
  });
  if (!valid) {
    throw makeAuthError('auth/invalid-verification-code', 'The verification code is invalid.');
  }

  mfaState.pendingEnrollments.delete(sessionInfo);
  addStoredTotpFactor(stored, {
    uid: `totp-${randomUuid()}`,
    displayName: displayName ?? null,
    enrollmentTime: new Date(nowMs).toUTCString(),
    factorId: FactorId.TOTP,
    secretKey: pending.secretKey,
    hashingAlgorithm: pending.hashingAlgorithm,
    codeLength: pending.codeLength,
    codeIntervalSeconds: pending.codeIntervalSeconds,
  });

  // Revoke older sessions on other clients while keeping the enrolling session active.
  revokeTokensAt(store, user.uid, nowMs);
  target.backend.recordAuthentication(user.uid, user);
  const claims = SandboxBackend.getEffectiveClaims(target.backend, user.uid);
  target.backend.getIdTokenResultFor(user.uid, claims, true, user.tenantId, user);
}

/** Withdraw an enrolled second factor on the backend. */
export function unenrollMfaFactorOnBackend(args: {
  user: User;
  target: SandboxTarget;
  enrollmentId: string;
}): void {
  const { user, target, enrollmentId } = args;
  if (typeof enrollmentId !== 'string' || enrollmentId.trim().length === 0) {
    throw makeAuthError('auth/missing-multi-factor-info', 'A multi-factor enrollment ID is required.');
  }
  const { stored } = requireActiveStoredUser(target, user.uid);
  target.backend.assertRecentLogin(user.uid);
  const removed = removeStoredMfaFactor(stored, enrollmentId);
  if (!removed) {
    throw makeAuthError(
      'auth/multi-factor-info-not-found',
      `No enrolled multi-factor record found for id '${enrollmentId}'.`,
    );
  }
}

/** Complete a pending MFA sign-in or reauthentication challenge on the backend. */
export async function resolveTotpMfaChallengeOnBackend(args: {
  auth: Auth;
  mfaPendingCredential: string;
  enrollmentId: string;
  verificationCode: string;
}): Promise<{
  uid: string;
  tenantId: string | null;
  operationType: 'signIn' | 'reauthenticate' | 'link';
  signInProvider: string;
  providerId: string | null;
  user?: User;
}> {
  const { auth, mfaPendingCredential, enrollmentId, verificationCode } = args;
  ensureValidMfaOtp(verificationCode);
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
  const { stored } = requireActiveStoredUser(target, challenge.uid);
  target.backend.assertSignInAllowed(stored.uid);
  const factor = getStoredTotpFactors(stored).find((entry) => entry.uid === enrollmentId);
  if (factor === undefined) {
    throw makeAuthError(
      'auth/multi-factor-info-not-found',
      `No enrolled TOTP factor found for id '${enrollmentId}'.`,
    );
  }

  const valid = await verifyTotpCode(factor.secretKey, verificationCode, nowMs, {
    periodSec: factor.codeIntervalSeconds,
    digits: factor.codeLength,
  });
  if (!valid) {
    throw makeAuthError('auth/invalid-verification-code', 'The verification code is invalid.');
  }

  mfaState.pendingChallenges.delete(mfaPendingCredential);
  setSessionSecondFactor(target.backend, stored.uid, FactorId.TOTP);
  return {
    uid: stored.uid,
    tenantId: challenge.tenantId,
    operationType: challenge.operationType,
    signInProvider: challenge.signInProvider,
    providerId: challenge.providerId,
    user: challenge.user,
  };
}

/** Return the `MultiFactorUser` controller bound to `user` (`@firebase/auth` parity). */
export function multiFactor(user: User): MultiFactorUser {
  const internal = userInternal(user, 'multiFactor');
  const existing = multiFactorUserCache.get(user);
  if (existing !== undefined) {
    return existing;
  }
  const target = internal.target;
  const store = SandboxBackend.projectStoreOf(target.backend);

  const mfUser: MultiFactorUser = {
    get enrolledFactors(): MultiFactorInfo[] {
      return getPublicEnrolledFactorsForUid(store, user.uid);
    },
    async getSession(): Promise<MultiFactorSession> {
      await user.getIdToken();
      requireActiveStoredUser(target, user.uid);
      return createEnrollMfaSession(user, target);
    },
    async enroll(assertion: MultiFactorAssertion, displayName?: string | null): Promise<void> {
      if (assertion?.factorId === FactorId.PHONE) {
        const phonePayload = readPhoneAssertionPayload(assertion);
        if (phonePayload === undefined) {
          throw makeAuthError(
            'auth/argument-error',
            'multiFactor.enroll: a PhoneMultiFactorGenerator.assertion(...) assertion is required.',
          );
        }
        await user.getIdToken();
        await finalizePhoneMfaEnrollmentOnBackend({
          user,
          target,
          verificationId: phonePayload.verificationId ?? '',
          verificationCode: phonePayload.verificationCode ?? '',
          displayName,
        });
        await internal.reload();
        return;
      }
      const payload = readTotpAssertionPayload(assertion);
      if (payload === undefined || payload.kind !== 'enroll' || assertion.factorId !== FactorId.TOTP) {
        throw makeAuthError(
          'auth/argument-error',
          'multiFactor.enroll: a valid MultiFactorAssertion is required.',
        );
      }
      const sessionInfo = readTotpSecretSessionInfo(payload.secret);
      if (sessionInfo === undefined) {
        throw makeAuthError('auth/invalid-multi-factor-session', 'The TOTP secret session is invalid.');
      }
      await user.getIdToken();
      await finalizeTotpEnrollmentOnBackend({
        user,
        target,
        sessionInfo,
        verificationCode: payload.oneTimePassword,
        displayName,
      });
      await internal.reload();
    },
    async unenroll(option: MultiFactorInfo | string): Promise<void> {
      const enrollmentId = typeof option === 'string' ? option : option?.uid;
      await user.getIdToken();
      unenrollMfaFactorOnBackend({ user, target, enrollmentId });
      await internal.reload();
    },
  };

  multiFactorUserCache.set(user, mfUser);
  return mfUser;
}

/**
 * Provide a `MultiFactorResolver` to finish signing in or reauthenticating after
 * catching `auth/multi-factor-auth-required` (`@firebase/auth` parity).
 */
export function getMultiFactorResolver(auth: Auth, error: MultiFactorError): MultiFactorResolver {
  const target = targetOf(auth);
  const rawCustomData = (error as { customData?: Record<string, unknown> } | null)?.customData;
  const operationType = rawCustomData?.operationType;
  const serverResponse = rawCustomData?._serverResponse as
    | {
        mfaPendingCredential?: string;
        mfaInfo?: Array<{
          mfaEnrollmentId: string;
          displayName?: string | null;
          enrolledAt: string;
          factorId: string;
          phoneInfo?: string;
        }>;
      }
    | undefined;
  const mfaPendingCredential = serverResponse?.mfaPendingCredential;
  if (
    typeof operationType !== 'string' ||
    typeof mfaPendingCredential !== 'string' ||
    mfaPendingCredential.length === 0
  ) {
    throw makeAuthError(
      'auth/argument-error',
      'getMultiFactorResolver: error must be a MultiFactorError raised by a sign-in or reauthentication operation.',
    );
  }

  const hints: MultiFactorInfo[] = (serverResponse?.mfaInfo ?? []).map((entry) => ({
    uid: entry.mfaEnrollmentId,
    displayName: entry.displayName ?? null,
    enrollmentTime: entry.enrolledAt,
    factorId: entry.factorId as (typeof FactorId)[keyof typeof FactorId],
    ...(entry.factorId === FactorId.PHONE && typeof entry.phoneInfo === 'string'
      ? { phoneNumber: entry.phoneInfo }
      : {}),
  }));
  const session = createSignInMfaSession(mfaPendingCredential);

  return {
    hints,
    session,
    async resolveSignIn(assertion: MultiFactorAssertion): Promise<UserCredential> {
      const sessionState = readMfaSessionState(session);
      if (sessionState?.kind !== 'signIn') {
        throw makeAuthError('auth/invalid-multi-factor-session', 'Invalid multi-factor sign-in session.');
      }
      let resolved: Awaited<ReturnType<typeof resolveTotpMfaChallengeOnBackend>>;
      if (assertion?.factorId === FactorId.PHONE) {
        const phonePayload = readPhoneAssertionPayload(assertion);
        if (phonePayload === undefined) {
          throw makeAuthError(
            'auth/argument-error',
            'MultiFactorResolver.resolveSignIn: a PhoneMultiFactorGenerator.assertion(...) assertion is required.',
          );
        }
        resolved = await resolvePhoneMfaChallengeOnBackend({
          auth,
          mfaPendingCredential: sessionState.mfaPendingCredential,
          verificationId: phonePayload.verificationId ?? '',
          verificationCode: phonePayload.verificationCode ?? '',
        });
      } else {
        const payload = readTotpAssertionPayload(assertion);
        if (payload === undefined || payload.kind !== 'signIn' || assertion.factorId !== FactorId.TOTP) {
          throw makeAuthError(
            'auth/argument-error',
            'MultiFactorResolver.resolveSignIn: a valid MultiFactorAssertion is required.',
          );
        }
        resolved = await resolveTotpMfaChallengeOnBackend({
          auth,
          mfaPendingCredential: sessionState.mfaPendingCredential,
          enrollmentId: payload.enrollmentId,
          verificationCode: payload.oneTimePassword,
        });
      }
      const stored = target.backend.findByUid(resolved.uid);
      if (stored === undefined) {
        throw makeAuthError('auth/user-not-found', `No user found for uid ${resolved.uid}.`);
      }
      const user = target.backend.buildUserFromStored(stored);
      if (resolved.operationType === 'reauthenticate') {
        const reauthUser = resolved.user ?? user;
        SandboxBackend.recordReauthentication(target.backend, resolved.uid, resolved.signInProvider, reauthUser);
        if (user !== reauthUser) {
          target.backend.recordAuthentication(resolved.uid, user);
        }
        const claims = SandboxBackend.getEffectiveClaims(target.backend, resolved.uid);
        target.backend.getIdTokenResultFor(resolved.uid, claims, true, reauthUser.tenantId, reauthUser);
        return {
          user,
          providerId: resolved.providerId,
          operationType: 'reauthenticate',
          _additionalUserInfo: {
            isNewUser: false,
            profile: {},
            providerId: resolved.signInProvider,
          },
        };
      }
      await target.backend.transitionCurrentUser(user, resolved.signInProvider);
      return {
        user,
        providerId: resolved.providerId,
        operationType: 'signIn',
        _additionalUserInfo: {
          isNewUser: false,
          profile: {},
          providerId: resolved.signInProvider,
        },
      };
    },
  };
}

/** Helper to read enrolled factors in public `MultiFactorInfo` format for a uid. */
export function enrolledFactorsForUser(auth: Auth, uid: string): MultiFactorInfo[] {
  const store = SandboxBackend.projectStoreOf(targetOf(auth).backend);
  return getPublicEnrolledFactorsForUid(store, uid);
}

/** Read enrolled MFA factors directly from a sandbox `User` handle (host-only). */
export function mfaInfoForUser(user: User): MultiFactorInfo[] {
  const internal = (user as { [USER_INTERNAL]?: { target?: SandboxTarget } })[USER_INTERNAL];
  if (internal?.target === undefined) return [];
  const store = SandboxBackend.projectStoreOf(internal.target.backend);
  return getPublicEnrolledFactorsForUid(store, user.uid);
}

/** Verify email/password credentials without mutating session or login timestamps (host-only). */
export function verifyPasswordIdentity(
  auth: Auth,
  email: string,
  password: string,
  tenantId: string | null,
): StoredUser {
  const { backend } = targetOf(auth);
  backend.assertProviderEnabled('password');
  return backend.validatePassword(email, password, tenantId);
}

/** Look up a stored user by email in `tenantId` (host-only). */
export function findUserByEmailForAuth(
  auth: Auth,
  email: string,
  tenantId: string | null,
): StoredUser | undefined {
  return targetOf(auth).backend.findByEmail(email, tenantId);
}

/** Look up a stored user by uid (host-only). */
export function findUserByUidForAuth(auth: Auth, uid: string): StoredUser | undefined {
  return targetOf(auth).backend.findByUid(uid);
}

/** Look up a stored user by E.164 phone number in `tenantId` (host-only). */
export function findUserByPhoneForAuth(
  auth: Auth,
  phoneNumber: string,
  tenantId: string | null,
): StoredUser | undefined {
  const store = SandboxBackend.projectStoreOf(targetOf(auth).backend);
  const normalizedTenant = typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : null;
  for (const candidate of store.usersByUid.values()) {
    const candidateTenant =
      typeof candidate.tenantId === 'string' && candidate.tenantId.length > 0
        ? candidate.tenantId
        : null;
    if (candidateTenant === normalizedTenant && candidate.phoneNumber === phoneNumber) {
      return candidate;
    }
  }
  return undefined;
}

/** Assert a stored user is allowed to sign in (not disabled) (host-only). */
export function assertSignInAllowedForUid(auth: Auth, uid: string): void {
  targetOf(auth).backend.assertSignInAllowed(uid);
}
