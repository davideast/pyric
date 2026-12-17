/**
 * Cross-tab realtime sync for the sandbox — opt-in, over `BroadcastChannel`.
 *
 * # Synced services
 *   - **Cloud Firestore**: single-document writes plus atomic `writeBatch` /
 *     `runTransaction` groups (broadcast as one `firestore-group` frame and
 *     applied atomically on peer pages without exposing half-applied states).
 *   - **Realtime Database**: all committed mutations (`set`, `update`,
 *     `remove`, `push`, `runTransaction`, `setWithPriority`, `setPriority`),
 *     scoped per named database instance, firing `onValue` and `onChild*`
 *     listeners on peers.
 *   - **Firebase Auth user pool**: account directory mutations (`createUser`,
 *     `updateUser`, `deleteUser`, `setCustomUserClaims`, sign-up / anonymous
 *     creation, etc.) replicate across pages so accounts created in one page
 *     can sign in on another. Active signed-in sessions (`auth.currentUser` /
 *     `sandbox.currentUser`) stay strictly per page so each tab or iframe can
 *     sign in independently.
 *   - **Cloud Storage (stays per page)**: binary objects and Storage metadata
 *     are intentionally NOT replicated over `BroadcastChannel`. Each page
 *     keeps its own Storage store.
 *
 * # Deterministic concurrent-writer convergence (per-key Lamport LWW)
 * Each participating sandbox maintains a Lamport logical clock (`lamport`,
 * starting at `0`) and a per-key {@link WriteStamp} (`{ lamport, origin }`)
 * map across Firestore (`fs:<databaseId>:<docPath>`), Realtime Database
 * (`rtdb:<instance>:<normalizedPath>` and `rtdb-prio:<instance>:<path>`),
 * and the Auth user pool (`auth:user:<uid>` and `auth:revoked:<uid>`).
 *   - Every local live mutation increments `lamport` (`lamport += 1`), stamps
 *     all touched keys, and attaches `stamp` to the outgoing message (atomic
 *     batches/transactions share one stamp).
 *   - On every incoming mutation message, peers advance
 *     `lamport = Math.max(lamport, msg.stamp.lamport)` BEFORE deciding whether
 *     to apply, guaranteeing subsequent local writes strictly order after
 *     everything observed.
 *   - Per-key updates apply iff no prior stamp exists or
 *     `compareStamps(incoming, prev) > 0` (higher `lamport` wins; ties break
 *     lexicographically on `origin`). For RTDB parent/child overlaps, newer
 *     descendant subtrees are preserved across older ancestor overwrites so
 *     every peer converges to the exact same state regardless of delivery order.
 *
 * # Seed-aware late-join adoption (`hello` / `state`)
 * Startup seeding operations (`seedDocuments`, `databaseSandbox.setData`,
 * `auth.sandbox.seedUsers`) stamp keys at `{ lamport: 0, origin: '' }` and
 * do NOT mark the sandbox as having live mutations (`hasLiveMutation = false`).
 * On attach, a joining page posts `hello`; existing peers reply with `state`
 * carrying `{ firestore, database, authUsers, stamps, lamport, hasLiveMutation }`
 * (plus legacy `snapshot`).
 *   - If the joining page has `!hasLiveMutation` (empty or startup-seed-only)
 *     and a peer replies with `hasLiveMutation: true`, the joining page
 *     replaces its local seed state cleanly with the peer's state, adopts the
 *     peer's `stamps` and `lamport`, fires local listeners cleanly, and never
 *     re-broadcasts.
 *   - If a page loads alone (no peer replies), its local seed stays intact.
 *   - Callers that need to wait briefly before custom startup logic can await
 *     `handle.ready` (controlled by `options.waitForPeerMs`, default `50ms`).
 *   - Active `currentUser` sessions are never overwritten by `state` replies.
 *
 * # Iframe remount & teardown safety
 * `attachTabSync` automatically detaches all local subscriptions, removes the
 * `message` listener, and calls `channel.close()` on `pagehide` (when
 * `globalThis.addEventListener` is available) and cleans up the `pagehide`
 * listener on manual disable or `sandbox.dispose()`. A recreated iframe
 * re-joins the same channel, adopts peer state + `stamps` + `lamport`, and
 * emits zero duplicate listener deliveries or stale seed re-broadcasts.
 *
 * # Echo / infinite-loop prevention
 * Applying any remote message or late-join `state` snapshot runs inside a
 * shared re-entrancy guard ({@link TabSyncGuard}) and uses quiet admin apply
 * paths, so receiving peers never re-broadcast applied writes, RTDB commits,
 * or Auth user-pool updates. Every message also carries `origin` as a
 * secondary self-filter.
 *
 * # Known limitations (what Lamport LWW tab sync does NOT solve)
 * `BroadcastChannel` tab sync is peer-to-peer and eventually consistent:
 *   - Competing `runTransaction(...)` or `increment(...)` calls executing
 *     simultaneously in two tabs against stale local reads can still both
 *     commit locally against their stale pre-read values. Lamport LWW ensures
 *     all peers deterministically converge to the winning writer's committed
 *     result rather than diverging, but it does **not** compose both
 *     increments or abort the losing transaction after the fact.
 *   - True serializable single-writer / authoritative-host transaction
 *     semantics across pages require a single shared host runtime (such as a
 *     SharedWorker or server-backed sandbox) rather than peer-to-peer
 *     `BroadcastChannel` replication.
 */

