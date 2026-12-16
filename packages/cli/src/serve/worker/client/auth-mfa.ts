/**
 * Worker-client Auth TOTP MFA surface — mirrors `pyric/auth`'s `multiFactor`,
 * `getMultiFactorResolver`, `TotpMultiFactorGenerator`, and `TotpSecret` over
 * the SharedWorker port.
 */

import { FirebaseError } from 'pyric/app';
import {
  FactorId,
  type MultiFactorAssertion,
  type MultiFactorError,
  type MultiFactorInfo,
  type MultiFactorResolver,
  type MultiFactorSession,
  type MultiFactorUser,
  type TotpMultiFactorAssertion,
  type TotpMultiFactorInfo,
} from 'pyric/auth';
import type { SerializedTotpStartResponse, SerializedUser, SerializedUserCredential } from '../protocol.js';
import { hydrateCred, type ClientAuth, type ClientUser, type ClientUserCredential } from './auth.js';
import {
  attachHeldUserIdentity,
  readClientUserMfaInfo,
  requireUserPort,
  syncClientUserFromWire,
} from './auth-user-identity.js';
import { nextId, rpc } from './core.js';

interface WorkerEnrollSessionState {
  readonly kind: 'enroll';
  readonly user: ClientUser;
}

interface WorkerSignInSessionState {
  readonly kind: 'signIn';
  readonly mfaPendingCredential: string;
}

type WorkerTotpAssertionPayload =
  | { readonly kind: 'enroll'; readonly secret: TotpSecret; readonly oneTimePassword: string }
  | { readonly kind: 'signIn'; readonly enrollmentId: string; readonly oneTimePassword: string };

const workerSessions = new WeakMap<MultiFactorSession, WorkerEnrollSessionState | WorkerSignInSessionState>();
const secretSessionInfos = new WeakMap<TotpSecret, { sessionInfo: string; defaultAccountName: string; defaultIssuer: string }>();
const workerAssertions = new WeakMap<TotpMultiFactorAssertion, WorkerTotpAssertionPayload>();
const workerMultiFactorUsers = new WeakMap<ClientUser, MultiFactorUser>();

function authError(code: string, message: string): FirebaseError {
  return new FirebaseError(code, `Firebase: ${message} (${code}).`);
}

export class TotpSecret {
  readonly secretKey: string;
  readonly hashingAlgorithm: string;
  readonly codeLength: number;
  readonly codeIntervalSeconds: number;
  readonly enrollmentCompletionDeadline: string;

  private constructor(init: SerializedTotpStartResponse) {
    this.secretKey = init.secretKey;
    this.hashingAlgorithm = init.hashingAlgorithm;
    this.codeLength = init.codeLength;
    this.codeIntervalSeconds = init.codeIntervalSeconds;
    this.enrollmentCompletionDeadline = init.enrollmentCompletionDeadline;
    secretSessionInfos.set(this, {
      sessionInfo: init.sessionInfo,
      defaultAccountName: init.defaultAccountName,
      defaultIssuer: init.defaultIssuer,
    });
  }

  /** @internal */
  static _fromWorkerResponse(init: SerializedTotpStartResponse): TotpSecret {
    return new TotpSecret(init);
  }

  generateQrCodeUrl(accountName?: string, issuer?: string): string {
    const meta = secretSessionInfos.get(this);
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

export class TotpMultiFactorGenerator {
  static readonly FACTOR_ID = FactorId.TOTP;

  static async generateSecret(session: MultiFactorSession): Promise<TotpSecret> {
    const state = workerSessions.get(session);
    if (state === undefined || state.kind !== 'enroll') {
      throw authError(
        'auth/invalid-multi-factor-session',
        'TotpMultiFactorGenerator.generateSecret: a valid enrollment MultiFactorSession is required.',
      );
    }
    const port = requireUserPort(state.user, 'TotpMultiFactorGenerator.generateSecret');
    const response = (await rpc(
      port,
      attachHeldUserIdentity(state.user, {
        t: 'op',
        id: nextId(),
        method: 'auth.mfaStartTotpEnrollment',
      }),
    )) as SerializedTotpStartResponse;
    return TotpSecret._fromWorkerResponse(response);
  }

  static assertionForEnrollment(
    secret: TotpSecret,
    oneTimePassword: string,
  ): TotpMultiFactorAssertion {
    if (!(secret instanceof TotpSecret)) {
      throw authError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForEnrollment: secret must be a TotpSecret instance.',
      );
    }
    if (typeof oneTimePassword !== 'string') {
      throw authError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForEnrollment: oneTimePassword must be a string.',
      );
    }
    const assertion: TotpMultiFactorAssertion = { factorId: FactorId.TOTP };
    workerAssertions.set(assertion, { kind: 'enroll', secret, oneTimePassword });
    return assertion;
  }

  static assertionForSignIn(
    enrollmentId: string,
    oneTimePassword: string,
  ): TotpMultiFactorAssertion {
    if (typeof enrollmentId !== 'string' || enrollmentId.trim().length === 0) {
      throw authError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForSignIn: enrollmentId must be a non-empty string.',
      );
    }
    if (typeof oneTimePassword !== 'string') {
      throw authError(
        'auth/argument-error',
        'TotpMultiFactorGenerator.assertionForSignIn: oneTimePassword must be a string.',
      );
    }
    const assertion: TotpMultiFactorAssertion = { factorId: FactorId.TOTP };
    workerAssertions.set(assertion, { kind: 'signIn', enrollmentId, oneTimePassword });
    return assertion;
  }
}

