import type { Auth, SeedUser } from 'pyric/auth';

export interface AppAuthSyncScope {
  apiKey?: string;
  appName?: string;
}

interface NormalizedSyncScope {
  apiKey: string;
  appName: string;
}

interface AuthStateMessage {
  kind: 'state';
  origin: string;
  users: SeedUser[];
  apiKey?: string;
  appName?: string;
  currentUid?: string | null;
  sessionKey?: string;
}

interface AuthHelloMessage {
  kind: 'hello';
  origin: string;
  apiKey?: string;
  appName?: string;
}

type AuthSyncMessage = AuthStateMessage | AuthHelloMessage;

function isAuthSyncMessage(value: unknown): value is AuthSyncMessage {
  if (typeof value !== 'object' || value === null) return false;
  if (!('origin' in value) || typeof value.origin !== 'string') return false;
  if (!('kind' in value)) return false;
  if ('apiKey' in value && value.apiKey !== undefined && typeof value.apiKey !== 'string') return false;
  if ('appName' in value && value.appName !== undefined && typeof value.appName !== 'string') return false;
  if (value.kind === 'hello') return true;
  if (value.kind !== 'state') return false;
  if (!('users' in value) || !Array.isArray(value.users)) return false;
  if ('currentUid' in value && value.currentUid !== undefined && value.currentUid !== null && typeof value.currentUid !== 'string') {
    return false;
  }
  if ('sessionKey' in value && value.sessionKey !== undefined && typeof value.sessionKey !== 'string') {
    return false;
  }
  return true;
}

/** Shared accounts and per-app session hooks used by fallback cross-tab sync. */
export interface AuthOps {
  exportUsers(auth: Auth): SeedUser[];
  seedUsers(auth: Auth, users: ReadonlyArray<SeedUser>): void;
  subscribeUsers(auth: Auth, callback: () => void): () => void;
}

export interface AuthSessionSync {
  /** API key and app name scoping session propagation on this origin. */
  scope?: AppAuthSyncScope;
  onAuthStateChanged(auth: Auth, callback: (user: unknown) => void): () => void;
  restoreSession(auth: Auth, uid: string, sessionKey?: string): void;
  signOut(auth: Auth): Promise<void>;
  getSessionKey?: (user: unknown) => string | undefined;
  /** Only LOCAL persistence syncs `currentUser` across tabs (defaults to LOCAL). */
  getPersistenceMode?: () => 'LOCAL' | 'SESSION' | 'NONE';
}

export interface AuthTabSyncOptions {
  channel?: AuthChannel;
  originId?: string;
  session?: AuthSessionSync;
}

export interface AuthChannel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close(): void;
}

function isAuthChannel(value: unknown): value is AuthChannel {
  return typeof value === 'object' && value !== null && 'postMessage' in value && 'addEventListener' in value;
}

function normalizeScope(scope?: AppAuthSyncScope): NormalizedSyncScope {
  return {
    apiKey: scope?.apiKey ?? '',
    appName: scope?.appName ?? '[DEFAULT]',
  };
}

export function authTabSyncChannelName(scope?: AppAuthSyncScope): string {
  if (scope === undefined) return 'pyric:serve:auth-sync';
  const normalized = normalizeScope(scope);
  return `pyric:serve:auth-sync:${encodeURIComponent(normalized.apiKey)}:${encodeURIComponent(normalized.appName)}`;
}

function messageMatchesScope(message: AuthSyncMessage, scope: NormalizedSyncScope): boolean {
  const msgApiKey = message.apiKey ?? '';
  const msgAppName = message.appName ?? '[DEFAULT]';
  return msgApiKey === scope.apiKey && msgAppName === scope.appName;
}

const REMOTE_SEED_DEPTH_KEY = Symbol.for('pyric.serve.tabSyncRemoteSeedDepth');

function getRemoteSeedDepth(): number {
  return (globalThis as Record<symbol, number | undefined>)[REMOTE_SEED_DEPTH_KEY] ?? 0;
}

function withRemoteSeed<T>(fn: () => T): T {
  const g = globalThis as Record<symbol, number | undefined>;
  g[REMOTE_SEED_DEPTH_KEY] = (g[REMOTE_SEED_DEPTH_KEY] ?? 0) + 1;
  try {
    return fn();
  } finally {
    const next = (g[REMOTE_SEED_DEPTH_KEY] ?? 1) - 1;
    g[REMOTE_SEED_DEPTH_KEY] = next > 0 ? next : undefined;
  }
}

/**
 * Synchronize account records across fallback tabs, and when `session` is
 * supplied, sync the signed-in session scoped per API key and app name.
 */
