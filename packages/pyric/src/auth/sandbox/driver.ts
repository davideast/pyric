/** Pyric-only Auth driver for fixtures, host UI, and worker administration. */
import { SandboxError } from 'pyric/sandbox';
import { runInAuthSeedScope } from '../../sandbox/tab-sync/seed-state.js';
import type { AuthActionCode, AuthMailResolver, OutboundAuthMail } from '../sandbox-auth-flow.js';
import {
  listAuthSms as listAuthSmsFromStore,
  sendBlockedAuthSms,
  takeAuthSms as takeAuthSmsFromStore,
  type OutboundAuthSms,
  type SendAuthSmsRequest,
} from './blocking-dispatch.js';
import {
  SandboxBackend,
  type AuthUserRecord,
  type CreateUserRequest,
  type MintSessionRequest,
  type MintedSession,
  type SeedUser,
  type SignInIdentitySpec,
  type UpdateUserRequest,
} from '../sandbox-backend.js';
import {
  clearTestPhoneNumbers as clearTestPhoneNumbersFromStore,
  listTestPhoneNumbers as listTestPhoneNumbersFromStore,
  removeTestPhoneNumber as removeTestPhoneNumberFromStore,
  setTestPhoneNumber as setTestPhoneNumberInStore,
  stagePhoneVerificationCode as stagePhoneVerificationCodeInStore,
  type MockPhoneVerificationSpec,
} from './phone-verification.js';
import { targetOf, type SandboxTarget } from '../target.js';
import type { AvatarMint } from './default-avatar.js';
import {
  getProjectEmailEnumerationProtection,
  setProjectEmailEnumerationProtection,
  subscribeProjectEmailEnumerationProtection,
} from './email-enumeration-protection.js';
import { recordStorePhotoOrigin } from './photo-origin.js';
import {
  TARGET_SYMBOL,
  type Auth,
  type AuthFlowResolver,
  type Unsubscribe,
  type User,
  type UserCredential,
} from '../types.js';

/**
 * Where a served `getAuth` attaches its {@link ServedSandboxHook}. A
 * registered symbol, so a second copy of `pyric` on the page finds the hook
 * the served bundle's copy attached.
 */
export const SERVED_SANDBOX_HOOK: unique symbol = Symbol.for('pyric.auth.servedSandbox');

/** The driver calls a served handle needs, carried to wherever its Auth lives. */
export interface ServedSandboxHook {
  mockSignInResult(result: UserCredential): void;
  setEmailEnumerationProtection?(enabled: boolean): void;
  setTestPhoneNumber?(phoneNumber: string, verificationCode: string): void;
  mockPhoneVerificationCode?(verificationId: string, spec: MockPhoneVerificationSpec): void;
}

function requireSandbox(auth: Auth): SandboxTarget {
  return targetOf(auth);
}

/** The hook attached to the handle itself; one inherited from a prototype is ignored. */
function servedHookOf(auth: Auth): ServedSandboxHook | undefined {
  const isAttached = Object.hasOwn(auth, SERVED_SANDBOX_HOOK);
  if (!isAttached) return undefined;
  return (auth as { [SERVED_SANDBOX_HOOK]?: ServedSandboxHook })[SERVED_SANDBOX_HOOK];
}

/** A handle this copy of the package made. Its own target wins over a hook,
 *  which keeps an in-page hook from calling itself. */
function hasOwnTarget(auth: Auth): boolean {
  return TARGET_SYMBOL in auth;
}

/** Record a served port's HTTP(S) origin on the Auth handle's shared project store. */
export function recordAuthPhotoOrigin(
  auth: Auth,
  origin: string | null | undefined,
): void {
  const store = SandboxBackend.projectStoreOf(requireSandbox(auth).backend);
  recordStorePhotoOrigin(store, origin);
}