export function multiFactor(user: ClientUser): MultiFactorUser {
  const port = requireUserPort(user, 'multiFactor');
  const existing = workerMultiFactorUsers.get(user);
  if (existing !== undefined) {
    return existing;
  }

  const mfUser: MultiFactorUser = {
    get enrolledFactors(): TotpMultiFactorInfo[] {
      return readClientUserMfaInfo(user).map((entry) => ({
        uid: entry.uid,
        displayName: entry.displayName,
        enrollmentTime: entry.enrollmentTime,
        factorId: entry.factorId,
      }));
    },
    async getSession(): Promise<MultiFactorSession> {
      await rpc(
        port,
        attachHeldUserIdentity(user, {
          t: 'op',
          id: nextId(),
          method: 'auth.mfaGetSession',
        }),
      );
      const session: MultiFactorSession = {};
      workerSessions.set(session, { kind: 'enroll', user });
      return session;
    },
    async enroll(assertion: MultiFactorAssertion, displayName?: string | null): Promise<void> {
      const payload = workerAssertions.get(assertion as TotpMultiFactorAssertion);
      if (payload === undefined || payload.kind !== 'enroll' || assertion.factorId !== FactorId.TOTP) {
        throw authError(
          'auth/argument-error',
          'multiFactor.enroll: a TotpMultiFactorGenerator.assertionForEnrollment(...) assertion is required.',
        );
      }
      const sessionInfo = secretSessionInfos.get(payload.secret)?.sessionInfo;
      if (sessionInfo === undefined) {
        throw authError('auth/invalid-multi-factor-session', 'The TOTP secret session is invalid.');
      }
      const rawUser = (await rpc(
        port,
        attachHeldUserIdentity(user, {
          t: 'op',
          id: nextId(),
          method: 'auth.mfaEnrollTotp',
          sessionInfo,
          verificationCode: payload.oneTimePassword,
          displayName,
        }),
      )) as SerializedUser;
      syncClientUserFromWire(port, user, rawUser);
    },
    async unenroll(option: MultiFactorInfo | string): Promise<void> {
      const mfaEnrollmentId = typeof option === 'string' ? option : option?.uid;
      if (typeof mfaEnrollmentId !== 'string' || mfaEnrollmentId.trim().length === 0) {
        throw authError('auth/missing-multi-factor-info', 'A multi-factor enrollment ID is required.');
      }
      const rawUser = (await rpc(
        port,
        attachHeldUserIdentity(user, {
          t: 'op',
          id: nextId(),
          method: 'auth.mfaUnenroll',
          mfaEnrollmentId,
        }),
      )) as SerializedUser;
      syncClientUserFromWire(port, user, rawUser);
    },
  };

  workerMultiFactorUsers.set(user, mfUser);
  return mfUser;
}

export function getMultiFactorResolver(
  auth: ClientAuth,
  error: MultiFactorError,
): MultiFactorResolver {
  const rawCustomData = (error as { customData?: Record<string, unknown> } | null)?.customData;
  const operationType = rawCustomData?.operationType;
  const serverResponse = rawCustomData?._serverResponse as
    | { mfaPendingCredential?: string; mfaInfo?: Array<{ mfaEnrollmentId: string; displayName?: string | null; enrolledAt: string; factorId: string }> }
    | undefined;
  const mfaPendingCredential = serverResponse?.mfaPendingCredential;
  if (
    typeof operationType !== 'string' ||
    typeof mfaPendingCredential !== 'string' ||
    mfaPendingCredential.length === 0
  ) {
    throw authError(
      'auth/argument-error',
      'getMultiFactorResolver: error must be a MultiFactorError raised by a sign-in or reauthentication operation.',
    );
  }

  const hints: MultiFactorInfo[] = (serverResponse?.mfaInfo ?? []).map((entry) => ({
    uid: entry.mfaEnrollmentId,
    displayName: entry.displayName ?? null,
    enrollmentTime: entry.enrolledAt,
    factorId: entry.factorId as (typeof FactorId)[keyof typeof FactorId],
  }));
  const session: MultiFactorSession = {};
  workerSessions.set(session, { kind: 'signIn', mfaPendingCredential });

  return {
    hints: hints as unknown as MultiFactorResolver['hints'],
    session,
    async resolveSignIn(assertion: MultiFactorAssertion): Promise<ClientUserCredential> {
      const state = workerSessions.get(session);
      if (state?.kind !== 'signIn') {
        throw authError('auth/invalid-multi-factor-session', 'Invalid multi-factor sign-in session.');
      }
      const payload = workerAssertions.get(assertion as TotpMultiFactorAssertion);
      if (payload === undefined || payload.kind !== 'signIn' || assertion.factorId !== FactorId.TOTP) {
        throw authError(
          'auth/argument-error',
          'MultiFactorResolver.resolveSignIn: a TotpMultiFactorGenerator.assertionForSignIn(...) assertion is required.',
        );
      }
      const raw = (await rpc(auth.port, {
        t: 'op',
        id: nextId(),
        method: 'auth.mfaResolveSignIn',
        mfaPendingCredential: state.mfaPendingCredential,
        mfaEnrollmentId: payload.enrollmentId,
        verificationCode: payload.oneTimePassword,
        tenantId: auth.tenantId,
      })) as SerializedUserCredential;
      return hydrateCred(auth, raw);
    },
  } as unknown as MultiFactorResolver;
}
