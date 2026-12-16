/**
 * SharedWorker host — provider linking, profile mutation, and OAuth credential
 * resolution extracted from `host-auth.ts`.
 */

import {
  sandbox as authSandboxOps,
  type Auth,
  type MintedSession,
  type User,
} from 'pyric/auth';
import {
  absoluteProviderPhotoUrls,
  assertMatchingTenant,
  isFederatedProviderId,
  isTrustedGmailGoogleSignIn,
  mfaInfoForUser,
  normalizeTenantScope,
  sessionKeyOf,
} from 'pyric/auth/internal';
import { absolutePhotoUrl, realmOrigin } from 'pyric/sandbox/internal';
import { serializeUser, type SerializedIdTokenResult, type SerializedUser } from '../protocol.js';
import { FirebaseError } from 'pyric/app';

function toWireIsoTimestamp(value: string): string {
  const ms = Date.parse(value);
  if (Number.isFinite(ms)) {
    return new Date(ms).toISOString();
  }
  return value;
}

function toWireClaimValue(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(toWireClaimValue);
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        Object.defineProperty(out, key, {
          value: toWireClaimValue(item),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
  }
  return value;
}

/**
 * Serialize an `IdTokenResult` onto the multi-SDK bridge wire.
 * Native SDKs (Swift `ISO8601DateFormatter`, Flutter `DateTime.tryParse`,
 * Kotlin `Instant.parse`) parse ISO-8601 timestamps on the wire, while the
 * browser worker client converts them back to RFC 7231 UTC strings for JS.
 */
export function serializeIdTokenResultForWire(result: {
  token: string;
  claims: Record<string, unknown>;
  expirationTime: string;
  issuedAtTime: string;
  authTime: string;
  signInProvider?: string | null;
  signInSecondFactor?: string | null;
}): SerializedIdTokenResult {
  return {
    token: result.token,
    claims: toWireClaimValue(result.claims) as Record<string, unknown>,
    expirationTime: toWireIsoTimestamp(result.expirationTime),
    issuedAtTime: toWireIsoTimestamp(result.issuedAtTime),
    authTime: toWireIsoTimestamp(result.authTime),
    signInProvider: result.signInProvider ?? null,
    signInSecondFactor: result.signInSecondFactor ?? null,
  };
}

const NON_FEDERATED_IDENTITY_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'password',
  'phone',
  'anonymous',
]);

/**
 * Whether `providerId` is a real Firebase provider accepted by served identity
 * hand-off (`auth.acceptIdentity` and `auth.mockSignInResult`, #1491):
 * federated providers (`isFederatedProviderId`) plus `password`, `phone`, and
 * `anonymous`. Exact case-sensitive match so look-alikes like `Password` are
 * refused.
 */
export function isAcceptedIdentityProviderId(providerId: string): boolean {
  return isFederatedProviderId(providerId) || NON_FEDERATED_IDENTITY_PROVIDER_IDS.has(providerId);
}

/** A session's user in wire form, with the session key a reloaded page hands back (#1950). */
export function serializeSessionUser(user: User | null): SerializedUser | null {
  let sessionKey: string | undefined;
  if (user !== null) {
    sessionKey = sessionKeyOf(user);
  }
  const mfaInfo = user !== null ? mfaInfoForUser(user) : undefined;
  const serialized = serializeUser(user, sessionKey, mfaInfo);
  if (serialized === null) {
    return null;
  }
  const origin = realmOrigin();
  return {
    ...serialized,
    photoURL: absolutePhotoUrl(serialized.photoURL, origin),
    providerData: absoluteProviderPhotoUrls(serialized.providerData, origin),
  };
}

/** Payload describing an OAuth credential submitted for sign-in over the bridge. */
export interface OAuthCredentialPayload {
  readonly providerId: string;
  readonly email?: string | null;
  readonly displayName?: string | null;
  readonly photoURL?: string | null;
  readonly uid?: string | null;
  readonly customClaims?: Record<string, unknown>;
  readonly tenantId?: string | null;
  /**
   * The caller's flag for a staged result: it decides a new account's
   * `emailVerified`, and an existing account keeps its own. Absent for a
   * dialog identity, whose provider decides (see `createSignInCredential`).
   */
  readonly emailVerified?: boolean;
}