export const sandbox = {
  setUser(auth: Auth, user: User | null): void {
    requireSandbox(auth).backend.setCurrentUser(user);
  },

  /**
   * Name the project the minted ID tokens' `iss` and `aud` carry, read at
   * each mint. A host that learns its project later passes a function that
   * reads it; until it returns one, tokens name `pyric-sandbox`.
   */
  setProjectIdSource(auth: Auth, source: () => string | undefined): void {
    requireSandbox(auth).backend.setProjectIdSource(source);
  },

  setAuthFlowResolver(auth: Auth, resolver: AuthFlowResolver | null): void {
    requireSandbox(auth).backend.setResolver(resolver);
  },

  setAuthMailResolver(auth: Auth, resolver: AuthMailResolver | null): void {
    requireSandbox(auth).backend.setMailResolver(resolver);
  },

  takeAuthMail(auth: Auth, email?: string): OutboundAuthMail | null {
    return requireSandbox(auth).backend.takeMail(email);
  },

  listAuthMail(auth: Auth): OutboundAuthMail[] {
    return requireSandbox(auth).backend.listMail();
  },

  sendAuthSms(auth: Auth, request: SendAuthSmsRequest): Promise<OutboundAuthSms> {
    return sendBlockedAuthSms(auth, request);
  },

  takeAuthSms(auth: Auth, phoneNumber?: string): OutboundAuthSms | null {
    return takeAuthSmsFromStore(auth, phoneNumber);
  },

  listAuthSms(auth: Auth): OutboundAuthSms[] {
    return listAuthSmsFromStore(auth);
  },

  setTestPhoneNumber(auth: Auth, phoneNumber: string, verificationCode: string): void {
    const hook = servedHookOf(auth);
    if (hook?.setTestPhoneNumber !== undefined && !hasOwnTarget(auth)) {
      hook.setTestPhoneNumber(phoneNumber, verificationCode);
      return;
    }
    setTestPhoneNumberInStore(auth, phoneNumber, verificationCode);
  },

  removeTestPhoneNumber(auth: Auth, phoneNumber: string): boolean {
    return removeTestPhoneNumberFromStore(auth, phoneNumber);
  },

  clearTestPhoneNumbers(auth: Auth): void {
    clearTestPhoneNumbersFromStore(auth);
  },

  listTestPhoneNumbers(auth: Auth): Array<{ phoneNumber: string; verificationCode: string }> {
    return listTestPhoneNumbersFromStore(auth);
  },

  mockPhoneVerificationCode(
    auth: Auth,
    verificationId: string,
    spec: MockPhoneVerificationSpec,
  ): void {
    const hook = servedHookOf(auth);
    if (hook?.mockPhoneVerificationCode !== undefined && !hasOwnTarget(auth)) {
      hook.mockPhoneVerificationCode(verificationId, spec);
      return;
    }
    stagePhoneVerificationCodeInStore(auth, verificationId, spec);
  },

  mockActionCode(auth: Auth, code: string, spec: AuthActionCode): void {
    requireSandbox(auth).backend.stageActionCode(code, spec);
  },

  listIdentities(auth: Auth) {
    return requireSandbox(auth).backend.listIdentities();
  },

  createSignInCredential(
    auth: Auth,
    request:
      | { providerId: string; uid: string; verifyEmail?: boolean }
      | { providerId: string; spec: SignInIdentitySpec },
  ): UserCredential {
    return requireSandbox(auth).backend.createSignInCredential(request);
  },

  mockSignInResult(auth: Auth, result: UserCredential): void {
    const providerId = result.providerId;
    const hasProvider = typeof providerId === 'string' && providerId.trim() !== '';
    if (!hasProvider) {
      throw new SandboxError(
        'invalid-argument',
        'sandbox.mockSignInResult: result.providerId is required so the next signInWithPopup / signInWithCredential call can match.',
      );
    }
    const uid = result.user?.uid;
    const hasUid = typeof uid === 'string' && uid.trim() !== '';
    if (!hasUid) {
      throw new SandboxError(
        'invalid-argument',
        'sandbox.mockSignInResult: result.user.uid must be a non-empty string.',
      );
    }
    const hook = servedHookOf(auth);
    const forwardsToHook = hook !== undefined && !hasOwnTarget(auth);
    if (forwardsToHook) {
      hook.mockSignInResult(result);
      return;
    }
    requireSandbox(auth).backend.setMockResult(providerId, result);
  },

  seedUsers(auth: Auth, users: ReadonlyArray<SeedUser>): void {
    const target = requireSandbox(auth);
    runInAuthSeedScope(target.sandbox, () => {
      target.backend.seedUsers(users);
    });
  },

  exportUsers(auth: Auth): SeedUser[] {
    return requireSandbox(auth).backend.exportUsers();
  },

  /** `sessionKey` resumes the session a reloaded page held, with the
   *  authentication time it had, as the backend's `restoreSession` does. */
  restoreSession(auth: Auth, uid: string, sessionKey?: string): User {
    return requireSandbox(auth).backend.restoreSession(uid, sessionKey);
  },

  /** Read `Auth.tenantId` without going through the handle's own property,
   *  for a host capturing the tenant scope alongside a signed-in uid (a
   *  process boundary has no live `Auth` object to read it from later). */
  getTenantId(auth: Auth): string | null {
    return requireSandbox(auth).backend.getTenantId();
  },

  /** Write `Auth.tenantId` without a sign-in, the seam a host uses to put
   *  a captured tenant scope back once {@link restoreSession} has restored
   *  the uid it was captured alongside. */
  setTenantId(auth: Auth, tenantId: string | null): void {
    requireSandbox(auth).backend.setTenantId(tenantId);
  },

  mintSession(auth: Auth, request: MintSessionRequest): MintedSession {
    return requireSandbox(auth).backend.mintDetachedSession(request);
  },

  /**
   * The provider the app session signed in through: `password`, `anonymous`,
   * `custom`, or a federated provider id such as `google.com`.
   * The same value `IdTokenResult.signInProvider` carries, so a reporter that
   * labels a session keeps no second copy of it. `null` when signed out.
   */
  signInProvider(auth: Auth): string | null {
    return requireSandbox(auth).backend.getCurrentSignInProvider();
  },

  listUsers(auth: Auth): AuthUserRecord[] {
    return requireSandbox(auth).backend.listUsers();
  },

  createUser(auth: Auth, request: CreateUserRequest): AuthUserRecord {
    return requireSandbox(auth).backend.createUser(request);
  },

  updateUser(auth: Auth, uid: string, update: UpdateUserRequest): AuthUserRecord {
    return requireSandbox(auth).backend.updateUser(uid, update);
  },

  updateProfile(
    auth: Auth,
    uid: string,
    profile: { displayName?: string | null; photoURL?: string | null },
  ): AuthUserRecord {
    return requireSandbox(auth).backend.updateProfileByUid(uid, profile);
  },

  deleteUser(auth: Auth, uid: string): void {
    requireSandbox(auth).backend.deleteUser(uid);
  },

  clearUsers(auth: Auth): void {
    requireSandbox(auth).backend.clearUsers();
  },

  subscribeUsers(auth: Auth, callback: () => void): Unsubscribe {
    return requireSandbox(auth).backend.subscribeUsers(callback);
  },

  /**
   * Which sign-in providers are enabled, keyed by provider id.
   *
   * The whole-state form, beside {@link getAuthProviderConfig}'s listing: it
   * is what a capture writes down and what {@link restoreProviderConfig} takes
   * back, so a state capture reaches the account store through this namespace
   * rather than through the backend handle.
   */
  exportProviderConfig(auth: Auth): Record<string, boolean> {
    return requireSandbox(auth).backend.exportProviderConfig();
  },

  /** Replace the provider configuration with exactly the one given. */
  restoreProviderConfig(auth: Auth, config: Record<string, boolean>): void {
    requireSandbox(auth).backend.restoreProviderConfig(config);
  },

  getAuthProviderConfig(auth: Auth): Array<{ providerId: string; enabled: boolean }> {
    return requireSandbox(auth).backend.listProviderConfig();
  },

  setAuthProviderConfig(auth: Auth, providerId: string, enabled: boolean): void {
    requireSandbox(auth).backend.setProviderConfig(providerId, enabled);
  },

  assertAuthProviderEnabled(auth: Auth, providerId: string): void {
    requireSandbox(auth).backend.assertProviderEnabled(providerId);
  },

  delegateProviderEnforcement(auth: Auth, delegated: boolean): void {
    requireSandbox(auth).backend.setProviderEnforcementDelegated(delegated);
  },

  /**
   * Replace the mint that assigns a default `photoURL` to federated-provider
   * users at creation. The built-in mint returns a deterministic SVG data URI;
   * a served host installs one that returns its avatar route, and a host with
   * avatars turned off installs `() => null` for Firebase's own no-photo
   * behaviour. Install it during boot: the minted value is stored on each
   * record as it is created.
   */
  setAvatarMint(auth: Auth, mint: AvatarMint): void {
    requireSandbox(auth).backend.setAvatarMint(mint);
  },

  subscribeAuthProviderConfig(auth: Auth, callback: () => void): Unsubscribe {
    return requireSandbox(auth).backend.subscribeProviderConfig(callback);
  },

  /**
   * Whether project-level Email Enumeration Protection is enabled (`true` by
   * default, matching Firebase Auth / Identity Platform for new projects).
   */
  getEmailEnumerationProtection(auth: Auth): boolean {
    const store = SandboxBackend.projectStoreOf(requireSandbox(auth).backend);
    return getProjectEmailEnumerationProtection(store);
  },

  /**
   * Toggle project-level Email Enumeration Protection (`true` by default).
   * When `true`, password sign-in and credential reauthentication reject
   * unknown emails and wrong passwords with `auth/invalid-credential` and
   * `sendPasswordResetEmail` resolves silently for unknown emails; when
   * `false`, unknown emails reject with `auth/user-not-found` and wrong
   * passwords reject with `auth/wrong-password`.
   */
  setEmailEnumerationProtection(auth: Auth, enabled: boolean): void {
    if (typeof enabled !== 'boolean') {
      throw new SandboxError(
        'invalid-argument',
        'sandbox.setEmailEnumerationProtection: enabled must be a boolean.',
      );
    }
    const hook = servedHookOf(auth);
    const forwardSet = hook?.setEmailEnumerationProtection;
    if (forwardSet !== undefined && !hasOwnTarget(auth)) {
      forwardSet.call(hook, enabled);
      return;
    }
    const store = SandboxBackend.projectStoreOf(requireSandbox(auth).backend);
    setProjectEmailEnumerationProtection(store, enabled);
  },

  subscribeEmailEnumerationProtection(auth: Auth, callback: () => void): Unsubscribe {
    const store = SandboxBackend.projectStoreOf(requireSandbox(auth).backend);
    return subscribeProjectEmailEnumerationProtection(store, callback);
  },
};
