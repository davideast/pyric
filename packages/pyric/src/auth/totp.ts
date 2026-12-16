/**
 * TOTP MFA public classes (`TotpSecret`, `TotpMultiFactorGenerator`) and
 * internal session/assertion helpers for `pyric/auth`.
 */

import { getClock } from '../sandbox/clock.js';
import { randomUuid } from '../sandbox/internal/random-uuid.js';
import { makeAuthError } from './auth-errors.js';
import { FactorId } from './factor-id.js';
import {
  MAX_MFA_FACTORS,
  TOTP_ENROLLMENT_TTL_MS,
  getProjectMfaState,
  getStoredTotpFactors,
  readBackendAppName,
} from './mfa-store.js';
import { SandboxBackend } from './sandbox-backend.js';
import { targetOf, type SandboxTarget } from './target.js';
import { generateBase32Secret } from './totp-crypto.js';
import type { User } from './types.js';
import type { MultiFactorSession, TotpMultiFactorAssertion } from './types-mfa.js';

interface EnrollSessionState {
  readonly kind: 'enroll';
  readonly user: User;
  readonly target: SandboxTarget;
}

interface SignInSessionState {
  readonly kind: 'signIn';
  readonly mfaPendingCredential: string;
}

export type MfaSessionState = EnrollSessionState | SignInSessionState;

export type TotpAssertionPayload =
  | {
      readonly kind: 'enroll';
      readonly secret: TotpSecret;
      readonly oneTimePassword: string;
    }
  | {
      readonly kind: 'signIn';
      readonly enrollmentId: string;
      readonly oneTimePassword: string;
    };

export interface TotpSecretInit {
  readonly secretKey: string;
  readonly hashingAlgorithm: string;
  readonly codeLength: number;
  readonly codeIntervalSeconds: number;
  readonly enrollmentCompletionDeadline: string;
  readonly sessionInfo: string;
  readonly defaultAccountName: string;
  readonly defaultIssuer: string;
}

const sessionStates = new WeakMap<MultiFactorSession, MfaSessionState>();
const totpSecretMetadata = new WeakMap<
  TotpSecret,
  { readonly sessionInfo: string; readonly defaultAccountName: string; readonly defaultIssuer: string }
>();
const totpAssertions = new WeakMap<TotpMultiFactorAssertion, TotpAssertionPayload>();

export function createEnrollMfaSession(user: User, target: SandboxTarget): MultiFactorSession {
  const session: MultiFactorSession = {};
  sessionStates.set(session, { kind: 'enroll', user, target });
  return session;
}

export function createSignInMfaSession(mfaPendingCredential: string): MultiFactorSession {
  const session: MultiFactorSession = {};
  sessionStates.set(session, { kind: 'signIn', mfaPendingCredential });
  return session;
}

export function readMfaSessionState(session: MultiFactorSession): MfaSessionState | undefined {
  return sessionStates.get(session);
}

export function readTotpSecretSessionInfo(secret: TotpSecret): string | undefined {
  return totpSecretMetadata.get(secret)?.sessionInfo;
}

export function readTotpAssertionPayload(
  assertion: unknown,
): TotpAssertionPayload | undefined {
  if (typeof assertion !== 'object' || assertion === null) return undefined;
  return totpAssertions.get(assertion as TotpMultiFactorAssertion);
}

export function createTotpSecretFromInit(init: TotpSecretInit): TotpSecret {
  return TotpSecret._fromInit(init);
}

/**
 * Stores the shared secret key and TOTP parameters generated during MFA
 * enrollment (`@firebase/auth` parity).
 */
export class TotpSecret {
  readonly secretKey: string;
  readonly hashingAlgorithm: string;
  readonly codeLength: number;
  readonly codeIntervalSeconds: number;
  readonly enrollmentCompletionDeadline: string;

  private constructor(init: TotpSecretInit) {
    this.secretKey = init.secretKey;
    this.hashingAlgorithm = init.hashingAlgorithm;
    this.codeLength = init.codeLength;
    this.codeIntervalSeconds = init.codeIntervalSeconds;
    this.enrollmentCompletionDeadline = init.enrollmentCompletionDeadline;
    totpSecretMetadata.set(this, {
      sessionInfo: init.sessionInfo,
      defaultAccountName: init.defaultAccountName,
      defaultIssuer: init.defaultIssuer,
    });
  }

  /** @internal */
  static _fromInit(init: TotpSecretInit): TotpSecret {
    return new TotpSecret(init);
  }

