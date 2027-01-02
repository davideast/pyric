/**
 * Main-thread leader sandbox session.
 *
 * Elects one same-origin page via Web Locks to host a single authoritative
 * Pyric sandbox on its main thread, persists every committed write to IndexedDB
 * before acknowledging it, connects sibling pages over `BroadcastChannel`
 * virtual ports, rehydrates and resubscribes on leader failover, and falls back
 * cleanly to an isolated in-page sandbox when `BroadcastChannel`, Web Locks, or
 * IndexedDB are unavailable (such as opaque-origin `srcdoc` frames).
 */

import { FirebaseError } from 'pyric/app';
import { getAuth } from 'pyric/auth';
import { getDatabase } from 'pyric/database';
import { getFirestore } from 'pyric/firestore';
import {
  createIndexedDBBackend,
  createMemoryBackend,
  type LocalSandbox,
  type PersistenceBackend,
} from 'pyric/sandbox';
import { createSandboxRoot, randomUuid } from 'pyric/sandbox/internal';
import { SERVE_HISTORY_LIMITS } from '../../observation-limits.js';
import type { ClientDb, ClientPort } from '../client/handles.js';
import { createWorkerFirestorePersistenceBinding } from '../firestore-persistence-backend.js';
import type { HostCtx } from '../host-context.js';
import { createWorkerRetirement } from '../retirement.js';
import { attachWorkerScope, createPortLifecycle } from '../worker-scope-binding.js';
import {
  createLeaderClientPort,
  type LeaderConnectionState,
} from './client-port.js';
import {
  detectLeaderCapabilities,
  startLeaderElection,
  type LeaderElectionHandle,
  type LeaderFallbackReason,
  type LeaderLease,
} from './election.js';
import {
  cleanupLeanPort,
  cleanupLeanPortWithDisconnect,
  createLeanMessageDispatcher,
} from './lean-dispatch.js';
import { restoreLeanLeaderRules } from './lean-rules.js';
import { refuseInvalidLeanInboundMessage } from './lean-validation.js';
import {
  leaderChannelName,
  leaderLockName,
  leaderMetaKey,
  leaderPersistenceKey,
  mintLeaderEpoch,
  type BroadcastChannelLike,
  type LeaderIdentity,
  type LockManagerLike,
  type PageLifecycleLike,
  type PageTransitionEventLike,
} from './protocol.js';
import {
  advanceLeaderTerm,
  createFencedBackend,
  createLeaderRulesStore,
  type RtdbRulesObject,
} from './rules-store.js';
import { createMainThreadWorkerScope, type MainThreadWorkerScope } from './scope.js';

const DEFAULT_SESSION_NAME = 'default';
const DEFAULT_RETIRE_TIMEOUT_MS = 10_000;

export type LeaderSessionMode = 'leader-host' | 'in-page';
export type LeaderSessionRole = 'leader' | 'follower' | 'in-page' | 'closed';

export interface LeaderSessionState {
  readonly mode: LeaderSessionMode;
  readonly role: LeaderSessionRole;
  readonly connection: LeaderConnectionState;
  readonly leaderId: string | null;
  readonly term: number;
  readonly fallbackReason: LeaderFallbackReason | null;
}

