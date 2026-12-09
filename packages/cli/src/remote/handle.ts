/**
 * Typed RTDB/Auth conveniences and branded RemoteSandbox handle construction
 * over a {@link RemoteSandboxChannel}.
 */
import type { AuthUserRecord, CreateUserRequest, UpdateUserRequest } from 'pyric/auth';
import {
  REMOTE_SANDBOX,
  SandboxContextImpl,
  type AuthState,
  type SandboxContext,
} from 'pyric/sandbox';
import type { HostTrust } from 'pyric/sandbox/internal';
import type { RemoteByteRoute } from 'pyric/storage/internal';
import type { WorkerOpPayload } from '../bridge/protocol.js';
import { resolveSessionTokenForTarget } from '../serve/local-session-token.js';
import { trustedFetch, type HostFetch } from './loopback-tls.js';
import { buildRemoteStorage } from './storage.js';
import {
  remoteError,
  type RemoteAuthAdmin,
  type RemoteRtdb,
  type RemoteRtdbSnapshot,
  type RemoteSandbox,
  type RemoteSandboxChannel,
} from './types.js';

/** firebase-admin's rules-bypass lens, pinned on every RTDB convenience op. */
const ADMIN_LENS = { mode: 'admin' } as const;

/**
 * The RTDB conveniences over the channel, on `instance` (the instance name;
 * absent is the default instance). `forInstance` returns the same
 * conveniences on another instance.
 */
export function buildRemoteRtdb(channel: RemoteSandboxChannel, instance?: string): RemoteRtdb {
  const on = { instance };
  return {
    async get(path) {
      const snap = (await channel.op({
        method: 'rtdb.get',
        path,
        actAs: ADMIN_LENS,
        ...on,
      })) as RemoteRtdbSnapshot;
      return snap.value ?? null;
    },
    async set(path, value) {
      await channel.op({ method: 'rtdb.set', path, value, actAs: ADMIN_LENS, ...on });
    },
    async update(path, values) {
      await channel.op({ method: 'rtdb.update', path, values, actAs: ADMIN_LENS, ...on });
    },
    async remove(path) {
      await channel.op({ method: 'rtdb.remove', path, actAs: ADMIN_LENS, ...on });
    },
    async push(path, value) {
      // The key is the worker's, minted from the sandbox clock. This arm can
      // wait for the reply, so it never mints one of its own from the wall
      // clock of a different process.
      let op: WorkerOpPayload = { method: 'rtdb.push', path, actAs: ADMIN_LENS, ...on };
      if (value !== undefined) {
        op = { method: 'rtdb.push', path, value, actAs: ADMIN_LENS, ...on };
      }
      return (await channel.op(op)) as { key: string; path: string };
    },
    onValue(path, callback, onError) {
      return channel.subscribe(
        { target: { service: 'rtdb', ...on, path }, actAs: ADMIN_LENS },
        (value) => callback(value as RemoteRtdbSnapshot),
        onError,
      );
    },
    forInstance(name) {
      return buildRemoteRtdb(channel, name);
    },
  };
}

/** The byte route on the host at `base`, dialed trusting `trust` when the host serves HTTPS in this process. */
export function byteRouteAt(base: string, trust: HostTrust | undefined, initialToken?: string): RemoteByteRoute {
  const isPlainHttp = trust === undefined;
  if (isPlainHttp) return { baseUrl: base, sessionToken: sessionTokenFrom(base, fetch, initialToken) };
  const fetchHost = trustedFetch(trust);
  return { baseUrl: base, sessionToken: sessionTokenFrom(base, fetchHost, initialToken), fetch: fetchHost };
}

/** Read the session token from the host's init.json, as a page does; kept once read, asked again after a failure. */
function sessionTokenFrom(base: string, fetchHost: HostFetch, initialToken?: string): () => Promise<string | null> {
  let token: Promise<string | null> | undefined;
  return async () => {
    const authToken = initialToken ?? resolveSessionTokenForTarget({ url: base, cwd: process.cwd() });
    token ??= fetchHost(
      `${base}/__pyric/init.json`,
      authToken !== undefined ? { headers: { 'x-pyric-session-token': authToken } } : undefined,
    )
      .then(response => (response.ok ? response.json() : null))
      .then((body: { sessionToken?: unknown } | null) => {
        if (typeof body?.sessionToken === 'string' && body.sessionToken.length > 0) {
          return body.sessionToken;
        }
        return authToken ?? null;
      })
      .catch(() => authToken ?? null);
    const value = await token;
    if (value === null) token = undefined;
    return value;
  };
}

