/**
 * The bundle the import map serves for `firebase/auth`.
 *
 * DUAL-PATH (Phase 3c): when a SharedWorker is available, auth routes to the
 * ONE worker-hosted sandbox — shared user pool + data, PER-TAB sessions
 * (#754: each tab signs in as its own user). Otherwise it runs against the
 * in-page sandbox — the unchanged fallback. Branch picked ONCE at load
 * (`useWorker`).
 *
 * PROVIDER SIGN-IN: the picker UI lives in-page, but its controller is
 * backend-free. In worker mode it lists identities from the worker and returns
 * a plain credential to `auth.acceptIdentity`; no page-local Auth handle signs
 * in or seeds a user. Email/password + anonymous also go straight to the
 * worker. The COMPLETE surface is exported on both paths (import-time parity).
 */
// Pull in page-level dev UI (sign-in helper and runtime chip). Decoupled from
// runtime.js so evaluating firebase/auth in a Service Worker has no top-level await.
import './init.js';
import * as ipAuth from 'pyric/auth';
import { getAuth as pyricGetAuth, setPersistence as pyricSetPersistence } from 'pyric/auth';
import * as wcRaw from '../worker/client.js';
import { acceptProviderCredential, clientUserSessionKey, restorePortSession, stageSignInResult, type ClientUser } from '../worker/client.js';
import { mockWorkerPhoneVerificationCode, setWorkerTestPhoneNumber } from '../worker/client/auth-phone.js';
import { consumeStagedSignIn } from '../worker/client/auth-staged.js';
import {
  assertOrRecordAuthInitOptions,
  recordDefaultAuthInitOptions,
  resolveInitializeAuthPersistence,
  resolvePersistenceMode,
  SERVED_SANDBOX_HOOK,
  sessionKeyOf,
  type ResolvedPersistenceConfig,
  type ServedSandboxHook,
} from 'pyric/auth/internal';
import { useWorker } from './worker-runtime.js';
import { sessionStoreForApp } from './app-session-store.js';
import { helperCustomClaims } from './auth-helper-core.js';
import { resolveServeAuthFlow } from './auth-helper-runtime.js';
import { getApp, type FirebaseApp } from 'pyric/app';
import { registerAppCleanup } from 'pyric/app/internal';
import { workerClientForApp } from './app-client.js';
import { registerActiveAuth } from './active-auth.js';
import { beforeAuthStateChanged as unavailableBeforeAuthStateChanged } from './unsupported/auth.js';
import { afterPageBackend, runAfterPageBackend, subscribeAfterPageBackend } from './page-backend-wait.js';
import { markServiceUsed } from './service-use.js';
import { wireAuthTabSync } from './tab-sync-wiring.js';

// Worker-client auth, cast to the canonical pyric/auth surface for the picked
// bindings (same names + shapes). Provider-bridge specifics are explicit below.
const wc = wcRaw as unknown as typeof ipAuth;

/** Observers + email/anon sign-in: worker-client or in-page. */
const A = useWorker ? wc : ipAuth;

// In-page calls wait for a pending in-page backend load (#2039); see ./page-backend-wait.ts.
export const onAuthStateChanged = (
  useWorker ? wc.onAuthStateChanged : subscribeAfterPageBackend(ipAuth.onAuthStateChanged)
) as typeof ipAuth.onAuthStateChanged;
export const onIdTokenChanged = (
  useWorker ? wc.onIdTokenChanged : subscribeAfterPageBackend(ipAuth.onIdTokenChanged)
) as typeof ipAuth.onIdTokenChanged;
export const getIdTokenResult = ipAuth.getIdTokenResult;
export const getIdToken = ipAuth.getIdToken;
export const getAdditionalUserInfo = ipAuth.getAdditionalUserInfo;
/**
 * Worker mode: the gate can't run before a worker-committed transition
 * (see `worker/client.ts`'s `beforeAuthStateChanged` doc) — registering
 * throws immediately rather than silently accepting a no-op callback.
 * In-page mode: full block-and-abort semantics via `pyric/auth`.
 */
