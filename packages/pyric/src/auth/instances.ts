/** Auth instance ownership: one handle/session per app over one project store. */
import type { FirebaseApp } from '../app/types.js';
import type { Sandbox } from 'pyric/sandbox';
import {
  defaultClientApp,
  resolveClientApp,
  type ClientAppRuntime,
} from '../sandbox/internal/client-app.js';
import { makeAuthError } from './auth-errors.js';
import { recordBackendAppName, recordBackendAuthHandle } from './mfa-store.js';
import { SandboxBackend } from './sandbox-backend.js';
import { registerAuthPersistence } from './sandbox/persistence.js';
import {
  resolveInitializeAuthPersistence,
  type ResolvedPersistenceConfig,
} from './sandbox/persistence-options.js';
// The package specifier, as the backend imports it, so the registry is the
// one module instance `pyric-admin` reads.
import { getClock } from '../sandbox/clock.js';
import { registerAuthAccounts } from '../sandbox/internal/auth-accounts.js';
import { notifyAuthUsersChanged } from '../sandbox/tab-sync/bridges.js';
import { isInAuthSeedScope, recordAuthUserPoolActivity } from '../sandbox/tab-sync/seed-state.js';
import { ensureAuthTabSyncBridgeRegistered } from './sandbox/tab-sync-bridge.js';
import {
  getProjectEmailEnumerationProtection,
  setProjectEmailEnumerationProtection,
} from './sandbox/email-enumeration-protection.js';
import {
  accountHistory,
  accountStanding,
  createAuthProjectStore,
  forgetAccountHistory,
  replayAccountHistory,
  revokeTokensAt,
  type AuthProjectStore,
} from './sandbox/project-store.js';
import { signOut } from './sign-in.js';
import { onAuthStateChanged } from './user-lifecycle.js';
import { targetOf, type SandboxTarget, type Target } from './target.js';
import { TARGET_SYMBOL, type AppAuth, type Auth, type User } from './types.js';

const sandboxBackends = new WeakMap<Sandbox, SandboxBackend>();
const projectStores = new WeakMap<Sandbox, AuthProjectStore>();
const sandboxHandles = new WeakMap<Sandbox, Auth>();
const initializedOptions = new WeakMap<object, unknown>();

const SANDBOX_PROJECT_ID_READERS_KEY = Symbol.for('pyric.auth.sandboxProjectIdReaders');

function sandboxProjectIdReaders(): WeakMap<object, () => string | undefined> {
  const host = globalThis as Record<symbol, unknown>;
  const existing = host[SANDBOX_PROJECT_ID_READERS_KEY];
  if (existing instanceof WeakMap) {
    return existing as WeakMap<object, () => string | undefined>;
  }
  const created = new WeakMap<object, () => string | undefined>();
  host[SANDBOX_PROJECT_ID_READERS_KEY] = created;
  return created;
}

/**
 * Read the configured Auth project ID on `sandbox` (from a client
 * `FirebaseApp` or `setProjectIdSource`) without creating a store or mutating
 * sandbox state. Returns `undefined` when no project ID is configured.
 */
export function sandboxAuthProjectId(sandbox: Sandbox): string | undefined {
  const reader = sandboxProjectIdReaders().get(sandbox);
  if (reader === undefined) {
    return undefined;
  }
  const resolved = reader();
  if (typeof resolved === 'string' && resolved.length > 0) {
    return resolved;
  }
  return undefined;
}