export function buildRemoteAuthAdmin(channel: RemoteSandboxChannel): RemoteAuthAdmin {
  return {
    async listUsers() {
      return (await channel.op({ method: 'auth.listUsers' })) as AuthUserRecord[];
    },
    async createUser(request: CreateUserRequest) {
      return (await channel.op({
        method: 'auth.adminCreateUser',
        request: request as Record<string, unknown>,
      })) as AuthUserRecord;
    },
    async updateUser(uid: string, request: UpdateUserRequest) {
      return (await channel.op({
        method: 'auth.adminUpdateUser',
        uid,
        request: request as Record<string, unknown>,
      })) as AuthUserRecord;
    },
    async deleteUser(uid: string) {
      await channel.op({ method: 'auth.adminDeleteUser', uid });
    },
    async clearUsers() {
      await channel.op({ method: 'auth.adminClearUsers' });
    },
  };
}

/** A member of `Sandbox` that slice 1 cannot express over the wire throws
 *  this branded, remediating error instead of silently misbehaving. */
function notAvailableRemotely(member: string, remedy: string): Error & { code: string } {
  return remoteError(
    'unimplemented',
    `${member} is not available on a remote sandbox — ${remedy}`,
  );
}

/**
 * Build the branded remote sandbox handle over an established channel.
 *
 * Split out of {@link connectRemoteSandbox} so the in-process test harness
 * (fake ports + `createConsumerSession`, no WS) constructs the EXACT handle
 * production hands to `pyric-admin`.
 */
export function createRemoteSandboxHandle(opts: {
  channel: RemoteSandboxChannel;
  serveUrl: string;
  close: () => void;
}): RemoteSandbox {
  const { channel, serveUrl, close } = opts;
  const throwMember = (member: string, remedy: string): never => {
    throw notAvailableRemotely(member, remedy);
  };
  const handle: RemoteSandbox = {
    [REMOTE_SANDBOX]: true as const,
    serveUrl,
    channel,
    rtdb: buildRemoteRtdb(channel),
    storage: buildRemoteStorage(channel),
    auth: buildRemoteAuthAdmin(channel),
    close,

    // ── Implemented Sandbox members ─────────────────────────────────────
    withAuth(auth: AuthState): SandboxContext {
      // Pure local pair construction — contexts carry identity, the data
      // stays behind the channel.
      return new SandboxContextImpl(handle, auth);
    },
    dispose(): void {
      close();
    },

    // ── Sync-only / worker-owned members: remediating throws ───────────
    onEvent: () =>
      throwMember(
        'onEvent',
        'the unified event stream is not relayed over the bridge yet (slice 2); ' +
          `observe activity in the browser tab at ${serveUrl} or in Pyric Studio instead`,
      ),
    history: () =>
      throwMember(
        'history()',
        'the event log lives in the browser worker; inspect it in Pyric Studio ' +
          'or subscribe from the page that hosts the sandbox',
      ),
    get admin(): never {
      return throwMember(
        'admin',
        'the sync Firestore admin plane cannot span the wire; dispatch async worker ops ' +
          "through the handle's channel instead (e.g. channel.op({ method: 'admin.getDocument', path }))",
      );
    },
    reset: () =>
      throwMember(
        'reset()',
        `reset the sandbox from the browser tab at ${serveUrl} or from Pyric Studio`,
      ),
    resetAll: () =>
      throwMember(
        'resetAll()',
        "use the async worker op instead: channel.op({ method: 'resetAll' })",
      ),
    snapshot: () =>
      throwMember(
        'snapshot()',
        "use the async worker op instead: channel.op({ method: 'getSnapshot' })",
      ),
    loadSnapshot: () =>
      throwMember(
        'loadSnapshot()',
        "use the async worker ops instead: channel.op({ method: 'importState', bundle })",
      ),
    get currentUser(): never {
      return throwMember(
        'currentUser',
        'the browser tab owns the auth session; ' +
          "read it asynchronously via channel.op({ method: 'auth.getCurrentUser' })",
      );
    },
    onCurrentUserChanged: () =>
      throwMember(
        'onCurrentUserChanged',
        'the browser tab owns the auth session; subscribe there instead',
      ),
    enableTabSync: () =>
      throwMember('enableTabSync', 'tab sync is a browser concern; enable it in the page'),
    enablePersistence: () =>
      throwMember(
        'enablePersistence',
        'the browser worker owns persistence; it is already enabled by `pyric sandbox`',
      ),
    flush: () =>
      throwMember('flush()', 'the browser worker owns persistence and flushes itself'),
    clearPersistence: () =>
      throwMember(
        'clearPersistence()',
        'clear the persisted state from the browser tab or Pyric Studio',
      ),
    registerPersistableService: () =>
      throwMember(
        'registerPersistableService',
        'the browser worker owns persistence; services register there',
      ),
  };
  return handle;
}