  /**
   * Returns an `otpauth://totp/...` URI compatible with authenticator apps.
   */
  generateQrCodeUrl(accountName?: string, issuer?: string): string {
    const meta = totpSecretMetadata.get(this);
    const resolvedAccount =
      typeof accountName === 'string' && accountName.length > 0
        ? accountName
        : (meta?.defaultAccountName || 'unknownuser');
    const resolvedIssuer =
      typeof issuer === 'string' && issuer.length > 0
        ? issuer
        : (meta?.defaultIssuer || '[DEFAULT]');
    return `otpauth://totp/${resolvedIssuer}:${resolvedAccount}?secret=${this.secretKey}&issuer=${resolvedIssuer}&algorithm=${this.hashingAlgorithm}&digits=${this.codeLength}`;
  }
}

/** Assert enrollment eligibility and return `{ store, stored, nowMs }` for TOTP secret generation. */
export function startTotpEnrollmentOnBackend(
  user: User,
  target: SandboxTarget,
  defaultIssuer = '[DEFAULT]',
): TotpSecretInit {
  const store = SandboxBackend.projectStoreOf(target.backend);
  const stored = store.usersByUid.get(user.uid);
  if (stored === undefined) {
    throw makeAuthError('auth/user-not-found', `No user found for uid ${user.uid}.`);
  }
  if (stored.disabled) {
    throw makeAuthError('auth/user-disabled', 'The user account has been disabled by an administrator.');
  }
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
  if (getStoredTotpFactors(stored).length >= MAX_MFA_FACTORS) {
    throw makeAuthError(
      'auth/maximum-second-factor-count-exceeded',
      'The maximum allowed number of second factors on a user has been exceeded.',
    );
  }

  const nowMs = getClock(target.sandbox).now();
  const expiresAtMs = nowMs + TOTP_ENROLLMENT_TTL_MS;
  const sessionInfo = `totp-session-${randomUuid()}`;
  const secretKey = generateBase32Secret(20);
  const hashingAlgorithm = 'SHA1';
  const codeLength = 6;
  const codeIntervalSeconds = 30;
  const enrollmentCompletionDeadline = new Date(expiresAtMs).toUTCString();

  getProjectMfaState(store).pendingEnrollments.set(sessionInfo, {
    sessionInfo,
    uid: user.uid,
    secretKey,
    hashingAlgorithm,
    codeLength,
    codeIntervalSeconds,
    expiresAtMs,
  });

  return {
    secretKey,
    hashingAlgorithm,
    codeLength,
    codeIntervalSeconds,
    enrollmentCompletionDeadline,
    sessionInfo,
    defaultAccountName: stored.email ?? user.email ?? 'unknownuser',
    defaultIssuer,
  };
}

/**
 * Provider for generating TOTP secrets and `TotpMultiFactorAssertion` objects
 * (`@firebase/auth` parity).
 */
export class TotpMultiFactorGenerator {
  static readonly FACTOR_ID = FactorId.TOTP;

  static async generateSecret(session: MultiFactorSession): Promise<TotpSecret> {
    const state = sessionStates.get(session);
    if (state === undefined || state.kind !== 'enroll') {
      throw makeAuthError(
        'auth/invalid-multi-factor-session',
        'TotpMultiFactorGenerator.generateSecret: a valid enrollment MultiFactorSession is required.',
      );
    }
    const { user, target } = state;
    // Refresh token validity check so revoked/disabled sessions fail consistently.
    await user.getIdToken();
    const init = startTotpEnrollmentOnBackend(user, target, readBackendAppName(target.backend));
    return TotpSecret._fromInit(init);
  }

  static assertionForEnrollment(
    secret: TotpSecret,
    oneTimePassword: string,
  ): TotpMultiFactorAssertion {
    if (!(secret instanceof TotpSecret)) {
      throw makeAuthError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForEnrollment: secret must be a TotpSecret instance.',
      );
    }
    if (typeof oneTimePassword !== 'string') {
      throw makeAuthError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForEnrollment: oneTimePassword must be a string.',
      );
    }
    const assertion: TotpMultiFactorAssertion = { factorId: FactorId.TOTP };
    totpAssertions.set(assertion, { kind: 'enroll', secret, oneTimePassword });
    return assertion;
  }

  static assertionForSignIn(
    enrollmentId: string,
    oneTimePassword: string,
  ): TotpMultiFactorAssertion {
    if (typeof enrollmentId !== 'string' || enrollmentId.trim().length === 0) {
      throw makeAuthError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForSignIn: enrollmentId must be a non-empty string.',
      );
    }
    if (typeof oneTimePassword !== 'string') {
      throw makeAuthError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForSignIn: oneTimePassword must be a string.',
      );
    }
    const assertion: TotpMultiFactorAssertion = { factorId: FactorId.TOTP };
    totpAssertions.set(assertion, { kind: 'signIn', enrollmentId, oneTimePassword });
    return assertion;
  }
}
