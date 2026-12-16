/**
 * SharedWorker host — Auth TOTP MFA operations and sign-in MFA challenge gating.
 *
 * Extracted from `host-auth.ts` so `host-auth.ts` does not grow past its line cap.
 */

import {
  EmailAuthCredential,
  OperationType,
  sandbox as authSandboxOps,
  type Auth,
} from 'pyric/auth';
import {
  assertMatchingTenant,
  assertSignInAllowedForUid,
  createPendingMfaChallenge,
  decodeOidcIdTokenClaims,
  enrolledFactorsForUser,
  extractBlockingCredentialContext,
  finalizeTotpEnrollmentOnBackend,
  findUserByEmailForAuth,
  findUserByUidForAuth,
  hasBeforeCreateHook,
  hasBeforeSignInHook,
  isFederatedProviderId,
  resolveBlockedEmailLinkIdentity,
  resolveBlockedFederatedIdentity,
  resolveBlockedOidcJwtIdentity,
  resolveEmailLinkIdentity,
  resolveOidcJwtIdentity,
  resolveTotpMfaChallengeOnBackend,
  setSessionSecondFactor,
  signInBlockedEmailPasswordUser,
  startTotpEnrollmentOnBackend,
  targetOf,
  unenrollMfaFactorOnBackend,
  verifyPasswordIdentity,
} from 'pyric/auth/internal';
import { rulesTokenFromIdToken } from 'pyric/sandbox/internal';
import type { OpMessage } from '../protocol.js';
import { bestEffortFlush, fail, ok, post, type HostCtx, type PortLike } from '../host-context.js';
import {
  authSubsFor,
  ensureAuth,
  portOriginScope,
  portSession,
  resolveSignInTenant,
  setPortSession,
  stagedSignInResultsFor,
} from '../host-auth.js';
import { credentialFromWirePayload, type CredentialPayload } from './auth-credential-sign-in.js';
import { replaceHeldSession, requireHeldUserSession } from './auth-held-sessions.js';
import {
  handleEnrollPhoneMfaOp,
  resolvePhoneMfaChallengeOp,
  tryPhoneCredentialMfaPrecheck,
} from './auth-mfa-phone.js';
import { credReply, remintSessionWithClaims, serializeSessionUser } from './auth-session-seeder.js';

function notifyPortIdToken(ctx: HostCtx, port: PortLike, serializedUser: ReturnType<typeof serializeSessionUser>): void {
  for (const [subId, targetSub] of authSubsFor(ctx).get(port) ?? []) {
    if (targetSub === 'idToken') {
      post(port, { t: 'snap', subId, value: serializedUser });
    }
  }
}

function finishSignInEmailMfa(
  ctx: HostCtx,
  port: PortLike,
  auth: Auth,
  msg: Extract<OpMessage, { method: 'auth.signInEmail' }>,
  tenantId: string | null,
): Promise<boolean> {
  return (async () => {
    try {
      let uid: string;
      if (hasBeforeSignInHook(auth)) {
        const signedIn = await signInBlockedEmailPasswordUser(auth, {
          email: msg.email,
          password: msg.password,
          tenantId,
        });
        uid = signedIn.user.uid;
      } else {
        uid = verifyPasswordIdentity(auth, msg.email, msg.password, tenantId).uid;
      }
      const mfaError = createPendingMfaChallenge({
        auth,
        uid,
        tenantId,
        operationType: OperationType.SIGN_IN,
        signInProvider: 'password',
        providerId: null,
      });
      if (mfaError !== null) {
        fail(port, msg.id, mfaError);
        return true;
      }
    } catch (error) {
      fail(port, msg.id, error);
      return true;
    }
    return false;
  })();
}

