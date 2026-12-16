/**
 * Re-authentication: `reauthenticateWithCredential`,
 * `reauthenticateWithPopup`, `reauthenticateWithRedirect`.
 *
 * ─── What re-auth IS ───────────────────────────────────────────────
 * Proving, again and freshly, that the person at the keyboard is the
 * account owner before a sensitive mutation (change the password, change
 * the email, delete the account). Those mutations refuse a session whose
 * last authentication is older than five minutes with
 * `auth/requires-recent-login` (the backend's `assertRecentLogin`, timed on
 * the sandbox clock), and a successful re-auth records a new
 * authentication, which clears the gate and moves the token's `authTime`.
 *
 * ─── Evidence ──────────────────────────────────────────────────────
 * Not oracle-backed, and for a specific reason worth recording: the
 * probe exists (`auth-reauthenticate-with-credential`) and was run
 * against the real project, but the oracle project has the
 * Email/Password provider DISABLED, so it could not even create the two
 * accounts the probe needs — every arm came back
 * `auth/operation-not-allowed`. The capture is committed showing that.
 * The error codes below are matched to the oracle-captured
 * `AuthErrorCodes` map (`USER_MISMATCH = 'auth/user-mismatch'`), and the
 * rows are born unit-backed.
 */

import { makeAuthError } from './auth-errors.js';
import { requireSandboxUser, userInternal } from './action-codes.js';
import { AuthCredential, EmailAuthCredential, PhoneAuthCredential, readPhoneCredentialData } from './credentials.js';
import { OperationType, ProviderId } from './enums.js';
import { assertNoPendingMfaChallengeForTarget, readBackendAuthHandle } from './mfa-store.js';
import type { AuthProvider } from './providers.js';
import { SandboxBackend } from './sandbox-backend.js';
import { verifyPhoneVerificationCode } from './sandbox/phone-verification.js';
import { TARGET_SYMBOL, type Auth, type AuthFlowRequest, type AuthFlowResolver, type User, type UserCredential } from './types.js';

/**
 * `reauthenticateWithCredential(user, credential)` — mirror of
 * `firebase/auth`.
 *
 * Really re-verifies: an email credential is checked against the stored
 * password using the same `/v1/accounts:signInWithPassword` validation as
 * `signInWithEmailAndPassword`, so a wrong password throws
 * `auth/invalid-credential` and a credential belonging to a
 * DIFFERENT account throws `auth/user-mismatch` (the check that stops
 * "reauthenticate as someone else" from silently succeeding).
 *
 * On success records a new authentication and mints a fresh ID token, so
 * `getIdTokenResult(user).authTime` advances and the recent-login gate
 * clears.
 */
export async function reauthenticateWithCredential(
  user: User,
  credential: AuthCredential,
): Promise<UserCredential> {
  const t = userInternal(user, 'reauthenticateWithCredential').target;
  const target = t;
  target.backend.assertProviderEnabled(credential.providerId);

  if (credential instanceof EmailAuthCredential) {
    const userTenant = user.tenantId ?? null;
    const stored = target.backend.findByEmail(credential.email, userTenant);
    // user-mismatch BEFORE the password compare: presenting another
    // account's credential is the wrong-user error regardless of whether
    // the password happens to be right, and answering "wrong password"
    // there would leak whether it was.
    if (!stored || stored.uid !== user.uid) {
      throw makeAuthError(
        'auth/user-mismatch',
        'The supplied credentials do not correspond to the previously signed in user.',
      );
    }
    const password = credential.password;
    if (password === null) {
      throw makeAuthError(
        'auth/argument-error',
        'reauthenticateWithCredential: an email-link credential carries no password to verify.',
      );
    }
    // Same password check as signInWithEmailAndPassword (`auth/invalid-credential` / `auth/user-disabled`).
    target.backend.validatePassword(credential.email, password, userTenant);
    return completeReauth(user, target, null, credential.providerId);
  }

  if (credential instanceof PhoneAuthCredential) {
    const phoneData = readPhoneCredentialData(credential);
    const authHandle =
      readBackendAuthHandle(target.backend) ??
      ({ [TARGET_SYMBOL]: target, settings: { appVerificationDisabledForTesting: false } } as unknown as Auth);
    const verified = verifyPhoneVerificationCode(authHandle, {
      verificationId: phoneData?.verificationId,
      verificationCode: phoneData?.verificationCode,
      tenantId: user.tenantId ?? target.backend.getTenantId(),
      allowedKinds: ['singleFactor', 'any'],
      requirePhoneProvider: true,
    });
    if (verified === null) {
      throw makeAuthError(
        'auth/invalid-verification-id',
        'The verification ID used to create the phone auth credential is invalid.',
      );
    }
    const stored = target.backend.findByUid(user.uid);
    if (
      stored === undefined ||
      !stored.providerUserInfo.some((p) => p.providerId === ProviderId.PHONE) ||
      stored.phoneNumber !== verified.phoneNumber
    ) {
      throw makeAuthError(
        'auth/user-mismatch',
        'The supplied credentials do not correspond to the previously signed in user.',
      );
    }
    target.backend.assertSignInAllowed(stored.uid);
    return completeReauth(user, target, ProviderId.PHONE);
  }

  // OAuth credential: the sandbox cannot verify an IdP token, so the only
  // honest check is that the credential's provider is actually linked to
  // this account.
  const stored = target.backend.findByUid(user.uid);
  if (!stored?.providerUserInfo.some((p) => p.providerId === credential.providerId)) {
    throw makeAuthError(
      'auth/user-mismatch',
      'The supplied credentials do not correspond to the previously signed in user.',
    );
  }
  return completeReauth(user, target, credential.providerId);
}

