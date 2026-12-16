/**
 * Per-project MFA enrollment records, pending TOTP secrets, pending sign-in
 * challenges, and active session second-factor tracking.
 *
 * Keyed via WeakMaps onto `StoredUser`, `AuthProjectStore`, and `SandboxBackend`
 * so `sandbox-backend.ts` and `project-store.ts` stay slim and account deletes,
 * clears, or sandbox resets drop stale MFA state automatically.
 */

import { getClock } from '../sandbox/clock.js';
import { randomUuid } from '../sandbox/internal/random-uuid.js';
import { makeAuthError } from './auth-errors.js';
import type { OperationType } from './enums.js';
import { FactorId } from './factor-id.js';
import { SandboxBackend } from './sandbox-backend.js';
import type { StoredUser } from './sandbox-backend-types.js';
import type { AuthProjectStore } from './sandbox/project-store.js';
import { targetOf, type SandboxTarget } from './target.js';
import type { Auth, User } from './types.js';
import type { MultiFactorError, MultiFactorInfo, PhoneMultiFactorInfo } from './types-mfa.js';

export interface StoredTotpFactor {
  readonly uid: string;
  readonly displayName: string | null;
  readonly enrollmentTime: string;
  readonly factorId: typeof FactorId.TOTP;
  readonly secretKey: string;
  readonly hashingAlgorithm: string;
  readonly codeLength: number;
  readonly codeIntervalSeconds: number;
}

export interface StoredPhoneFactor {
  readonly uid: string;
  readonly displayName: string | null;
  readonly enrollmentTime: string;
  readonly factorId: typeof FactorId.PHONE;
  readonly phoneNumber: string;
}

export type StoredMfaFactor = StoredTotpFactor | StoredPhoneFactor;

interface PendingTotpEnrollment {
  readonly sessionInfo: string;
  readonly uid: string;
  readonly secretKey: string;
  readonly hashingAlgorithm: string;
  readonly codeLength: number;
  readonly codeIntervalSeconds: number;
  readonly expiresAtMs: number;
}

interface PendingMfaChallenge {
  readonly mfaPendingCredential: string;
  readonly uid: string;
  readonly tenantId: string | null;
  readonly operationType: (typeof OperationType)[keyof typeof OperationType];
  readonly signInProvider: string;
  readonly providerId: string | null;
  readonly hints: MultiFactorInfo[];
  readonly expiresAtMs: number;
  readonly user?: User;
}

export const MAX_MFA_FACTORS = 5;
export const TOTP_ENROLLMENT_TTL_MS = 15 * 60 * 1000;
const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;

interface ProjectMfaState {
  readonly pendingEnrollments: Map<string, PendingTotpEnrollment>;
  readonly pendingChallenges: Map<string, PendingMfaChallenge>;
}

const enrolledFactorsByStored = new WeakMap<StoredUser, StoredMfaFactor[]>();
const projectMfaStates = new WeakMap<AuthProjectStore, ProjectMfaState>();
const sessionSecondFactorByBackend = new WeakMap<SandboxBackend, Map<string, string>>();
const appNamesByBackend = new WeakMap<SandboxBackend, string>();
const authHandlesByBackend = new WeakMap<SandboxBackend, Auth>();

export function recordBackendAuthHandle(backend: SandboxBackend, auth: Auth): void {
  authHandlesByBackend.set(backend, auth);
}

export function readBackendAuthHandle(backend: SandboxBackend): Auth | undefined {
  return authHandlesByBackend.get(backend);
}

export function recordBackendAppName(backend: SandboxBackend, appName: string): void {
  if (typeof appName === 'string' && appName.length > 0) {
    appNamesByBackend.set(backend, appName);
  }
}

export function readBackendAppName(backend: SandboxBackend): string {
  return appNamesByBackend.get(backend) ?? '[DEFAULT]';
}