const upgradedAnonymousSessions = new WeakSet<MintedSession>();

/** Record that a minted session resulted from upgrading an anonymous user with an email credential (#1698). */
export function markAnonymousUpgradeSession(session: MintedSession): void {
  upgradedAnonymousSessions.add(session);
}

function additionalInfoProviderId(
  session: MintedSession,
  credentialProviderId: string | null,
): string | null {
  if (credentialProviderId !== null) {
    return credentialProviderId;
  }
  const firebaseClaim = session.state.token?.firebase as
    | { sign_in_provider?: unknown }
    | undefined;
  const signInProvider = firebaseClaim?.sign_in_provider;
  if (
    typeof signInProvider === 'string' &&
    signInProvider.length > 0 &&
    signInProvider !== 'anonymous' &&
    signInProvider !== 'custom'
  ) {
    return signInProvider;
  }
  return null;
}

/** Serialized UserCredential reply shape for a minted session. */
export function credReply(
  session: MintedSession,
  providerId: string | null,
  isNewUser: boolean = false,
) {
  const wasAnonymousUpgrade = upgradedAnonymousSessions.delete(session);
  return {
    user: serializeSessionUser(session.user),
    providerId,
    operationType: 'signIn' as const,
    additionalUserInfo: {
      isNewUser: isNewUser || wasAnonymousUpgrade,
      profile: {},
      providerId: additionalInfoProviderId(session, providerId),
    },
  };
}

/** Build an `auth/no-current-user`-style error for token ops with no user. */
export function makeNoUserError(api: string): Error & { code: string } {
  const err = new Error(`${api}: no current user is signed in.`) as Error & { code: string };
  err.code = 'auth/no-current-user';
  return err;
}

/** Ensure a port session is present or throw `auth/no-current-user`. */
function requirePortSession(session: MintedSession | null, api: string): MintedSession {
  if (!session) throw makeNoUserError(api);
  return session;
}

/** A held user handle may not act on a connection that has switched identities. */
export function requireMatchingPortSession(
  current: MintedSession | null,
  message: { method: string; uid: string; tenantId: string | null },
): MintedSession {
  const session = requirePortSession(current, message.method);
  const sameUser = session.user.uid === message.uid && session.user.tenantId === message.tenantId;
  const isStaleUser = !sameUser;
  if (isStaleUser) throw new FirebaseError('auth/user-mismatch', 'The user no longer owns this connection’s session.');
  return session;
}

/**
 * Refresh a port session from the stored account while retaining its tenant.
 * Session claims may predate an admin change or checkpoint restore; they must
 * never be written back to the account during refresh. The mint is a
 * refresh-token exchange, so it is refused for a disabled, deleted or revoked
 * session, and the new session keeps the held one's authentication.
 */
export function remintSessionWithClaims(auth: Auth, session: MintedSession): MintedSession {
  const providerClaim = (session.state.token?.firebase as { sign_in_provider?: string } | undefined)?.sign_in_provider;
  let kind: 'custom' | 'uid' = 'uid';
  if (providerClaim === 'custom') {
    kind = 'custom';
  }
  return authSandboxOps.mintSession(auth, {
    kind,
    uid: session.user.uid,
    tenantId: session.user.tenantId ?? null,
    from: session.user,
  });
}

/**
 * Mutate a port session's `User` `displayName` / `photoURL` (and the first
 * `providerData` entry's) in place so a subsequent `auth.getCurrentUser`
 * reflects an `auth.updateProfile`. Fields are `readonly` at the type level
 * but plain data at runtime; only an explicitly-provided field is applied
 * (`null` clears, `undefined` leaves untouched).
 */
export function applyProfileToUser(
  user: User,
  profile: { displayName?: string | null; photoURL?: string | null },
): void {
  const mutable = user as { -readonly [K in keyof User]: User[K] };
  if (profile.displayName !== undefined) mutable.displayName = profile.displayName;
  if (profile.photoURL !== undefined) mutable.photoURL = profile.photoURL;
  const provider0 = user.providerData?.[0] as
    | { -readonly [K in keyof NonNullable<User['providerData']>[number]]: NonNullable<User['providerData']>[number][K] }
    | undefined;
  if (provider0) {
    if (profile.displayName !== undefined) provider0.displayName = profile.displayName;
    if (profile.photoURL !== undefined) provider0.photoURL = profile.photoURL;
  }
}