export interface ConnectLeaderSandboxOptions {
  /** Logical sandbox name scoping the channel, Web Lock, and IndexedDB store. */
  readonly name?: string;
  /** Override the IndexedDB persistence key (default `pyric-leader:<name>`). */
  readonly persistenceKey?: string;
  /** Injected persistence backend (defaults to IndexedDB, or memory in fallback). */
  readonly persistenceBackend?: PersistenceBackend;
  /** Initial default-database Firestore rules when no persisted rules exist yet. */
  readonly firestoreRules?: string;
  /** Initial default-instance RTDB rules when no persisted rules exist yet. */
  readonly databaseRules?: RtdbRulesObject | null;
  /** Optional `BroadcastChannel` factory for custom transports or tests. */
  readonly createChannel?: (name: string) => BroadcastChannelLike;
  /** Optional Web Locks manager for custom runtimes or tests. */
  readonly locks?: LockManagerLike;
  /** Optional `pagehide`/`pageshow` target; pass `null` to disable auto-binding. */
  readonly pageLifecycle?: PageLifecycleLike | null;
  /** Stable logical client id for this page (defaults to a random UUID). */
  readonly clientId?: string;
  /** Whether rules denials POST to `/__pyric/denials` (default `false`). */
  readonly relayDenials?: boolean;
  /** Drain timeout for graceful `retire()` before forcing handover (default 10 s). */
  readonly retireTimeoutMs?: number;
  readonly onStateChange?: (state: LeaderSessionState) => void;
  readonly onError?: (error: unknown) => void;
}

export interface LeaderSandboxSession {
  /** Worker-client Firestore handle (also accepted by `getAuth(db)` and `rtdbGetDatabase(db)`). */
  readonly db: ClientDb;
  /** Underlying reconnecting `ClientPort`. */
  readonly port: ClientPort;
  readonly clientId: string;
  /** Resolves once the page completes its initial attachment to a leader or fallback sandbox. */
  readonly ready: Promise<void>;
  readonly mode: LeaderSessionMode;
  readonly role: LeaderSessionRole;
  readonly connection: LeaderConnectionState;
  readonly leaderId: string | null;
  readonly term: number;
  readonly fallbackReason: LeaderFallbackReason | null;
  /** The plain in-page `LocalSandbox` when running in `in-page` fallback mode; otherwise `null`. */
  readonly localSandbox: LocalSandbox | null;
  /** Gracefully drain accepted work via worker retirement and yield leadership if leader. */
  retire(): Promise<void>;
  /** Close this page's client port, release leadership if held, and detach listeners. */
  dispose(): Promise<void>;
}

interface BootedHost {
  readonly identity: LeaderIdentity;
  readonly sandbox: LocalSandbox;
  readonly scope: MainThreadWorkerScope;
  readonly lease: LeaderLease;
}

function defaultPageLifecycle(): PageLifecycleLike | null {
  try {
    const scope = globalThis as unknown as {
      addEventListener?: unknown;
      removeEventListener?: unknown;
      registration?: unknown;
      clients?: unknown;
    };
    if (scope.registration !== undefined && scope.clients !== undefined) return null;
    if (typeof scope.addEventListener !== 'function') return null;
    if (typeof scope.removeEventListener !== 'function') return null;
    return scope as unknown as PageLifecycleLike;
  } catch {
    return null;
  }
}

function abortError(): Error {
  const err = new Error('Leader boot aborted.');
  err.name = 'AbortError';
  return err;
}