export function getProjectMfaState(store: AuthProjectStore): ProjectMfaState {
  let state = projectMfaStates.get(store);
  if (state === undefined) {
    state = {
      pendingEnrollments: new Map(),
      pendingChallenges: new Map(),
    };
    projectMfaStates.set(store, state);
  }
  return state;
}

export function getStoredMfaFactors(stored: StoredUser): StoredMfaFactor[] {
  return enrolledFactorsByStored.get(stored) ?? [];
}

export function getStoredTotpFactors(stored: StoredUser): StoredTotpFactor[] {
  return getStoredMfaFactors(stored).filter(
    (factor): factor is StoredTotpFactor => factor.factorId === FactorId.TOTP,
  );
}

export function getStoredPhoneFactors(stored: StoredUser): StoredPhoneFactor[] {
  return getStoredMfaFactors(stored).filter(
    (factor): factor is StoredPhoneFactor => factor.factorId === FactorId.PHONE,
  );
}

export function addStoredMfaFactor(stored: StoredUser, factor: StoredMfaFactor): void {
  const existing = enrolledFactorsByStored.get(stored);
  if (existing !== undefined) {
    existing.push(factor);
  } else {
    enrolledFactorsByStored.set(stored, [factor]);
  }
}

export function addStoredTotpFactor(stored: StoredUser, factor: StoredTotpFactor): void {
  addStoredMfaFactor(stored, factor);
}

export function removeStoredMfaFactor(stored: StoredUser, enrollmentId: string): boolean {
  const existing = enrolledFactorsByStored.get(stored);
  if (existing === undefined) return false;
  const idx = existing.findIndex((entry) => entry.uid === enrollmentId);
  if (idx === -1) return false;
  existing.splice(idx, 1);
  if (existing.length === 0) {
    enrolledFactorsByStored.delete(stored);
  }
  return true;
}

function toPublicMfaInfo(factor: StoredMfaFactor): MultiFactorInfo {
  if (factor.factorId === FactorId.PHONE) {
    const info: PhoneMultiFactorInfo = {
      uid: factor.uid,
      displayName: factor.displayName,
      enrollmentTime: factor.enrollmentTime,
      factorId: factor.factorId,
      phoneNumber: factor.phoneNumber,
    };
    return info;
  }
  return {
    uid: factor.uid,
    displayName: factor.displayName,
    enrollmentTime: factor.enrollmentTime,
    factorId: factor.factorId,
  };
}

export function getPublicEnrolledFactorsForUid(
  store: AuthProjectStore,
  uid: string,
): MultiFactorInfo[] {
  const stored = store.usersByUid.get(uid);
  if (stored === undefined) return [];
  return getStoredMfaFactors(stored).map(toPublicMfaInfo);
}

export function setSessionSecondFactor(
  backend: SandboxBackend,
  uid: string,
  factorId: string | null,
): void {
  let byUid = sessionSecondFactorByBackend.get(backend);
  if (factorId === null) {
    byUid?.delete(uid);
    return;
  }
  if (byUid === undefined) {
    byUid = new Map();
    sessionSecondFactorByBackend.set(backend, byUid);
  }
  byUid.set(uid, factorId);
}

export function readSessionSecondFactor(backend: SandboxBackend, uid: string): string | null {
  return sessionSecondFactorByBackend.get(backend)?.get(uid) ?? null;
}

export function clearSessionSecondFactor(backend: SandboxBackend, uid: string): void {
  sessionSecondFactorByBackend.get(backend)?.delete(uid);
}