function deepEqualInitOptions(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) {
    return false;
  }
  if (Array.isArray(left) !== Array.isArray(right)) {
    return false;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) {
      return false;
    }
    return left.every((item, idx) => deepEqualInitOptions(item, right[idx]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every((key) => deepEqualInitOptions(leftRecord[key], rightRecord[key]));
}

export function recordDefaultAuthInitOptions(owner: object): void {
  if (!initializedOptions.has(owner)) {
    initializedOptions.set(owner, {});
  }
}

export function assertOrRecordAuthInitOptions(owner: object, deps: unknown): boolean {
  const normalized = deps ?? {};
  if (initializedOptions.has(owner)) {
    const initial = initializedOptions.get(owner);
    if (!deepEqualInitOptions(initial, normalized)) {
      throw makeAuthError(
        'auth/already-initialized',
        'initializeAuth() has already been called with different options. To avoid this error, call initializeAuth() with the same options as when it was originally called, or call getAuth() to return the already initialized instance.',
      );
    }
    return false;
  }
  resolveInitializeAuthPersistence(deps);
  initializedOptions.set(owner, normalized);
  return true;
}

function projectStoreFor(sandbox: Sandbox): AuthProjectStore {
  registerAuthBridge();
  let store = projectStores.get(sandbox);
  if (!store) {
    const created = createAuthProjectStore();
    store = created;
    projectStores.set(sandbox, created);
    created.userDbSubscribers.add(() => {
      const isSeed = isInAuthSeedScope(sandbox);
      recordAuthUserPoolActivity(sandbox, isSeed);
      notifyAuthUsersChanged(sandbox, isSeed);
    });
    sandboxProjectIdReaders().set(sandbox, () => created.projectId());
    // Admin adapters answer about these accounts through the shared foundation.
    registerAuthAccounts(sandbox, {
      standing: (uid) => accountStanding(created, uid),
      revokeRefreshTokens: (uid) => {
        revokeTokensAt(created, uid, getClock(sandbox).now());
        // The account changed: persistence saves the revocation (#2018).
        notifyUserDb(created);
      },
      emailEnumerationProtection: () => getProjectEmailEnumerationProtection(created),
      setEmailEnumerationProtection: (enabled) => setProjectEmailEnumerationProtection(created, enabled),
      forgetHistory: () => forgetAccountHistory(created),
      history: () => accountHistory(created),
      replayHistory: (history) => replayAccountHistory(created, history),
    });
  }
  return store;
}

/** Tell the account store's subscribers, persistence among them, that an account changed. */
function notifyUserDb(store: AuthProjectStore): void {
  for (const subscriber of [...store.userDbSubscribers]) {
    try {
      subscriber();
    } catch {
      // Observational, as the backend's own notifications are.
    }
  }
}

function backendFor(
  sandbox: Sandbox,
  initialPersistence?: ResolvedPersistenceConfig,
): SandboxBackend {
  let backend = sandboxBackends.get(sandbox);
  if (!backend) {
    const store = projectStoreFor(sandbox);
    backend = new SandboxBackend(sandbox, sandbox, store);
    if (initialPersistence !== undefined) {
      backend.setPersistenceMode(initialPersistence.mode);
    }
    sandboxBackends.set(sandbox, backend);
    registerAuthPersistence(
      sandbox,
      backend,
      sandbox,
      store,
      '[DEFAULT]',
      initialPersistence?.restoreModes,
    );
  }
  return backend;
}

function backendForApp(
  app: FirebaseApp,
  runtime: ClientAppRuntime,
  initialPersistence?: ResolvedPersistenceConfig,
): SandboxBackend {
  return runtime.service('auth/backend', () => {
    const { sandbox, session } = runtime;
    const store = projectStoreFor(sandbox);
    // The app's project names the minted ID tokens' `iss` and `aud`, as
    // production's tokens name the project the app signs in to.
    const projectId = app.options.projectId;
    if (typeof projectId === 'string' && projectId.length > 0) store.projectId = () => projectId;
    // Firebase apps always own their Auth middleware lifecycle, including the
    // default app whose session host happens to be the sandbox itself. The
    // bare `getAuth(sandbox)` API keeps its separate sandbox-lifetime backend.
    const backend = new SandboxBackend(
      sandbox,
      session,
      store,
      (cleanup) => { runtime.onDelete(cleanup); },
    );
    if (initialPersistence !== undefined) {
      backend.setPersistenceMode(initialPersistence.mode);
    }
    runtime.onDelete(
      registerAuthPersistence(
        sandbox,
        backend,
        session,
        store,
        app.name,
        initialPersistence?.restoreModes,
      ),
    );
    return backend;
  });
}

function resolveAuthHandle(
  target: Sandbox | FirebaseApp | undefined,
  initialPersistence?: ResolvedPersistenceConfig,
): Auth {
  if (target === undefined) return resolveAuthHandle(defaultClientApp() as FirebaseApp, initialPersistence);
  const appRuntime = resolveClientApp(target);
  if (appRuntime) {
    recordDefaultAuthInitOptions(target);
    return appRuntime.service('auth/default', () => {
      const t: SandboxTarget = {
        kind: 'sandbox',
        sandbox: appRuntime.sandbox,
        backend: backendForApp(target as FirebaseApp, appRuntime, initialPersistence),
        own: (cleanup) => appRuntime.onDelete(cleanup),
        assertAlive: () => appRuntime.assertAlive(),
      };
      return makeAuthHandle(t, target as FirebaseApp);
    });
  }
  if (isSandbox(target)) {
    recordDefaultAuthInitOptions(target);
    let handle = sandboxHandles.get(target);
    if (handle) return handle;
    handle = makeAuthHandle({
      kind: 'sandbox',
      sandbox: target,
      backend: backendFor(target, initialPersistence),
    });
    sandboxHandles.set(target, handle);
    return handle;
  }
  throw new TypeError(
    'pyric/auth is a sandbox-only mirror. Package resolution must leave firebase/auth unchanged for production; activate pyric sandbox or @pyric/cli/register before importing to select the sandbox.',
  );
}

export function getAuth(): AppAuth;
export function getAuth(sandbox: Sandbox): Auth;
export function getAuth(app: FirebaseApp): AppAuth;
export function getAuth(target?: Sandbox | FirebaseApp): Auth;
export function getAuth(target?: Sandbox | FirebaseApp): Auth {
  return resolveAuthHandle(target);
}

export function initializeAuth(app: FirebaseApp, deps?: unknown): AppAuth;
export function initializeAuth(app: Sandbox, deps?: unknown): Auth;
export function initializeAuth(app: Sandbox | FirebaseApp, deps?: unknown): Auth {
  const isKnownOwner = Boolean(resolveClientApp(app)) || isSandbox(app);
  if (!isKnownOwner) {
    return resolveAuthHandle(app as never);
  }
  const firstInit = assertOrRecordAuthInitOptions(app, deps);
  if (!firstInit) {
    return resolveAuthHandle(app);
  }
  const initialPersistence = resolveInitializeAuthPersistence(deps);
  return resolveAuthHandle(app, initialPersistence);
}

function isSandbox(target: Sandbox | FirebaseApp): target is Sandbox {
  return (
    typeof target === 'object'
    && target !== null
    && typeof (target as Sandbox).onCurrentUserChanged === 'function'
    && typeof (target as Sandbox).withAuth === 'function'
  );
}

function waitForAuthStateReady(handle: Auth): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const target = targetOf(handle);
      if (target.backend.getCurrentUser() !== null) {
        resolve();
        return;
      }
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      unsubscribe = onAuthStateChanged(handle, {
        next: () => {
          settled = true;
          unsubscribe?.();
          resolve();
        },
        error: (err) => {
          settled = true;
          unsubscribe?.();
          reject(err);
        },
      });
      if (settled) {
        unsubscribe();
      }
    } catch (err) {
      reject(err);
    }
  });
}

