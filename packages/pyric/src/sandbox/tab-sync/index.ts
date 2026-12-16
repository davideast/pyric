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
 * # Echo / infinite-loop prevention
 * Applying any remote message or late-join `state` snapshot runs inside a
 * shared re-entrancy guard ({@link TabSyncGuard}) and uses quiet admin apply
 * paths, so receiving peers never re-broadcast applied writes, RTDB commits,
 * or Auth user-pool updates. Every message also carries `origin` as a
 * secondary self-filter.
 *
 * # Late-join handshake (`hello` / `state`)
 * On attach, a joining page posts `hello`. Existing peers reply with `state`
 * addressed to the joining tab (`to: msg.origin`) carrying `{ firestore,
 * database, authUsers }` (plus legacy `snapshot` for backward compatibility).
 * The first `state` reply wins (`stateApplied`), each service hydrates only
 * when its local state is empty, and `currentUser` is never modified.
 */

import type { SandboxSnapshot } from '../types/persistence.js';
import type { LocalSandbox } from '../types/service.js';
import { createAuthTabSyncAdapter } from './auth-sync.js';
import { createFirestoreTabSyncAdapter } from './firestore-sync.js';
import {
  isTabSyncMessage,
  type BroadcastChannelLike,
  type HelloMessage,
  type StateMessage,
  type TabSyncGuard,
  type TabSyncMessage,
  type TabSyncOptions,
} from './protocol.js';
import { createRtdbTabSyncAdapter } from './rtdb-sync.js';

export type { BroadcastChannelLike, TabSyncOptions } from './protocol.js';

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

// ─── Core attach helper ───────────────────────────────────────────────────

/**
 * Attach cross-tab realtime sync to a local sandbox (Firestore, Realtime
 * Database per named instance, and the Auth user pool; signed-in Auth
 * sessions and Cloud Storage stay per page).
 *
 * Returns a `disable` function that detaches every local subscription,
 * removes the channel listener, and closes the channel when created internally.
 */
export function attachTabSync(sandbox: LocalSandbox, options: TabSyncOptions = {}): () => void {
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
      return () => {
        /* no-op: BroadcastChannel unavailable */
      };
    }
    channel = created;
    channelOwnedByUs = true;
  }

  const originId = options.originId ?? generateOriginId();
  const guard = createGuard();
  let stateApplied = false;

  const post = (msg: TabSyncMessage): void => {
    channel.postMessage(msg);
  };

  const firestoreSync = createFirestoreTabSyncAdapter(sandbox, originId, guard, post);
  const rtdbSync = createRtdbTabSyncAdapter(sandbox, originId, guard, post);
  const authSync = createAuthTabSyncAdapter(sandbox, originId, guard, post);

  const unsubscribeOnEvent = sandbox.onEvent((event) => {
    if (event.kind === 'write') {
      firestoreSync.handleLocalWrite(event);
    } else if (event.kind === 'commit' && event.service === 'rtdb') {
      rtdbSync.handleLocalCommit(event);
    } else if (event.kind === 'session_boundary' && event.phase === 'reset') {
      authSync.handleReset();
    }
  });

  const handleMessage = (ev: { data: unknown }): void => {
    if (!isTabSyncMessage(ev.data)) return;
    const msg = ev.data;
    if (msg.origin === originId) return;

    switch (msg.kind) {
      case 'write':
        firestoreSync.applyRemoteWrite(msg.event);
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
        const firestore = firestoreSync.captureState();
        const database = rtdbSync.captureState();
        const authUsers = authSync.captureState();
        if (firestore === undefined && database === undefined && authUsers === undefined) {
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
        };
        post(reply);
        return;
      }
      case 'state': {
        if (msg.to !== originId || stateApplied) return;
        const hasPayload =
          msg.firestore !== undefined ||
          msg.database !== undefined ||
          msg.authUsers !== undefined ||
          (msg.snapshot !== undefined && Object.keys(msg.snapshot.firestore ?? {}).length > 0);
        if (!hasPayload) return;
        stateApplied = true;
        firestoreSync.hydrateState(msg.firestore, msg.snapshot);
        rtdbSync.hydrateState(msg.database);
        authSync.hydrateState(msg.authUsers);
        return;
      }
    }
  };

  channel.addEventListener('message', handleMessage);

  // Broadcast `hello` AFTER registering the message listener so synchronous
  // test channels deliver the `state` reply to an already-attached listener.
  const helloMsg: HelloMessage = { kind: 'hello', origin: originId };
  post(helloMsg);

  return () => {
    unsubscribeOnEvent();
    firestoreSync.dispose();
    authSync.dispose();
    channel.removeEventListener('message', handleMessage);
    if (channelOwnedByUs) {
      channel.close();
    }
  };
}
