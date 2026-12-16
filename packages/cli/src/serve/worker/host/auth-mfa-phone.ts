/**
 * SharedWorker host — Phone MFA precheck, enrollment, and challenge resolution
 * helpers extracted from `host/auth-mfa.ts` to keep file sizes compact.
 */

import { OperationType, sandbox as authSandboxOps, type Auth } from 'pyric/auth';
import {
  createPendingMfaChallenge,
  enrolledFactorsForUser,
  finalizePhoneMfaEnrollmentOnBackend,
  findUserByPhoneForAuth,
  peekPhoneVerification,
  resolvePhoneMfaChallengeOnBackend,
  setSessionSecondFactor,
  targetOf,
  verifyPhoneCodeAndResolveUser,
} from 'pyric/auth/internal';
import type { OpMessage } from '../protocol.js';
import { bestEffortFlush, fail, ok, type HostCtx, type PortLike } from '../host-context.js';
import { portSession, setPortSession } from '../host-auth.js';
import type { CredentialPayload } from './auth-credential-sign-in.js';
import { replaceHeldSession, requireHeldUserSession } from './auth-held-sessions.js';
import { remintSessionWithClaims, serializeSessionUser } from './auth-session-seeder.js';

/**
 * Strictly read-only precheck for `auth.signInWithCredential` with `providerId: 'phone'`.
 * Returns `null` synchronously without consuming the verification session or mutating
 * user state when no user exists yet or the user has 0 enrolled MFA factors.
 */
export function tryPhoneCredentialMfaPrecheck(
  port: PortLike,
  auth: Auth,
  msgId: string,
  cred: CredentialPayload,
  tenantId: string | null,
): Promise<boolean> | null {
  const verificationId = typeof cred['verificationId'] === 'string' ? cred['verificationId'] : undefined;
  const verificationCode =
    typeof cred['verificationCode'] === 'string' ? cred['verificationCode'] : undefined;
  const peeked = peekPhoneVerification(auth, verificationId);
  if (peeked === null) {
    return null;
  }
  const candidate = findUserByPhoneForAuth(auth, peeked.phoneNumber, tenantId);
  if (candidate === undefined || enrolledFactorsForUser(auth, candidate.uid).length === 0) {
    if (candidate !== undefined) {
      setSessionSecondFactor(targetOf(auth).backend, candidate.uid, null);
    }
    return null;
  }
  return (async () => {
    try {
      authSandboxOps.assertAuthProviderEnabled(auth, 'phone');
      const resolved = await verifyPhoneCodeAndResolveUser(auth, {
        verificationId,
        verificationCode,
        tenantId,
        stageForCurrentUser: false,
      });
      if (resolved === null) {
        return false;
      }
      const mfaError = createPendingMfaChallenge({
        auth,
        uid: resolved.user.uid,
        tenantId,
        operationType: OperationType.SIGN_IN,
        signInProvider: 'phone',
        providerId: 'phone',
      });
      if (mfaError !== null) {
        fail(port, msgId, mfaError);
        return true;
      }
    } catch (error) {
      fail(port, msgId, error);
      return true;
    }
    return false;
  })();
}

/** Enroll a verified phone second factor onto the held user session. */
export async function handleEnrollPhoneMfaOp(
  ctx: HostCtx,
  port: PortLike,
  auth: Auth,
  msg: Extract<OpMessage, { method: 'auth.mfaEnrollPhone' }>,
): Promise<boolean> {
  try {
    const { session, isCurrent } = requireHeldUserSession(
      ctx,
      port,
      portSession(ctx, port),
      msg,
      msg.method,
    );
    await session.user.getIdToken();
    await finalizePhoneMfaEnrollmentOnBackend({
      user: session.user,
      target: targetOf(auth),
      verificationId: msg.verificationId,
      verificationCode: msg.verificationCode,
      displayName: msg.displayName,
    });
    const freshSession = remintSessionWithClaims(auth, session);
    replaceHeldSession(ctx, port, session, freshSession);
    if (isCurrent) {
      setPortSession(ctx, port, freshSession);
    }
    await bestEffortFlush(ctx, msg.method);
    ok(port, msg.id, serializeSessionUser(freshSession.user));
  } catch (error) {
    fail(port, msg.id, error);
  }
  return true;
}

/** Resolve a pending Phone MFA challenge and reply via `finishChallenge`. */
export async function resolvePhoneMfaChallengeOp(
  ctx: HostCtx,
  port: PortLike,
  auth: Auth,
  msg: Extract<OpMessage, { method: 'auth.mfaResolveSignIn' }>,
  finishChallenge: (
    ctx: HostCtx,
    port: PortLike,
    auth: Auth,
    msg: Extract<OpMessage, { method: 'auth.mfaResolveSignIn' }>,
    resolved: Awaited<ReturnType<typeof resolvePhoneMfaChallengeOnBackend>>,
    factorId: 'phone',
  ) => Promise<void>,
): Promise<void> {
  const resolved = await resolvePhoneMfaChallengeOnBackend({
    auth,
    mfaPendingCredential: msg.mfaPendingCredential,
    verificationId: msg.verificationId ?? '',
    verificationCode: msg.verificationCode,
  });
  await finishChallenge(ctx, port, auth, msg, resolved, 'phone');
}