async function bootLeaderHost(params: {
  readonly backend: PersistenceBackend;
  readonly persistenceKey: string;
  readonly observedTerm: number;
  readonly channel?: BroadcastChannelLike;
  readonly firestoreRules?: string;
  readonly databaseRules?: RtdbRulesObject | null;
  readonly retireTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onError?: (error: unknown) => void;
}): Promise<BootedHost> {
  const fenced = createFencedBackend(params.backend);
  const metaKey = leaderMetaKey(params.persistenceKey);
  const { term, instanceId } = await advanceLeaderTerm(
    fenced.backend,
    metaKey,
    params.observedTerm,
  );
  if (params.signal?.aborted) {
    fenced.fence();
    throw abortError();
  }

  const sandbox = createSandboxRoot(SERVE_HISTORY_LIMITS);
  const firestoreBinding = createWorkerFirestorePersistenceBinding(
    sandbox,
    fenced.backend,
    params.persistenceKey,
  );
  try {
    await sandbox.enablePersistence({
      key: params.persistenceKey,
      injectedBackend: firestoreBinding.backend,
    });
    await firestoreBinding.hydrate();
    if (params.signal?.aborted) {
      throw abortError();
    }
    getAuth(sandbox);
    getDatabase(sandbox);

    const db = getFirestore(sandbox);
    const flushStrict = async (): Promise<void> => {
      if (fenced.isFenced()) {
        throw new FirebaseError('unavailable', 'The leader sandbox has stepped down.');
      }
      await sandbox.flush();
    };
    const ctx: HostCtx = {
      db,
      sandbox,
      instanceId,
      subs: new Map(),
      sessionBackend: fenced.backend,
      sessionMode: 'LOCAL',
      flushPersistence: flushStrict,
    };

    const rulesStore = createLeaderRulesStore(fenced.backend, metaKey);
    const persistedRules = await rulesStore.load();
    restoreLeanLeaderRules(ctx, persistedRules, {
      firestoreRules: params.firestoreRules,
      databaseRules: params.databaseRules,
    });
    if (params.signal?.aborted) {
      throw abortError();
    }

    const epoch = mintLeaderEpoch();
    const identity: LeaderIdentity = {
      leaderId: `leader-${epoch}`,
      epoch,
      term,
    };
    const scope = createMainThreadWorkerScope({
      leaderId: identity.leaderId,
      epoch: identity.epoch,
      term: identity.term,
      channel: params.channel,
      onError: params.onError,
    });
    const retirement = createWorkerRetirement({
      closeWorker: () => {
        fenced.fence();
        scope.close();
      },
      drainTimeoutMs: params.retireTimeoutMs,
      schedule: (run) => run(),
      beforeAnnounce: async () => {
        if (!fenced.isFenced()) {
          await sandbox.flush();
        }
      },
    });
    const portLifecycle = createPortLifecycle(async (hostCtx, port) => {
      if (fenced.isFenced()) {
        cleanupLeanPort(hostCtx, port);
        return;
      }
      await cleanupLeanPortWithDisconnect(hostCtx, port);
    });
    const dispatchMessage = createLeanMessageDispatcher({ epoch, rulesStore });
    attachWorkerScope({
      scope,
      getCtx: async () => ctx,
      currentCtx: () => ctx,
      workerEpoch: epoch,
      portLifecycle,
      dispatchMessage,
      refuseInvalidMessage: refuseInvalidLeanInboundMessage,
      retirement,
      onError: (error) => params.onError?.(error),
    });

    let retirePromise: Promise<void> | null = null;
    const lease: LeaderLease = {
      beginLeaving(): void {
        scope.announceLeaving();
      },
      retire(): Promise<void> {
        if (retirePromise !== null) return retirePromise;
        retirePromise = (async () => {
          const sink = { postMessage(): void {} };
          try {
            await retirement.retire(sink, 'leader-retire', mintLeaderEpoch());
          } finally {
            fenced.fence();
            scope.close();
            // Let already-queued local `res` and `runtime-reload` microtasks
            // drain before releasing the lock to the next leader.
            await Promise.resolve();
            firestoreBinding.dispose();
            sandbox.dispose();
          }
        })();
        return retirePromise;
      },
    };

    return { identity, sandbox, scope, lease };
  } catch (error) {
    fenced.fence();
    firestoreBinding.dispose();
    sandbox.dispose();
    throw error;
  }
}

/**
 * Connect this page to the shared same-origin main-thread leader sandbox, or
 * fall back to an isolated in-page sandbox when required browser APIs are
 * unavailable.
 */