import type { SandboxSnapshot } from '../types/persistence.js';
import type { LocalSandbox } from '../types/service.js';
import { createAuthTabSyncAdapter } from './auth-sync.js';
import { createTabSyncClock } from './clock.js';
import { createFirestoreTabSyncAdapter } from './firestore-sync.js';
import {
  isTabSyncMessage,
  type BroadcastChannelLike,
  type HelloMessage,
  type StateMessage,
  type TabSyncGuard,
  type TabSyncHandle,
  type TabSyncMessage,
  type TabSyncOptions,
} from './protocol.js';
import { createRtdbTabSyncAdapter } from './rtdb-sync.js';
import { detectPreAttachLiveState, onSandboxSeeded } from './seed-state.js';

export type {
  BroadcastChannelLike,
  TabSyncHandle,
  TabSyncOptions,
  WriteStamp,
} from './protocol.js';
export { compareStamps, SEED_STAMP } from './clock.js';

const DEFAULT_WAIT_FOR_PEER_MS = 50;

// ─── Origin ID generation ─────────────────────────────────────────────────

let _originCounter = 0;

/**
 * Generate a stable per-tab origin ID using `crypto.randomUUID()` when
 * available, falling back to a monotonic process counter + clock suffix.
 */
function generateOriginId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tab-${crypto.randomUUID()}`;
  }
  const stamp = typeof performance !== 'undefined' ? performance.now().toFixed(3) : String(Date.now());
  return `tab-${++_originCounter}-${stamp}`;
}

function createGuard(): TabSyncGuard {
  let depth = 0;
  return {
    isApplying(): boolean {
      return depth > 0;
    },
    run<T>(fn: () => T): T {
      depth += 1;
      try {
        return fn();
      } finally {
        depth -= 1;
      }
    },
  };
}

function makeHandle(disableFn: () => void, getReady: () => Promise<boolean>): TabSyncHandle {
  Object.defineProperty(disableFn, 'ready', {
    enumerable: true,
    configurable: true,
    get: getReady,
  });
  return disableFn as TabSyncHandle;
}

// ─── Core attach helper ───────────────────────────────────────────────────

/**
 * Attach cross-tab realtime sync to a local sandbox (Firestore, Realtime
 * Database per named instance, and the Auth user pool; signed-in Auth
 * sessions and Cloud Storage stay per page).
 *
 * Returns a callable {@link TabSyncHandle} (`() => void` with a lazy
 * `.ready: Promise<boolean>` getter) that detaches every local subscription,
 * removes channel and `pagehide` listeners, and closes internally created
 * channels.
 */
export function attachTabSync(sandbox: LocalSandbox, options: TabSyncOptions = {}): TabSyncHandle {
  let channel: BroadcastChannelLike;
  let channelOwnedByUs = false;

  if (options.channel) {
    channel = options.channel;
    channelOwnedByUs = false;
  } else {
    let created: BroadcastChannelLike | undefined;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        created = new BroadcastChannel('pyric:tabsync');
      }
    } catch {
      created = undefined;
    }
    if (created === undefined) {
      const resolvedFalse = Promise.resolve(false);
      return makeHandle(
        () => {
          /* no-op: BroadcastChannel unavailable */
        },
        () => resolvedFalse,
      );
    }
    channel = created;
    channelOwnedByUs = true;
  }

  const originId = options.originId ?? generateOriginId();
  const guard = createGuard();
  const clock = createTabSyncClock(originId);

  const preAttach = detectPreAttachLiveState(sandbox);
  let hasLiveMutation = preAttach.hasLiveMutation;
  let seedHydrated = false;
  let detached = false;

  // Lazy `.ready` promise machinery so callers who ignore `.ready` pay zero timer overhead.
  let readySettled = false;
  let readyOutcome = false;
  let readyPromise: Promise<boolean> | null = null;
  let readyResolve: ((adopted: boolean) => void) | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;

  const clearReadyTimer = (): void => {
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
  };

  const settleReady = (adopted: boolean): void => {
    if (readySettled) return;
    readySettled = true;
    readyOutcome = adopted;
    clearReadyTimer();
    const resolve = readyResolve;
    readyResolve = null;
    resolve?.(adopted);
  };

  const getReady = (): Promise<boolean> => {
    if (readySettled) return Promise.resolve(readyOutcome);
    if (detached) return Promise.resolve(false);
    if (readyPromise === null) {
      const waitMs = options.waitForPeerMs ?? DEFAULT_WAIT_FOR_PEER_MS;
      if (waitMs <= 0) {
        settleReady(false);
        return Promise.resolve(false);
      }
      readyPromise = new Promise<boolean>((resolve) => {
        readyResolve = resolve;
        readyTimer = setTimeout(() => settleReady(false), waitMs);
      });
    }
    return readyPromise;
  };

  const markLiveMutation = (): void => {
    hasLiveMutation = true;
  };

  const post = (msg: TabSyncMessage): void => {
    if (detached) return;
    channel.postMessage(msg);
  };

  const firestoreSync = createFirestoreTabSyncAdapter(
    sandbox,
    originId,
    guard,
    clock,
    markLiveMutation,
    post,
  );
  const rtdbSync = createRtdbTabSyncAdapter(
    sandbox,
    originId,
    guard,
    clock,
    markLiveMutation,
    post,
  );
  const authSync = createAuthTabSyncAdapter(
    sandbox,
    originId,
    guard,
    clock,
    markLiveMutation,
    post,
  );

  // Stamp any state already present on the sandbox before attach:
  // pre-attach live mutations start at lamport = 1; startup seeds at lamport = 0.
  const initialLiveStamp = preAttach.hasLiveMutation ? clock.next() : undefined;
  firestoreSync.stampInitialState(preAttach.firestorePaths, initialLiveStamp);
  rtdbSync.stampInitialState(preAttach.rtdbTargets, initialLiveStamp);
  authSync.stampInitialState(preAttach.hasLiveAuth, initialLiveStamp);

  const hasAnyLocalData = (): boolean =>
    firestoreSync.hasLocalData() || rtdbSync.hasLocalData() || authSync.hasLocalData();

  let unsubscribeOnEvent: () => void = () => {};
  let unsubscribeSeeded: () => void = () => {};

  const canListenPageHide =
    typeof globalThis !== 'undefined' &&
    typeof globalThis.addEventListener === 'function' &&
    typeof globalThis.removeEventListener === 'function';

  const detach = (forceCloseChannel: boolean): void => {
    if (detached) return;
    detached = true;
    if (canListenPageHide) {
      globalThis.removeEventListener('pagehide', onPageHide);
    }
    settleReady(false);
    unsubscribeOnEvent();
    unsubscribeSeeded();
    firestoreSync.dispose();
    authSync.dispose();
    channel.removeEventListener('message', handleMessage);
    if (channelOwnedByUs || forceCloseChannel) {
      try {
        channel.close();
      } catch {
        // Channel may already be closed during iframe teardown.
      }
    }
  };

  const onPageHide = (): void => {
    detach(true);
  };

  unsubscribeOnEvent = sandbox.onEvent((event) => {
    if (event.kind === 'write') {
      firestoreSync.handleLocalWrite(event);
    } else if (event.kind === 'commit' && event.service === 'rtdb') {
      rtdbSync.handleLocalCommit(event);
    } else if (event.kind === 'session_boundary' && event.phase === 'reset') {
      authSync.handleReset();
    } else if (event.kind === 'session_boundary' && event.phase === 'dispose') {
      detach(false);
    }
  });

  unsubscribeSeeded = onSandboxSeeded(sandbox, (service) => {
    if (detached || guard.isApplying()) return;
    if (service === 'firestore') {
      firestoreSync.stampSeededDocs();
    } else if (service === 'rtdb') {
      rtdbSync.stampSeededTrees();
    }
  });

  const handleMessage = (ev: { data: unknown }): void => {
    if (detached || !isTabSyncMessage(ev.data)) return;
    const msg = ev.data;
    if (msg.origin === originId) return;

    switch (msg.kind) {
      case 'write':
        firestoreSync.applyRemoteWrite(msg);
        return;
      case 'firestore-group':
        firestoreSync.applyRemoteGroup(msg);
        return;
      case 'rtdb-commit':
        rtdbSync.applyRemoteCommit(msg);
        return;
      case 'auth-users':
        authSync.applyRemoteUsers(msg);
        return;
      case 'hello': {
        const firestore = firestoreSync.captureState(hasLiveMutation);
        const database = rtdbSync.captureState(hasLiveMutation);
        const authUsers = authSync.captureState(hasLiveMutation);
        if (
          !hasLiveMutation &&
          firestore === undefined &&
          database === undefined &&
          authUsers === undefined
        ) {
          return;
        }
        const legacySnapshot: SandboxSnapshot = {
          firestore: firestore ? { ...firestore.documents } : {},
          services: {},
        };
        if (firestore?.wrappers !== undefined) {
          legacySnapshot.firestoreWrappers = firestore.wrappers as Record<string, (string | number)[][]>;
        }
        if (firestore?.unescapedMaps !== undefined) {
          legacySnapshot.firestoreUnescapedMaps = firestore.unescapedMaps as Record<string, (string | number)[][]>;
        }
        const reply: StateMessage = {
          kind: 'state',
          origin: originId,
          to: msg.origin,
          snapshot: legacySnapshot,
          ...(firestore !== undefined ? { firestore } : {}),
          ...(database !== undefined ? { database } : {}),
          ...(authUsers !== undefined ? { authUsers } : {}),
          lamport: clock.current(),
          stamps: clock.exportStamps(),
          hasLiveMutation,
        };
        post(reply);
        return;
      }
      case 'state': {
        if (msg.to !== originId) return;
        const peerHasLive =
          msg.hasLiveMutation !== undefined
            ? msg.hasLiveMutation
            : msg.lamport !== undefined
              ? msg.lamport > 0
              : true;

        const hasPayload =
          peerHasLive ||
          msg.firestore !== undefined ||
          msg.database !== undefined ||
          msg.authUsers !== undefined ||
          (msg.snapshot !== undefined && Object.keys(msg.snapshot.firestore ?? {}).length > 0);
        if (!hasPayload) return;

        // A sandbox that already performed or adopted live mutations keeps its
        // own state rather than letting a late state reply clobber live writes.
        if (hasLiveMutation) return;

        if (peerHasLive) {
          // Seed-aware adoption: replace local empty or seed-only state with
          // the peer's live state, adopting its Lamport clock and write stamps.
          firestoreSync.hydrateState(msg.firestore, msg.snapshot, true);
          rtdbSync.hydrateState(msg.database, true);
          authSync.hydrateState(msg.authUsers, true);
          clock.adoptState(msg.lamport, msg.stamps, true);
          hasLiveMutation = true;
          settleReady(true);
          return;
        }

        // Peer is also seed-only: hydrate only if we are completely empty, and
        // stay `!hasLiveMutation` so a live peer reply can still upgrade us.
        if (seedHydrated || hasAnyLocalData()) return;
        seedHydrated = true;
        firestoreSync.hydrateState(msg.firestore, msg.snapshot, false);
        rtdbSync.hydrateState(msg.database, false);
        authSync.hydrateState(msg.authUsers, false);
        clock.adoptState(msg.lamport, msg.stamps, false);
        settleReady(true);
        return;
      }
    }
  };

  channel.addEventListener('message', handleMessage);
  if (canListenPageHide) {
    globalThis.addEventListener('pagehide', onPageHide);
  }

  // Broadcast `hello` AFTER registering the message listener so synchronous
  // test channels deliver the `state` reply to an already-attached listener.
  const helloMsg: HelloMessage = { kind: 'hello', origin: originId };
  post(helloMsg);

  return makeHandle(() => detach(false), getReady);
}