function finishAcceptIdentityMfa(
  port: PortLike,
  auth: Auth,
  msg: Extract<OpMessage, { method: 'auth.acceptIdentity' }>,
  candidateUid: string,
  candidate: NonNullable<ReturnType<typeof findUserByUidForAuth>>,
  tenantId: string | null,
): Promise<boolean> {
  return (async () => {
    const { providerId } = msg.identity;
    try {
      authSandboxOps.assertAuthProviderEnabled(auth, providerId);
      assertMatchingTenant(candidate, tenantId);
      assertSignInAllowedForUid(auth, candidateUid);
      if (hasBeforeCreateHook(auth) || hasBeforeSignInHook(auth)) {
        await resolveBlockedFederatedIdentity(auth, {
          ...msg.identity,
          photoURL: msg.identity.photoURL ?? undefined,
          tenantId,
        });
      }
      const mfaError = createPendingMfaChallenge({
        auth,
        uid: candidateUid,
        tenantId,
        operationType: OperationType.SIGN_IN,
        signInProvider: providerId,
        providerId,
      });
      if (mfaError !== null) {
        fail(port, msg.id, mfaError);
        return true;
      }
    } catch (error) {
      fail(port, msg.id, error);
      return true;
    }
    return false;
  })();
}

function finishEmailLinkMfa(
  port: PortLike,
  auth: Auth,
  msg: Extract<OpMessage, { method: 'auth.signInWithEmailLink' }>,
  tenantId: string | null,
): Promise<boolean> {
  return (async () => {
    try {
      const resolved = hasBeforeCreateHook(auth) || hasBeforeSignInHook(auth)
        ? await resolveBlockedEmailLinkIdentity(auth, msg.email, msg.link, tenantId)
        : resolveEmailLinkIdentity(auth, msg.email, msg.link, tenantId);
      const mfaError = createPendingMfaChallenge({
        auth,
        uid: resolved.user.uid,
        tenantId,
        operationType: OperationType.SIGN_IN,
        signInProvider: 'password',
        providerId: null,
      });
      if (mfaError !== null) {
        fail(port, msg.id, mfaError);
        return true;
      }
    } catch (error) {
      fail(port, msg.id, error);
      return true;
    }
    return false;
  })();
}