export function connectLeaderSandbox(
  options: ConnectLeaderSandboxOptions = {},
): LeaderSandboxSession {
  const name = options.name ?? DEFAULT_SESSION_NAME;
  const persistenceKey = options.persistenceKey ?? leaderPersistenceKey(name);
  const clientId = options.clientId ?? randomUuid();
  const retireTimeoutMs = options.retireTimeoutMs ?? DEFAULT_RETIRE_TIMEOUT_MS;

  const caps = detectLeaderCapabilities({
    hasBroadcastChannel: options.createChannel !== undefined ? true : undefined,
    hasWebLocks: options.locks !== undefined ? true : undefined,
    hasPersistence: options.persistenceBackend !== undefined ? true : undefined,
  });

  let mode: LeaderSessionMode = caps.canElectLeader ? 'leader-host' : 'in-page';
  let fallbackReason: LeaderFallbackReason | null = caps.fallbackReason;
  let channel: BroadcastChannelLike | undefined;
  let locks: LockManagerLike | undefined;
  let sharedBackend: PersistenceBackend | undefined;

  if (mode === 'leader-host') {
    try {
      const channelName = leaderChannelName(name);
      if (options.createChannel !== undefined) {
        channel = options.createChannel(channelName);
      } else {
        channel = new BroadcastChannel(channelName);
      }
    } catch {
      mode = 'in-page';
      fallbackReason = 'channel-unavailable';
    }
  }
  if (mode === 'leader-host') {
    try {
      locks = options.locks ?? (navigator.locks as unknown as LockManagerLike);
    } catch {
      mode = 'in-page';
      fallbackReason = 'locks-unavailable';
    }
  }
  if (mode === 'leader-host') {
    try {
      sharedBackend = options.persistenceBackend ?? createIndexedDBBackend();
    } catch {
      mode = 'in-page';
      fallbackReason = 'storage-unavailable';
    }
  }
  if (mode === 'in-page' && channel !== undefined) {
    try {
      channel.close();
    } catch {
      // Ignore close errors while falling back.
    }
    channel = undefined;
  }

  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let isLocalLeader = false;
  let activeLease: LeaderLease | null = null;
  let fallbackHost: BootedHost | null = null;
  let fallbackStarted = false;
  let election: LeaderElectionHandle | null = null;
  let connection: LeaderConnectionState = 'connecting';
  let currentLeader: LeaderIdentity | null = null;

  const currentRole = (): LeaderSessionRole => {
    if (disposed) return 'closed';
    if (mode === 'in-page') return 'in-page';
    if (isLocalLeader) return 'leader';
    return 'follower';
  };

  const emitState = (): void => {
    options.onStateChange?.({
      mode,
      role: currentRole(),
      connection,
      leaderId: currentLeader === null ? null : currentLeader.leaderId,
      term: currentLeader === null ? 0 : currentLeader.term,
      fallbackReason,
    });
  };

  const clientPort = createLeaderClientPort({
    clientId,
    channel,
    relayDenials: options.relayDenials ?? false,
    onConnectionChange(nextConnection, leader) {
      connection = nextConnection;
      currentLeader = leader;
      emitState();
    },
    onError: options.onError,
  });

  const closeChannel = (): void => {
    const open = channel;
    channel = undefined;
    if (open === undefined) return;
    try {
      open.close();
    } catch {
      // Ignore errors closing a detached channel.
    }
  };

  const startInPageFallback = (reason: LeaderFallbackReason): void => {
    if (disposed || fallbackStarted) return;
    fallbackStarted = true;
    mode = 'in-page';
    fallbackReason = reason;
    isLocalLeader = false;
    clientPort.detachChannel();
    closeChannel();
    emitState();

    let backend: PersistenceBackend;
    if (reason === 'storage-unavailable' || options.persistenceBackend === undefined) {
      backend = createMemoryBackend();
    } else {
      backend = options.persistenceBackend;
    }
    void bootLeaderHost({
      backend,
      persistenceKey,
      observedTerm: clientPort.highestTerm(),
      firestoreRules: options.firestoreRules,
      databaseRules: options.databaseRules,
      retireTimeoutMs,
      onError: options.onError,
    }).then(
      (booted) => {
        if (disposed) {
          void booted.lease.retire().catch(() => undefined);
          return;
        }
        fallbackHost = booted;
        activeLease = booted.lease;
        const link = booted.scope.connectLocal(clientId);
        clientPort.attachLocal(booted.identity, link, { force: true });
      },
      (error: unknown) => {
        options.onError?.(error);
        clientPort.close();
      },
    );
  };

  if (mode === 'leader-host' && channel !== undefined && locks !== undefined && sharedBackend !== undefined) {
    const activeChannel = channel;
    const activeBackend = sharedBackend;
    election = startLeaderElection({
      lockName: leaderLockName(name),
      locks,
      async onElected(signal) {
        const booted = await bootLeaderHost({
          backend: activeBackend,
          persistenceKey,
          observedTerm: clientPort.highestTerm(),
          channel: activeChannel,
          firestoreRules: options.firestoreRules,
          databaseRules: options.databaseRules,
          retireTimeoutMs,
          signal,
          onError: options.onError,
        });
        if (disposed || signal.aborted) {
          return booted.lease;
        }
        activeLease = booted.lease;
        isLocalLeader = true;
        const link = booted.scope.connectLocal(clientId);
        clientPort.attachLocal(booted.identity, link);
        booted.scope.announceReady();
        emitState();
        return booted.lease;
      },
      onSteppedDown() {
        isLocalLeader = false;
        activeLease = null;
        emitState();
      },
      onUnavailable(reason) {
        startInPageFallback(reason);
      },
      onError: options.onError,
    });
  } else {
    startInPageFallback(fallbackReason ?? 'missing-broadcast-channel');
  }

  let lifecycle: PageLifecycleLike | null;
  if (options.pageLifecycle === undefined) {
    lifecycle = defaultPageLifecycle();
  } else {
    lifecycle = options.pageLifecycle;
  }

  const dispose = (announceImmediately = false): Promise<void> => {
    if (disposePromise !== null) return disposePromise;
    disposed = true;
    if (lifecycle !== null) {
      lifecycle.removeEventListener('pagehide', onPageHide);
      lifecycle.removeEventListener('pageshow', onPageShow);
    }
    if (announceImmediately) {
      activeLease?.beginLeaving();
    }
    clientPort.close();
    emitState();

    disposePromise = (async () => {
      try {
        if (election !== null) {
          await election.stop();
        }
        if (fallbackHost !== null) {
          const host = fallbackHost;
          fallbackHost = null;
          await host.lease.retire();
        }
      } finally {
        isLocalLeader = false;
        activeLease = null;
        closeChannel();
      }
    })();
    return disposePromise;
  };

  function onPageHide(event: PageTransitionEventLike): void {
    if (disposed) return;
    if (event.persisted === true && election !== null && mode === 'leader-host') {
      void election.pause().catch((error) => options.onError?.(error));
      return;
    }
    void dispose(true).catch((error) => options.onError?.(error));
  }

  function onPageShow(event: PageTransitionEventLike): void {
    if (disposed || event.persisted !== true) return;
    if (election !== null && mode === 'leader-host') {
      election.resume();
      clientPort.discover();
    }
  }

  if (lifecycle !== null) {
    lifecycle.addEventListener('pagehide', onPageHide);
    lifecycle.addEventListener('pageshow', onPageShow);
  }

  const db: ClientDb = { __kind: 'client-db', type: 'firestore', port: clientPort.port };

  return {
    db,
    port: clientPort.port,
    clientId,
    ready: clientPort.ready,
    get mode() { return mode; },
    get role() { return currentRole(); },
    get connection() { return connection; },
    get leaderId() { return currentLeader === null ? null : currentLeader.leaderId; },
    get term() { return currentLeader === null ? 0 : currentLeader.term; },
    get fallbackReason() { return fallbackReason; },
    get localSandbox() { return fallbackHost === null ? null : fallbackHost.sandbox; },
    async retire(): Promise<void> {
      if (disposed || election === null || mode !== 'leader-host') return;
      await election.retire();
    },
    dispose(): Promise<void> {
      return dispose(false);
    },
  };
}