function makeAuthHandle(target: Target, app?: FirebaseApp): Auth {
  const base: Record<string, unknown> = {
    [TARGET_SYMBOL]: target,
    settings: { appVerificationDisabledForTesting: false },
    authStateReady(): Promise<void> {
      return waitForAuthStateReady(handle);
    },
    signOut(): Promise<void> {
      return signOut(handle);
    },
  };
  if (app !== undefined) {
    base.app = app;
    recordBackendAppName(target.backend, app.name);
  }
  const handle = base as unknown as Auth;
  recordBackendAuthHandle(target.backend, handle);
  Object.defineProperty(handle, 'currentUser', {
    enumerable: true,
    get(): User | null {
      return target.backend.getCurrentUser();
    },
  });
  // `tenantId` is an accessor rather than a plain field so the value an app
  // assigns is the value the backend reads when it fixes a sign-in's tenant.
  // Every handle over one backend therefore agrees on the active tenant.
  return Object.defineProperty(handle, 'tenantId', {
    enumerable: true,
    get(): string | null {
      return target.backend.getTenantId();
    },
    set(tenantId: string | null): void {
      target.backend.setTenantId(tenantId);
    },
  });
}

export function connectAuthEmulator(
  auth: Auth,
  url: string,
  options?: { disableWarnings?: boolean },
): void {
  targetOf(auth);
  void url;
  void options;
}

function registerAuthBridge(): void {
  ensureAuthTabSyncBridgeRegistered((sandbox) => ({
    backend: backendFor(sandbox),
    store: projectStoreFor(sandbox),
  }));
}

registerAuthBridge();