export function createPendingMfaChallengeForTarget(args: {
  target: SandboxTarget;
  appName?: string;
  uid: string;
  tenantId: string | null;
  operationType: (typeof OperationType)[keyof typeof OperationType];
  signInProvider: string;
  providerId: string | null;
  user?: User;
}): MultiFactorError | null {
  const { target } = args;
  const store = SandboxBackend.projectStoreOf(target.backend);
  const stored = store.usersByUid.get(args.uid);
  if (stored === undefined) return null;
  const factors = getStoredMfaFactors(stored);
  if (factors.length === 0) return null;

  const hints = factors.map(toPublicMfaInfo);
  const mfaPendingCredential = `mfa-pending-${randomUuid()}`;
  const nowMs = getClock(target.sandbox).now();
  const state = getProjectMfaState(store);
  state.pendingChallenges.set(mfaPendingCredential, {
    mfaPendingCredential,
    uid: args.uid,
    tenantId: args.tenantId,
    operationType: args.operationType,
    signInProvider: args.signInProvider,
    providerId: args.providerId,
    hints,
    expiresAtMs: nowMs + MFA_CHALLENGE_TTL_MS,
    user: args.user,
  });

  const appName = args.appName ?? readBackendAppName(target.backend);
  return buildMfaRequiredError(appName, args.operationType, mfaPendingCredential, hints);
}

export function createPendingMfaChallenge(args: {
  auth: Auth;
  uid: string;
  tenantId: string | null;
  operationType: (typeof OperationType)[keyof typeof OperationType];
  signInProvider: string;
  providerId: string | null;
  user?: User;
}): MultiFactorError | null {
  return createPendingMfaChallengeForTarget({
    ...args,
    target: targetOf(args.auth),
    appName: args.auth.app?.name,
  });
}

export function buildMfaRequiredError(
  appName: string,
  operationType: (typeof OperationType)[keyof typeof OperationType],
  mfaPendingCredential: string,
  hints: readonly MultiFactorInfo[],
): MultiFactorError {
  const base = makeAuthError(
    'auth/multi-factor-auth-required',
    'Proof of ownership of a second factor is required to complete sign-in.',
  );
  const mfaInfo = hints.map((hint) => {
    if (hint.factorId === FactorId.PHONE) {
      return {
        mfaEnrollmentId: hint.uid,
        displayName: hint.displayName ?? null,
        enrolledAt: hint.enrollmentTime,
        factorId: hint.factorId,
        phoneInfo: (hint as PhoneMultiFactorInfo).phoneNumber,
      };
    }
    return {
      mfaEnrollmentId: hint.uid,
      displayName: hint.displayName ?? null,
      enrolledAt: hint.enrollmentTime,
      factorId: hint.factorId,
      totpInfo: {},
    };
  });
  const customData = {
    appName,
    operationType,
    _serverResponse: {
      mfaPendingCredential,
      mfaInfo,
    },
  };
  Object.defineProperty(base, 'customData', {
    value: customData,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return base as MultiFactorError;
}

export function assertNoPendingMfaChallengeForTarget(args: {
  target: SandboxTarget;
  appName?: string;
  uid: string;
  tenantId: string | null;
  operationType: (typeof OperationType)[keyof typeof OperationType];
  signInProvider: string;
  providerId: string | null;
  user?: User;
}): void {
  const err = createPendingMfaChallengeForTarget(args);
  if (err !== null) {
    SandboxBackend.stageBlockingSessionClaims(args.target.backend, args.uid, undefined);
    throw err;
  }
  clearSessionSecondFactor(args.target.backend, args.uid);
}

/**
 * Throws `MultiFactorError` (`auth/multi-factor-auth-required`) if the user has
 * enrolled MFA factors; otherwise clears any stale second-factor claim on the
 * backend so single-factor sign-ins do not inherit a prior session's second factor.
 */
export function assertNoPendingMfaChallenge(args: {
  auth: Auth;
  uid: string;
  tenantId: string | null;
  operationType: (typeof OperationType)[keyof typeof OperationType];
  signInProvider: string;
  providerId: string | null;
  user?: User;
}): void {
  assertNoPendingMfaChallengeForTarget({
    ...args,
    target: targetOf(args.auth),
    appName: args.auth.app?.name,
  });
}