function finishCredentialPasswordMfa(
  port: PortLike,
  auth: Auth,
  msgId: string,
  parsed: EmailAuthCredential,
  tenantId: string | null,
): Promise<boolean> {
  return (async () => {
    try {
      let uid: string;
      if (parsed.password !== null) {
        uid = hasBeforeSignInHook(auth)
          ? (await signInBlockedEmailPasswordUser(auth, { email: parsed.email, password: parsed.password, tenantId })).user.uid
          : verifyPasswordIdentity(auth, parsed.email, parsed.password, tenantId).uid;
      } else if (parsed.emailLink !== null) {
        uid = hasBeforeCreateHook(auth) || hasBeforeSignInHook(auth)
          ? (await resolveBlockedEmailLinkIdentity(auth, parsed.email, parsed.emailLink, tenantId)).user.uid
          : resolveEmailLinkIdentity(auth, parsed.email, parsed.emailLink, tenantId).user.uid;
      } else {
        return false;
      }
      const mfaError = createPendingMfaChallenge({
        auth,
        uid,
        tenantId,
        operationType: OperationType.SIGN_IN,
        signInProvider: 'password',
        providerId: null,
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

function trySignInMfaPrecheck(
  ctx: HostCtx,
  port: PortLike,
  auth: Auth,
  msg: OpMessage,
): Promise<boolean> | null {
  if (msg.method === 'auth.signInEmail') {
    const tenantId = resolveSignInTenant(ctx, port, msg.tenantId);
    const candidate = findUserByEmailForAuth(auth, msg.email, tenantId);
    if (candidate === undefined || enrolledFactorsForUser(auth, candidate.uid).length === 0) {
      if (candidate !== undefined) setSessionSecondFactor(targetOf(auth).backend, candidate.uid, null);
      return null;
    }
    return finishSignInEmailMfa(ctx, port, auth, msg, tenantId);
  }

  if (msg.method === 'auth.acceptIdentity') {
    const tenantId = resolveSignInTenant(ctx, port, msg.tenantId);
    const { uid, email } = msg.identity;
    const byUid = findUserByUidForAuth(auth, uid);
    const byEmail = byUid === undefined && typeof email === 'string' && email.length > 0
      ? findUserByEmailForAuth(auth, email, tenantId)
      : undefined;
    const candidate = byUid ?? byEmail;
    if (candidate === undefined || enrolledFactorsForUser(auth, candidate.uid).length === 0) {
      if (candidate !== undefined) setSessionSecondFactor(targetOf(auth).backend, candidate.uid, null);
      return null;
    }
    return finishAcceptIdentityMfa(port, auth, msg, candidate.uid, candidate, tenantId);
  }

  if (msg.method === 'auth.signInWithEmailLink') {
    const tenantId = resolveSignInTenant(ctx, port, msg.tenantId);
    const candidate = findUserByEmailForAuth(auth, msg.email, tenantId);
    if (candidate === undefined || enrolledFactorsForUser(auth, candidate.uid).length === 0) {
      if (candidate !== undefined) setSessionSecondFactor(targetOf(auth).backend, candidate.uid, null);
      return null;
    }
    return finishEmailLinkMfa(port, auth, msg, tenantId);
  }

  if (msg.method === 'auth.signInWithCredential') {
    const rawMsg: Record<string, unknown> = msg;
    const hasProvider = typeof rawMsg.providerId === 'string';
    const cred = (msg.credential ?? (hasProvider ? rawMsg : undefined)) as CredentialPayload | undefined;
    if (cred === undefined || !cred.providerId) return null;
    const tenantId = resolveSignInTenant(ctx, port, msg.tenantId);

    if (cred.providerId === 'password') {
      const parsed = credentialFromWirePayload(cred);
      if (!(parsed instanceof EmailAuthCredential)) return null;
      const candidate = findUserByEmailForAuth(auth, parsed.email, tenantId);
      if (candidate === undefined || enrolledFactorsForUser(auth, candidate.uid).length === 0) {
        if (candidate !== undefined) setSessionSecondFactor(targetOf(auth).backend, candidate.uid, null);
        return null;
      }
      return finishCredentialPasswordMfa(port, auth, msg.id, parsed, tenantId);
    }

    if (cred.providerId === 'phone') {
      return tryPhoneCredentialMfaPrecheck(port, auth, msg.id, cred, tenantId);
    }

    if (!isFederatedProviderId(cred.providerId)) return null;
    if (cred.signInMethod !== undefined && cred.signInMethod !== cred.providerId) return null;
    const staged = stagedSignInResultsFor(ctx).take(port, cred.providerId);
    if (staged !== null) {
      const hasUid = staged.uid.trim() !== '';
      const byUid = hasUid ? findUserByUidForAuth(auth, staged.uid) : undefined;
      const byEmail = hasUid && byUid === undefined && staged.email
        ? findUserByEmailForAuth(auth, staged.email, tenantId)
        : undefined;
      const candidate = byUid ?? byEmail;
      if (candidate !== undefined && enrolledFactorsForUser(auth, candidate.uid).length > 0) {
        try {
          authSandboxOps.assertAuthProviderEnabled(auth, cred.providerId);
          assertMatchingTenant(candidate, tenantId);
          assertSignInAllowedForUid(auth, candidate.uid);
          const mfaError = createPendingMfaChallenge({
            auth,
            uid: candidate.uid,
            tenantId,
            operationType: OperationType.SIGN_IN,
            signInProvider: cred.providerId,
            providerId: cred.providerId,
          });
          if (mfaError !== null) {
            fail(port, msg.id, mfaError);
            return Promise.resolve(true);
          }
        } catch (error) {
          fail(port, msg.id, error);
          return Promise.resolve(true);
        }
      } else {
        if (candidate !== undefined) setSessionSecondFactor(targetOf(auth).backend, candidate.uid, null);
        stagedSignInResultsFor(ctx).stage(port, staged);
      }
      return null;
    }

    const rawIdToken = cred['idToken'];
    if (typeof rawIdToken === 'string' && rawIdToken.length > 0) {
      const decoded = decodeOidcIdTokenClaims(rawIdToken);
      if (decoded !== null) {
        const byUid = findUserByUidForAuth(auth, decoded.sub);
        const byEmail = byUid === undefined && decoded.email !== null
          ? findUserByEmailForAuth(auth, decoded.email, tenantId)
          : undefined;
        const candidate = byUid ?? byEmail;
        if (candidate !== undefined && enrolledFactorsForUser(auth, candidate.uid).length > 0) {
          const providerId = cred.providerId;
          return (async () => {
            try {
              authSandboxOps.assertAuthProviderEnabled(auth, providerId);
              assertMatchingTenant(candidate, tenantId);
              assertSignInAllowedForUid(auth, candidate.uid);
              if (hasBeforeCreateHook(auth) || hasBeforeSignInHook(auth)) {
                const wireCredential = extractBlockingCredentialContext(cred);
                await resolveBlockedOidcJwtIdentity(auth, {
                  providerId,
                  idToken: rawIdToken,
                  accessToken: wireCredential?.accessToken,
                  refreshToken: wireCredential?.refreshToken,
                  secret: wireCredential?.secret,
                  tenantId,
                });
              } else {
                resolveOidcJwtIdentity(auth, { providerId, idToken: rawIdToken, tenantId });
              }
              const mfaError = createPendingMfaChallenge({
                auth,
                uid: candidate.uid,
                tenantId,
                operationType: OperationType.SIGN_IN,
                signInProvider: providerId,
                providerId,
              });
              if (mfaError !== null) {
                fail(port, msg.id, mfaError);
                return true;
              }
            } catch (error) {
              fail(port, msg.id, error);
              return true;
            }
            return false;
          })();
        }
        if (candidate !== undefined) setSessionSecondFactor(targetOf(auth).backend, candidate.uid, null);
      }
    }
  }

  return null;
}

async function finishResolvedMfaChallenge(
  ctx: HostCtx,
  port: PortLike,
  auth: Auth,
  msg: Extract<OpMessage, { method: 'auth.mfaResolveSignIn' }>,
  resolved: Awaited<ReturnType<typeof resolveTotpMfaChallengeOnBackend>>,
  factorId: 'totp' | 'phone',
): Promise<void> {
  const backend = targetOf(auth).backend;
  setSessionSecondFactor(backend, resolved.uid, factorId);
  if (resolved.operationType === 'reauthenticate') {
    const current = portSession(ctx, port);
    if (current !== null && current.user.uid === resolved.uid) {
      const freshSession = authSandboxOps.mintSession(auth, {
        kind: 'provider',
        uid: resolved.uid,
        providerId: resolved.signInProvider,
        tenantId: current.user.tenantId ?? null,
        ...portOriginScope(port),
      });
      const token = await freshSession.user.getIdTokenResult();
      freshSession.state.token = rulesTokenFromIdToken(token.claims);
      replaceHeldSession(ctx, port, current, freshSession);
      setPortSession(ctx, port, freshSession);
      ok(port, msg.id, { ...credReply(freshSession, resolved.providerId), operationType: 'reauthenticate' });
      return;
    }
  }
  const tenantId = resolveSignInTenant(ctx, port, msg.tenantId ?? resolved.tenantId);
  const session = authSandboxOps.mintSession(auth, {
    kind: 'provider',
    uid: resolved.uid,
    providerId: resolved.signInProvider,
    tenantId,
    ...portOriginScope(port),
  });
  setPortSession(ctx, port, session);
  await bestEffortFlush(ctx, msg.method);
  ok(port, msg.id, credReply(session, resolved.providerId, false));
}

async function handleExplicitMfaOp(
  ctx: HostCtx,
  port: PortLike,
  auth: Auth,
  msg: Extract<
    OpMessage,
    { method: 'auth.mfaGetSession' | 'auth.mfaStartTotpEnrollment' | 'auth.mfaEnrollTotp' | 'auth.mfaEnrollPhone' | 'auth.mfaUnenroll' | 'auth.mfaResolveSignIn' }
  >,
): Promise<boolean> {
  switch (msg.method) {
    case 'auth.mfaGetSession': {
      try {
        const { session } = requireHeldUserSession(ctx, port, portSession(ctx, port), msg, msg.method);
        await session.user.getIdToken();
        ok(port, msg.id, { uid: session.user.uid, tenantId: session.user.tenantId ?? null });
      } catch (e) { fail(port, msg.id, e); }
      return true;
    }

    case 'auth.mfaStartTotpEnrollment': {
      try {
        const { session } = requireHeldUserSession(ctx, port, portSession(ctx, port), msg, msg.method);
        await session.user.getIdToken();
        const init = startTotpEnrollmentOnBackend(session.user, targetOf(auth), '[DEFAULT]');
        ok(port, msg.id, init);
      } catch (e) { fail(port, msg.id, e); }
      return true;
    }

    case 'auth.mfaEnrollTotp': {
      try {
        const { session, isCurrent } = requireHeldUserSession(ctx, port, portSession(ctx, port), msg, msg.method);
        await session.user.getIdToken();
        await finalizeTotpEnrollmentOnBackend({
          user: session.user,
          target: targetOf(auth),
          sessionInfo: msg.sessionInfo,
          verificationCode: msg.verificationCode,
          displayName: msg.displayName,
        });
        const freshSession = remintSessionWithClaims(auth, session);
        replaceHeldSession(ctx, port, session, freshSession);
        if (isCurrent) setPortSession(ctx, port, freshSession);
        await bestEffortFlush(ctx, msg.method);
        ok(port, msg.id, serializeSessionUser(freshSession.user));
      } catch (e) { fail(port, msg.id, e); }
      return true;
    }

    case 'auth.mfaEnrollPhone':
      return handleEnrollPhoneMfaOp(ctx, port, auth, msg);

    case 'auth.mfaUnenroll': {
      try {
        const { session, isCurrent } = requireHeldUserSession(ctx, port, portSession(ctx, port), msg, msg.method);
        await session.user.getIdToken();
        unenrollMfaFactorOnBackend({
          user: session.user,
          target: targetOf(auth),
          enrollmentId: msg.mfaEnrollmentId,
        });
        await bestEffortFlush(ctx, msg.method);
        const serialized = serializeSessionUser(session.user);
        if (isCurrent) notifyPortIdToken(ctx, port, serialized);
        ok(port, msg.id, serialized);
      } catch (e) { fail(port, msg.id, e); }
      return true;
    }

    case 'auth.mfaResolveSignIn': {
      try {
        if (msg.factorId === 'phone') {
          await resolvePhoneMfaChallengeOp(ctx, port, auth, msg, finishResolvedMfaChallenge);
          return true;
        }
        const resolved = await resolveTotpMfaChallengeOnBackend({
          auth,
          mfaPendingCredential: msg.mfaPendingCredential,
          enrollmentId: msg.mfaEnrollmentId ?? '',
          verificationCode: msg.verificationCode,
        });
        await finishResolvedMfaChallenge(ctx, port, auth, msg, resolved, 'totp');
      } catch (e) { fail(port, msg.id, e); }
      return true;
    }
  }
}

/**
 * Synchronously check whether `msg` needs MFA handling or MFA sign-in gating.
 * Returns `null` synchronously (with zero microtask suspension) for all other ops.
 */
export function tryHandleAuthMfaOp(
  ctx: HostCtx,
  port: PortLike,
  msg: OpMessage,
): Promise<boolean> | null {
  switch (msg.method) {
    case 'auth.mfaGetSession':
    case 'auth.mfaStartTotpEnrollment':
    case 'auth.mfaEnrollTotp':
    case 'auth.mfaEnrollPhone':
    case 'auth.mfaUnenroll':
    case 'auth.mfaResolveSignIn':
      return handleExplicitMfaOp(ctx, port, ensureAuth(ctx), msg);
    case 'auth.signInEmail':
    case 'auth.acceptIdentity':
    case 'auth.signInWithEmailLink':
    case 'auth.signInWithCredential':
      return trySignInMfaPrecheck(ctx, port, ensureAuth(ctx), msg);
    default:
      return null;
  }
}