export const beforeAuthStateChanged = (useWorker ? unavailableBeforeAuthStateChanged : ipAuth.beforeAuthStateChanged) as typeof ipAuth.beforeAuthStateChanged;
export const signInAnonymously = (
  useWorker ? wc.signInAnonymously : afterPageBackend(ipAuth.signInAnonymously)
) as typeof ipAuth.signInAnonymously;
export const signInWithCustomToken = (
  useWorker ? wc.signInWithCustomToken : afterPageBackend(ipAuth.signInWithCustomToken)
) as typeof ipAuth.signInWithCustomToken;
export const signInWithEmailAndPassword = (
  useWorker ? wc.signInWithEmailAndPassword : afterPageBackend(ipAuth.signInWithEmailAndPassword)
) as typeof ipAuth.signInWithEmailAndPassword;
export const createUserWithEmailAndPassword = (
  useWorker ? wc.createUserWithEmailAndPassword : afterPageBackend(ipAuth.createUserWithEmailAndPassword)
) as typeof ipAuth.createUserWithEmailAndPassword;
export const signOut = (useWorker ? wc.signOut : afterPageBackend(ipAuth.signOut)) as typeof ipAuth.signOut;
export const connectAuthEmulator = A.connectAuthEmulator;
export const switchAuthLens = A.switchAuthLens;
export const getAuthLens = A.getAuthLens;
export const onAuthLensChanged = A.onAuthLensChanged;

/**
 * `updateProfile(user, { displayName?, photoURL? })` — updates the signed-in
 * user's profile on the picked path (worker or in-page). Both `wc` and `ipAuth`
 * export a top-level `updateProfile`; cast to the canonical `pyric/auth` shape.
 * (Fixes #746: the served `firebase/auth` entry didn't re-export this at all.)
 */
export const updateProfile = (useWorker ? wc.updateProfile : afterPageBackend(ipAuth.updateProfile)) as typeof ipAuth.updateProfile;

// ── Provider value classes + persistence markers — path-independent ───────
export const GoogleAuthProvider = ipAuth.GoogleAuthProvider;
export const EmailAuthProvider = ipAuth.EmailAuthProvider;
export const FacebookAuthProvider = ipAuth.FacebookAuthProvider;
export const GithubAuthProvider = ipAuth.GithubAuthProvider;
export const OAuthProvider = ipAuth.OAuthProvider;
export const browserLocalPersistence = ipAuth.browserLocalPersistence;
export const browserSessionPersistence = ipAuth.browserSessionPersistence;
export const inMemoryPersistence = ipAuth.inMemoryPersistence;

// ── getAuth — worker-backed auth (reusing the shared worker port) or in-page.
const workerAuthByApp = new WeakMap<FirebaseApp, ReturnType<typeof pyricGetAuth>>();
const persistenceWired = new WeakSet<FirebaseApp>();