/**
 * Verify provider config and seed or update an OAuth credential user in the
 * sandbox user pool with linked `providerData` (`providerUserInfo`).
 */
export function resolveOAuthCredentialUser(
  auth: Auth,
  credential: OAuthCredentialPayload,
  options?: { readonly preserveExistingProfile?: boolean },
): { uid: string; isNewUser: boolean } {
  if (!isAcceptedIdentityProviderId(credential.providerId)) {
    throw new FirebaseError('invalid-argument', 'Invalid sandbox operation field: identity.providerId.');
  }
  const hasBlankExplicitUid =
    typeof credential.uid === 'string' && credential.uid.trim().length === 0;
  if (hasBlankExplicitUid) {
    throw new FirebaseError('invalid-argument', 'Invalid sandbox operation field: identity.uid.');
  }
  authSandboxOps.assertAuthProviderEnabled(auth, credential.providerId);
  const targetTenant = normalizeTenantScope(credential.tenantId);
  const existingUsers = authSandboxOps.listUsers(auth);
  let targetUid = credential.uid && credential.uid.trim().length > 0 ? credential.uid : null;
  if (!targetUid && credential.email) {
    const lowerEmail = credential.email.toLowerCase();
    const byEmail = existingUsers.find(
      (u) => u.email?.toLowerCase() === lowerEmail && normalizeTenantScope(u.tenantId) === targetTenant,
    );
    if (byEmail) targetUid = byEmail.uid;
  }
  if (!targetUid) {
    const emailPart = credential.email || 'user';
    if (targetTenant) {
      targetUid = `oauth-${targetTenant}-${credential.providerId}-${emailPart}`;
    } else {
      targetUid = `oauth-${credential.providerId}-${emailPart}`;
    }
  }

  const existing = existingUsers.find((u) => u.uid === targetUid);
  const callerDecidesVerification = credential.emailVerified !== undefined;
  if (existing) {
    assertMatchingTenant(existing, targetTenant);
    if (existing.disabled) {
      throw new FirebaseError(
        'auth/user-disabled',
        'The user account has been disabled by an administrator.',
      );
    }
    // A caller's flag leaves an existing account's flag as stored, except a
    // trusted @gmail.com Google sign-in with emailVerified: true, which
    // overwrites an unverified account (#1814, matching resolveBlockedFederatedIdentity).
    const shouldVerifyEmail =
      !callerDecidesVerification ||
      (credential.emailVerified === true &&
        isTrustedGmailGoogleSignIn(credential.providerId, existing.email));
    authSandboxOps.createSignInCredential(auth, {
      providerId: credential.providerId,
      uid: targetUid,
      verifyEmail: shouldVerifyEmail,
    });
    if (options?.preserveExistingProfile !== true) {
      authSandboxOps.updateUser(auth, targetUid, {
        displayName: credential.displayName ?? existing.displayName,
        email: credential.email ?? existing.email ?? undefined,
      });
      if (credential.photoURL !== undefined) {
        authSandboxOps.updateProfile(auth, targetUid, {
          photoURL: credential.photoURL,
          displayName: credential.displayName ?? existing.displayName,
        });
      }
    }
  } else {
    const createReq: Record<string, unknown> = {
      uid: targetUid,
      email: credential.email ?? undefined,
      displayName: credential.displayName ?? undefined,
      photoUrl: credential.photoURL ?? undefined,
      customClaims: credential.customClaims,
      providerUserInfo: [{ providerId: credential.providerId }],
      emailVerified: credential.emailVerified,
    };
    if (targetTenant !== null) {
      createReq.tenantId = targetTenant;
    }
    authSandboxOps.createUser(auth, createReq as Parameters<typeof authSandboxOps.createUser>[1]);
    // Without a caller's flag, the provider sign-in, not the admin create,
    // decides what the provider vouches for, such as a new Google identity's
    // verified email.
    if (!callerDecidesVerification) {
      authSandboxOps.createSignInCredential(auth, { providerId: credential.providerId, uid: targetUid });
    }
  }
  return { uid: targetUid, isNewUser: !existing };
}