export function wireAuthTabSync(
  auth: Auth,
  authOps: AuthOps,
  channelOrOptions?: AuthChannel | AuthTabSyncOptions,
  originIdArg?: string,
): () => void {
  const options: AuthTabSyncOptions = isAuthChannel(channelOrOptions)
    ? { channel: channelOrOptions, originId: originIdArg }
    : (channelOrOptions ?? {});
  const channel = options.channel;
  const session = options.session;
  const scope = session ? normalizeScope(session.scope) : undefined;
  const hasNoChannel = channel === undefined && typeof BroadcastChannel === 'undefined';
  if (hasNoChannel) return () => {};
  const channelName = scope ? authTabSyncChannelName(scope) : 'pyric:serve:auth-sync';
  const bc = channel ?? new BroadcastChannel(channelName);
  const ownsChannel = channel === undefined;
  const hasRandomUUID = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function';
  const origin = options.originId ?? (hasRandomUUID ? crypto.randomUUID() : `auth-tab-${Date.now()}-${Math.random()}`);
  let applyingRemoteAuth = false;
  let hasLocalSessionChange = false;
  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingApply = Promise.resolve();
  let disposed = false;

  const isLocalPersistence = (): boolean => {
    if (!session) return false;
    return (session.getPersistenceMode?.() ?? 'LOCAL') === 'LOCAL';
  };

  function broadcastCurrentState(): void {
    hasLocalSessionChange = false;
    const users = authOps.exportUsers(auth);
    if (!session || !scope) {
      bc.postMessage({ kind: 'state', origin, users } satisfies AuthStateMessage);
      return;
    }
    const base: AuthStateMessage = {
      kind: 'state',
      origin,
      apiKey: scope.apiKey,
      appName: scope.appName,
      users,
    };
    if (isLocalPersistence()) {
      const user = auth.currentUser;
      base.currentUid = user?.uid ?? null;
      const sessionKey = user ? session.getSessionKey?.(user) : undefined;
      if (sessionKey !== undefined) base.sessionKey = sessionKey;
    }
    bc.postMessage(base);
  }

  function scheduleBroadcast(): void {
    if (applyingRemoteAuth || getRemoteSeedDepth() > 0 || disposed) return;
    if (broadcastTimer !== undefined) clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(() => {
      broadcastTimer = undefined;
      if (applyingRemoteAuth || getRemoteSeedDepth() > 0 || disposed) return;
      broadcastCurrentState();
    }, 100);
  }

  const unsubUsers = authOps.subscribeUsers(auth, scheduleBroadcast);
  let seenInitialAuth = false;
  const unsubAuthState = session
    ? session.onAuthStateChanged(auth, () => {
        // Ignore the initial registration fire so a new tab does not echo its startup state.
        if (!seenInitialAuth) {
          seenInitialAuth = true;
          return;
        }
        if (applyingRemoteAuth || disposed || !isLocalPersistence()) return;
        hasLocalSessionChange = true;
        scheduleBroadcast();
      })
    : undefined;

  async function applyRemoteState(message: AuthStateMessage): Promise<void> {
    if (disposed) return;
    if (!hasLocalSessionChange) {
      clearTimeout(broadcastTimer);
      broadcastTimer = undefined;
    }
    applyingRemoteAuth = true;
    try {
      withRemoteSeed(() => authOps.seedUsers(auth, message.users));
      const syncsSession = session !== undefined
        && isLocalPersistence()
        && !hasLocalSessionChange
        && 'currentUid' in message
        && message.currentUid !== undefined;
      if (!syncsSession || !session) return;
      const targetUid = message.currentUid ?? null;
      const currentUid = auth.currentUser?.uid ?? null;
      if (targetUid !== null) {
        if (currentUid !== targetUid) {
          try {
            withRemoteSeed(() => session.restoreSession(auth, targetUid, message.sessionKey));
          } catch {
            await session.signOut(auth).catch(() => {});
          }
        }
      } else if (currentUid !== null) {
        await session.signOut(auth).catch(() => {});
      }
    } finally {
      applyingRemoteAuth = false;
    }
  }

  function receive(event: { data: unknown }): void {
    if (disposed) return;
    const message = event.data;
    if (!isAuthSyncMessage(message)) return;
    if (message.origin === origin) return;
    if (scope && !messageMatchesScope(message, scope)) return;
    if (message.kind === 'hello') {
      if (scope && !isLocalPersistence()) return;
      broadcastCurrentState();
      return;
    }
    if (!session) {
      clearTimeout(broadcastTimer);
      broadcastTimer = undefined;
      applyingRemoteAuth = true;
      try {
        withRemoteSeed(() => authOps.seedUsers(auth, message.users));
      } finally {
        applyingRemoteAuth = false;
      }
      return;
    }
    pendingApply = pendingApply.then(() => applyRemoteState(message));
  }

  bc.addEventListener('message', receive);
  const hello: AuthHelloMessage = scope
    ? { kind: 'hello', origin, apiKey: scope.apiKey, appName: scope.appName }
    : { kind: 'hello', origin };
  bc.postMessage(hello);
  return () => {
    disposed = true;
    clearTimeout(broadcastTimer);
    broadcastTimer = undefined;
    unsubUsers();
    unsubAuthState?.();
    bc.removeEventListener('message', receive);
    if (ownsChannel) bc.close();
  };
}