function wireAppPersistence(
  app: FirebaseApp,
  auth: ReturnType<typeof pyricGetAuth>,
  initialPersistence?: ResolvedPersistenceConfig,
): void {
  if (persistenceWired.has(app)) return;
  persistenceWired.add(app);
  const store = sessionStoreForApp(app);
  if (initialPersistence !== undefined) {
    store.setInitialMode(initialPersistence.mode);
  }
  const restoreModes = initialPersistence?.restoreModes;
  const allowsRestore = restoreModes === undefined || restoreModes.size > 0;
  if (useWorker) {
    if (initialPersistence !== undefined) {
      void (wc.setPersistence as typeof pyricSetPersistence)(auth, {
        type: initialPersistence.mode,
      });
    }
    if (allowsRestore) {
      restoreWorkerSession(auth, store, restoreModes);
    }
    saveSessionChanges(auth, store);
    return;
  }
  // The restore needs the saved accounts and session records, so it waits for them.
  let cleanedUp = false;
  let disableTabSync: (() => void) | null = null;
  registerAppCleanup(app, () => {
    cleanedUp = true;
    disableTabSync?.();
    disableTabSync = null;
  });
  runAfterPageBackend(() => {
    if (cleanedUp) return;
    if (allowsRestore) {
      restoreInPageSession(auth, store, restoreModes);
    }
    saveSessionChanges(auth, store);
    if (typeof BroadcastChannel !== 'undefined') {
      disableTabSync = wireAuthTabSync(auth, ipAuth.sandbox, {
        session: {
          scope: { apiKey: app.options.apiKey, appName: app.name },
          onAuthStateChanged: ipAuth.onAuthStateChanged,
          restoreSession: (target, uid, sessionKey) => {
            ipAuth.sandbox.restoreSession(target, uid, sessionKey);
          },
          getSessionKey: (user) => sessionKeyOf(user as ipAuth.User),
          signOut: ipAuth.signOut,
          getPersistenceMode: () => store.getMode(),
        },
      });
    }
  });
}

type AppSessionStore = ReturnType<typeof sessionStoreForApp>;

function restoreWorkerSession(
  auth: ReturnType<typeof pyricGetAuth>,
  store: AppSessionStore,
  restoreModes?: ReadonlySet<'LOCAL' | 'SESSION'>,
): void {
  const stored = store.load(restoreModes);
  if (!stored) return;
  // Posting restore before listener registration preserves FIFO ordering on
  // this app's MessagePort, so the initial listener value is the restore.
  // A host that cannot answer now leaves the stored session for the next load.
  void restorePortSession(auth as never, stored.uid, undefined, undefined, stored.sessionKey).then(
    (user) => {
      if (!user) store.clearActive();
    },
    (error: unknown) => console.warn('[pyric] session restore failed:', error instanceof Error ? error.message : String(error)),
  );
}

function restoreInPageSession(
  auth: ReturnType<typeof pyricGetAuth>,
  store: AppSessionStore,
  restoreModes?: ReadonlySet<'LOCAL' | 'SESSION'>,
): void {
  const stored = store.load(restoreModes);
  if (!stored) return;
  try {
    ipAuth.sandbox.restoreSession(auth, stored.uid, stored.sessionKey);
  } catch {
    store.clearActive();
  }
}

function saveSessionChanges(auth: ReturnType<typeof pyricGetAuth>, store: AppSessionStore): void {
  A.onAuthStateChanged(auth, (user) => {
    if (store.getMode() === 'NONE') return;
    if (user) store.save(user.uid, storedSessionKey(user));
    else store.clearActive();
  });
}

/**
 * Attach the hook `pyric/auth`'s `sandbox.mockSignInResult` uses on a handle it
 * didn't make (#1466). Fixed once attached: not writable, not configurable.
 */
function attachServedSandboxHook(
  handle: ReturnType<typeof pyricGetAuth>,
  hook: ServedSandboxHook,
): void {
  const isAttached = Object.hasOwn(handle, SERVED_SANDBOX_HOOK);
  if (isAttached) return;
  Object.defineProperty(handle, SERVED_SANDBOX_HOOK, { value: hook, writable: false, configurable: false });
}

const authStateReadyAttached = new WeakSet<object>();