/**
 * `reauthenticateWithPopup(user, provider, resolver?)` — mirror of
 * `firebase/auth`. Runs the shared resolver seam with
 * `authType: 'reauth'`, so a host UI can present "confirm it's you"
 * rather than a fresh sign-in.
 *
 * The resolved credential must be for THE SAME user — a resolver that
 * hands back a different uid throws `auth/user-mismatch`. Without that
 * check, "re-authentication" would accept anyone.
 */
export async function reauthenticateWithPopup(
  user: User,
  provider: AuthProvider,
  resolver?: AuthFlowResolver,
): Promise<UserCredential> {
  userInternal(user, 'reauthenticateWithPopup');
  return reauthViaFlow(user, provider, resolver, 'popup', 'reauthenticateWithPopup');
}

/**
 * `reauthenticateWithRedirect(user, provider, resolver?)` — mirror of
 * `firebase/auth`. Resolves inline (the sandbox has no navigation), same
 * as `signInWithRedirect`.
 */
export async function reauthenticateWithRedirect(
  user: User,
  provider: AuthProvider,
  resolver?: AuthFlowResolver,
): Promise<UserCredential> {
  userInternal(user, 'reauthenticateWithRedirect');
  return reauthViaFlow(user, provider, resolver, 'redirect', 'reauthenticateWithRedirect');
}

// ─── Shared internals ─────────────────────────────────────────────────

async function reauthViaFlow(
  user: User,
  provider: AuthProvider,
  perCall: AuthFlowResolver | undefined,
  kind: 'popup' | 'redirect',
  api: string,
): Promise<UserCredential> {
  const target = requireSandboxUser(user, api);
  target.backend.assertProviderEnabled(provider.providerId);
  const req: AuthFlowRequest = { providerId: provider.providerId, authType: 'reauth' };
  const resolver = perCall ?? target.backend.getResolver();
  let resolved: UserCredential | undefined;
  if (resolver) {
    if (kind === 'popup') {
      resolved = await resolver.openPopup(req);
    } else {
      resolved = await resolver.openRedirect(req);
    }
  } else {
    resolved = target.backend.consumeMockResult(provider.providerId);
    if (!resolved) {
      const hostResolver = SandboxBackend.hostResolverOf(target.backend);
      if (hostResolver) {
        if (kind === 'popup') {
          resolved = await hostResolver.openPopup(req);
        } else {
          resolved = await hostResolver.openRedirect(req);
        }
      }
    }
  }
  if (!resolved) {
    throw makeAuthError(
      'auth/argument-error',
      `${api}(provider: ${provider.providerId}): no AuthFlowResolver configured. Inject one with sandbox.setAuthFlowResolver(auth, resolver), pass one as the resolver argument, or pre-stage a result with sandbox.mockSignInResult(auth, {user, providerId: '${provider.providerId}', …}).`,
    );
  }
  // The identity the resolver produced must BE the user being
  // re-authenticated. This is the entire security content of the flow.
  if (resolved.user.uid !== user.uid) {
    throw makeAuthError(
      'auth/user-mismatch',
      'The supplied credentials do not correspond to the previously signed in user.',
    );
  }
  return completeReauth(user, target, resolved.providerId ?? provider.providerId);
}

/** Mint a fresh token for the re-verified user and shape the credential. */
function completeReauth(
  user: User,
  target: ReturnType<typeof requireSandboxUser>,
  providerId: string | null,
  signInProvider: string | null = providerId,
): UserCredential {
  assertNoPendingMfaChallengeForTarget({
    target,
    uid: user.uid,
    tenantId: user.tenantId ?? target.backend.getTenantId(),
    operationType: OperationType.REAUTHENTICATE,
    signInProvider: signInProvider ?? 'password',
    providerId,
    user,
  });
  const stored = target.backend.findByUid(user.uid);
  // A successful re-auth is a fresh authentication: it restarts the
  // recent-login window and the next token carries the new authTime.
  const hasStoredUser = stored !== undefined;
  const refreshed = hasStoredUser ? target.backend.buildUserFromStored(stored) : user;
  // Both handles on the session authenticated now, so a revocation before it
  // no longer refuses their refresh.
  SandboxBackend.recordReauthentication(target.backend, user.uid, signInProvider, user);
  if (refreshed !== user) target.backend.recordAuthentication(user.uid, refreshed);
  const claims = SandboxBackend.getEffectiveClaims(target.backend, user.uid);
  target.backend.getIdTokenResultFor(user.uid, claims, true, user.tenantId, user);
  return {
    user: refreshed,
    providerId,
    operationType: 'reauthenticate',
    _additionalUserInfo: {
      isNewUser: false,
      profile: {},
      providerId: signInProvider,
    },
  };
}