function attachServedInPageAuthStateReady(handle: ReturnType<typeof pyricGetAuth>): void {
  if (authStateReadyAttached.has(handle)) {
    return;
  }
  authStateReadyAttached.add(handle);
  const baseAuthStateReady = handle.authStateReady.bind(handle);
  const wrapped = afterPageBackend(() => baseAuthStateReady());
  Object.defineProperty(handle, 'authStateReady', {
    value: wrapped,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function resolveServedAuth(
  resolved: FirebaseApp,
  initialPersistence?: ResolvedPersistenceConfig,
): ReturnType<typeof pyricGetAuth> {
  markServiceUsed();
  if (!useWorker) {
    const handle = pyricGetAuth(resolved);
    // A page whose pyric/auth is another copy stages through this bundle's own.
    attachServedSandboxHook(handle, {
      mockSignInResult: (result) => ipAuth.sandbox.mockSignInResult(handle, result),
      setEmailEnumerationProtection: (enabled) => ipAuth.sandbox.setEmailEnumerationProtection(handle, enabled),
      setTestPhoneNumber: (phoneNumber, verificationCode) =>
        ipAuth.sandbox.setTestPhoneNumber(handle, phoneNumber, verificationCode),
      mockPhoneVerificationCode: (verificationId, spec) =>
        ipAuth.sandbox.mockPhoneVerificationCode(handle, verificationId, spec),
    });
    wireAppPersistence(resolved, handle, initialPersistence);
    attachServedInPageAuthStateReady(handle);
    const releaseActiveAuth = registerActiveAuth(handle);
    registerAppCleanup(resolved, releaseActiveAuth);
    return handle;
  }
  const existing = workerAuthByApp.get(resolved);
  if (existing) return existing;
  const client = workerClientForApp(resolved);
  const handle = Object.assign(wc.getAuth(client as never), {
    app: resolved,
  }) as unknown as ReturnType<typeof pyricGetAuth>;
  attachServedSandboxHook(handle, {
    mockSignInResult: (result) => stageSignInResult(handle as never, result),
    setEmailEnumerationProtection: (enabled) => {
      void wcRaw.setEmailEnumerationProtection(handle as never, enabled);
    },
    setTestPhoneNumber: (phoneNumber, verificationCode) => {
      setWorkerTestPhoneNumber(handle as never, phoneNumber, verificationCode);
    },
    mockPhoneVerificationCode: (verificationId, spec) => {
      mockWorkerPhoneVerificationCode(handle as never, verificationId, spec);
    },
  });
  workerAuthByApp.set(resolved, handle);
  wireAppPersistence(resolved, handle, initialPersistence);
  const releaseActiveAuth = registerActiveAuth(handle);
  // Match Firebase's cached-service lifecycle: getAuth(deletedApp) still
  // returns its existing handle, but that handle no longer joins chip fan-out.
  registerAppCleanup(resolved, releaseActiveAuth);
  return handle;
}

export const getAuth = ((app?: FirebaseApp) => {
  const resolved = app ?? getApp();
  recordDefaultAuthInitOptions(resolved);
  return resolveServedAuth(resolved);
}) as typeof pyricGetAuth;

/** The session key the signed-in user carries: from the worker on the worker
 *  path, from the in-page engine otherwise. */
function storedSessionKey(user: unknown): string | undefined {
  return useWorker ? clientUserSessionKey(user as ClientUser) : sessionKeyOf(user as ipAuth.User);
}

/** `setPersistence`: selects which web storage holds THIS TAB's session (and
 *  migrates the current one). On the worker path the record is still client-
 *  side (#754 -- per-port sessions restore via `auth.restorePortSession`); the
 *  RPC just keeps the worker's surface-parity mode in sync. */
export const setPersistence = (
  useWorker
    ? (async (
        auth: Parameters<typeof pyricSetPersistence>[0],
        persistence: Parameters<typeof pyricSetPersistence>[1],
      ) => {
        const mode = resolvePersistenceMode(persistence, 'setPersistence');
        const store = sessionStoreForApp(auth.app ?? getApp());
        store.setMode(mode);
        if (auth.currentUser && mode !== 'NONE') {
          store.save(auth.currentUser.uid, storedSessionKey(auth.currentUser));
        }
        return (wc.setPersistence as typeof pyricSetPersistence)(auth, { type: mode });
      })
    : afterPageBackend(async (
        auth: Parameters<typeof pyricSetPersistence>[0],
        persistence: Parameters<typeof pyricSetPersistence>[1],
      ) => {
        const mode = resolvePersistenceMode(persistence, 'setPersistence');
        const store = sessionStoreForApp(auth.app ?? getApp());
        store.setMode(mode);
        if (auth.currentUser && mode !== 'NONE') {
          store.save(auth.currentUser.uid, storedSessionKey(auth.currentUser));
        }
        return pyricSetPersistence(auth, persistence);
      })
) as typeof pyricSetPersistence;

// ── Provider sign-in (popup/redirect) — the in-page→worker bridge ─────────

/**
 * Resolve a provider identity through the backend-free ServeAuthHelper, then
 * hand it to the worker with the custom claims of the identity the helper
 * resolved (see `helperCustomClaims`).
 *
 * Enforcement lives at the hand-off: `auth.acceptIdentity` gates against the
 * WORKER's provider config and rejects `auth/operation-not-allowed` for a
 * disabled provider (matching prod, where the popup opens and the error
 * surfaces after the interaction).
 */
async function bridgeProviderSignIn(
  auth: Parameters<typeof ipAuth.signInWithPopup>[0],
  provider: Parameters<typeof ipAuth.signInWithPopup>[1],
  kind: 'popup' | 'redirect',
): Promise<unknown> {
  const providerId = (provider as { providerId?: string }).providerId ?? 'oidc';
  const staged = await consumeStagedSignIn(auth as never, providerId);
  if (staged !== null) {
    return staged;
  }
  const cred = await resolveServeAuthFlow(
    { providerId, authType: 'signIn' },
    kind,
  );
  const customClaims = helperCustomClaims(cred);
  return acceptProviderCredential(auth as never, {
    uid: cred.user.uid,
    email: cred.user.email,
    displayName: cred.user.displayName,
    photoURL: cred.user.photoURL ?? null,
    customClaims,
    providerId,
  });
}

export const signInWithPopup = (
  useWorker
    ? (auth: Parameters<typeof ipAuth.signInWithPopup>[0], provider: Parameters<typeof ipAuth.signInWithPopup>[1]) =>
        bridgeProviderSignIn(auth, provider, 'popup')
    : afterPageBackend(ipAuth.signInWithPopup)
) as typeof ipAuth.signInWithPopup;

/**
 * `signInWithRedirect` over the worker resolves like popup — the pyric
 * emulator helper does not actually navigate, so the identity is picked + the
 * worker signs in immediately. The result is delivered through the sign-in +
 * `onAuthStateChanged`; `getRedirectResult` returns null on the worker path
 * (there is no deferred post-navigation result to replay). v1 behavior.
 */
export const signInWithRedirect = (
  useWorker
    ? (auth: Parameters<typeof ipAuth.signInWithRedirect>[0], provider: Parameters<typeof ipAuth.signInWithRedirect>[1]) =>
        bridgeProviderSignIn(auth, provider, 'redirect')
    : afterPageBackend(ipAuth.signInWithRedirect)
) as typeof ipAuth.signInWithRedirect;

export const getRedirectResult = (
  useWorker
    ? async (_auth?: unknown) => null
    : afterPageBackend(ipAuth.getRedirectResult)
) as typeof ipAuth.getRedirectResult;

/** Direct credential sign-in: unsupported over the worker in v1 (the
 *  worker-client rejects with a clear error); in-page passes through. */
export const signInWithCredential = (
  useWorker ? wc.signInWithCredential : afterPageBackend(ipAuth.signInWithCredential)
) as typeof ipAuth.signInWithCredential;

/** `initializeAuth(app, deps?)` -- shares the `getAuth(app)` handle while
 *  applying `deps.persistence` on first init and enforcing
 *  `auth/already-initialized` when re-called with mismatched `deps`. */
export const initializeAuth = ((app?: unknown, deps?: unknown) => {
  const resolved = (app as FirebaseApp | undefined) ?? getApp();
  if (!useWorker) {
    const handle = ipAuth.initializeAuth(resolved, deps);
    const initialPersistence = resolveInitializeAuthPersistence(deps);
    markServiceUsed();
    attachServedSandboxHook(handle, {
      mockSignInResult: (result) => ipAuth.sandbox.mockSignInResult(handle, result),
      setEmailEnumerationProtection: (enabled) => ipAuth.sandbox.setEmailEnumerationProtection(handle, enabled),
      setTestPhoneNumber: (phoneNumber, verificationCode) =>
        ipAuth.sandbox.setTestPhoneNumber(handle, phoneNumber, verificationCode),
      mockPhoneVerificationCode: (verificationId, spec) =>
        ipAuth.sandbox.mockPhoneVerificationCode(handle, verificationId, spec),
    });
    wireAppPersistence(resolved, handle, initialPersistence);
    attachServedInPageAuthStateReady(handle);
    const releaseActiveAuth = registerActiveAuth(handle);
    registerAppCleanup(resolved, releaseActiveAuth);
    return handle;
  }
  const firstInit = assertOrRecordAuthInitOptions(resolved, deps);
  if (!firstInit) {
    return resolveServedAuth(resolved);
  }
  const initialPersistence = resolveInitializeAuthPersistence(deps);
  return resolveServedAuth(resolved, initialPersistence);
}) as typeof ipAuth.initializeAuth;

/** `useDeviceLanguage(auth)` — accepted no-op (no device locale in the served
 *  sandbox). Path-independent. */
export const useDeviceLanguage = ((_auth?: unknown) => {}) as typeof ipAuth.useDeviceLanguage;

export const deleteUser = (
  useWorker ? wc.deleteUser : ipAuth.deleteUser
) as typeof ipAuth.deleteUser;
export const updateEmail = (
  useWorker ? wc.updateEmail : ipAuth.updateEmail
) as typeof ipAuth.updateEmail;
export const updatePassword = (
  useWorker ? wc.updatePassword : ipAuth.updatePassword
) as typeof ipAuth.updatePassword;
export const reload = (
  useWorker ? wc.reload : ipAuth.reload
) as typeof ipAuth.reload;
export const updateCurrentUser = (
  useWorker ? wc.updateCurrentUser : afterPageBackend(ipAuth.updateCurrentUser)
) as typeof ipAuth.updateCurrentUser;

export {
  ActionCodeOperation,
  ActionCodeURL,
  AuthCredential,
  AuthErrorCodes,
  EmailAuthCredential,
  FactorId,
  OAuthCredential,
  OperationType,
  ProviderId,
  SAMLAuthProvider,
  SignInMethod,
  TwitterAuthProvider,
  browserCookiePersistence,
  browserPopupRedirectResolver,
  debugErrorMap,
  indexedDBLocalPersistence,
  parseActionCodeURL,
  prodErrorMap,
} from 'pyric/auth';

export { linkWithCredential, linkWithPopup, linkWithRedirect, unlink } from './auth-linking.js';
export {
  getMultiFactorResolver,
  multiFactor,
  PhoneMultiFactorGenerator,
  TotpMultiFactorGenerator,
  TotpSecret,
} from './auth-mfa.js';
export { reauthenticateWithCredential, reauthenticateWithPopup, reauthenticateWithRedirect } from './auth-reauthentication.js';
export { sendPasswordResetEmail, sendEmailVerification, verifyBeforeUpdateEmail, applyActionCode,
  checkActionCode, verifyPasswordResetCode, confirmPasswordReset, sendSignInLinkToEmail,
  signInWithEmailLink, isSignInWithEmailLink } from './auth-action-codes.js';
export {
  initializeRecaptchaConfig,
  linkWithPhoneNumber,
  PhoneAuthCredential,
  PhoneAuthProvider,
  reauthenticateWithPhoneNumber,
  RecaptchaVerifier,
  signInWithPhoneNumber,
} from './auth-phone.js';
export * from './unsupported/auth.js';
