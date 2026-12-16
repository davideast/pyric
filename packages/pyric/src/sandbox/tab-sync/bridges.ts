/**
 * Zero-dependency internal service bridges for `sandbox.enableTabSync()`.
 *
 * Each service package (`pyric/firestore`, `pyric/database`, `pyric/auth`)
 * registers its own bridge on `globalThis` when loaded so `pyric/sandbox`
 * never statically imports service runtimes (preserving RTDB-only and
 * single-service browser bundle isolation).
 *
 * Per-sandbox listener tables also live here so `enableTabSync()` can be
 * called in ANY order — before or after `getFirestore()`, `getDatabase()`,
 * or `getAuth()`, and even before a service module is dynamically imported.
 */

import type { SandboxCommitEvent } from '../types/events.js';
import type { LocalSandbox, Sandbox } from '../types/service.js';
import type {
  AuthUsersDelta,
  AuthUsersStatePayload,
  DatabaseStatePayload,
  FirestoreStatePayload,
  RtdbSyncMutation,
} from './protocol.js';

// ─── Firestore bridge ─────────────────────────────────────────────────────

export interface RemoteFirestoreWrite {
  readonly method: 'set' | 'delete';
  readonly path: string;
  readonly data?: Record<string, unknown>;
  readonly wrapperPaths?: readonly (readonly (string | number)[])[];
  readonly unescapedMapPaths?: readonly (readonly (string | number)[])[];
}

export interface FirestoreTabSyncBridge {
  hasDocuments(sandbox: LocalSandbox): boolean;
  listDocumentPaths(sandbox: LocalSandbox): string[];
  snapshotState(sandbox: LocalSandbox, includeEmpty?: boolean): FirestoreStatePayload | undefined;
  applyRemoteWrites(sandbox: LocalSandbox, writes: readonly RemoteFirestoreWrite[]): void;
}

// ─── RTDB bridge ──────────────────────────────────────────────────────────

export interface RtdbTabSyncBridge {
  buildMutation(sandbox: LocalSandbox, event: SandboxCommitEvent): RtdbSyncMutation | null;
  applyMutation(sandbox: LocalSandbox, instance: string | undefined, mutation: RtdbSyncMutation): void;
  readSubtree(sandbox: LocalSandbox, instance: string | undefined, path: string): unknown;
  getPriority(sandbox: LocalSandbox, instance: string | undefined, path: string): string | number | null;
  snapshotState(sandbox: LocalSandbox, includeEmpty?: boolean): DatabaseStatePayload | undefined;
  hydrateState(sandbox: LocalSandbox, state: DatabaseStatePayload, replace?: boolean): void;
}

// ─── Auth bridge ──────────────────────────────────────────────────────────

export interface AuthTabSyncBridge {
  hasUsers(sandbox: LocalSandbox): boolean;
  snapshotUsers(sandbox: LocalSandbox, includeEmpty?: boolean): AuthUsersStatePayload | undefined;
  applyRemoteDelta(sandbox: LocalSandbox, delta: AuthUsersDelta): void;
  hydrateUsers(sandbox: LocalSandbox, state: AuthUsersStatePayload, replace?: boolean): void;
}

// ─── Global cross-module registries ───────────────────────────────────────

const FIRESTORE_BRIDGE_KEY = Symbol.for('pyric.sandbox.tabSync.firestoreBridge');
const RTDB_BRIDGE_KEY = Symbol.for('pyric.sandbox.tabSync.rtdbBridge');
const AUTH_BRIDGE_KEY = Symbol.for('pyric.sandbox.tabSync.authBridge');
const FS_GROUP_LISTENERS_KEY = Symbol.for('pyric.sandbox.tabSync.fsGroupListeners');
const AUTH_USERS_LISTENERS_KEY = Symbol.for('pyric.sandbox.tabSync.authUsersListeners');

function hostRecord(): Record<symbol, unknown> {
  return globalThis as Record<symbol, unknown>;
}

function listenerMap<T>(key: symbol): WeakMap<object, Set<T>> {
  const host = hostRecord();
  const existing = host[key];
  if (existing instanceof WeakMap) {
    return existing as WeakMap<object, Set<T>>;
  }
  const created = new WeakMap<object, Set<T>>();
  host[key] = created;
  return created;
}

let localFirestoreBridge: FirestoreTabSyncBridge | undefined;
let localRtdbBridge: RtdbTabSyncBridge | undefined;
let localAuthBridge: AuthTabSyncBridge | undefined;

export function registerFirestoreTabSyncBridge(bridge: FirestoreTabSyncBridge): void {
  localFirestoreBridge = bridge;
  hostRecord()[FIRESTORE_BRIDGE_KEY] = bridge;
}

export function getFirestoreTabSyncBridge(): FirestoreTabSyncBridge | undefined {
  if (localFirestoreBridge !== undefined) return localFirestoreBridge;
  return hostRecord()[FIRESTORE_BRIDGE_KEY] as FirestoreTabSyncBridge | undefined;
}

export function registerRtdbTabSyncBridge(bridge: RtdbTabSyncBridge): void {
  localRtdbBridge = bridge;
  hostRecord()[RTDB_BRIDGE_KEY] = bridge;
}

export function getRtdbTabSyncBridge(): RtdbTabSyncBridge | undefined {
  if (localRtdbBridge !== undefined) return localRtdbBridge;
  return hostRecord()[RTDB_BRIDGE_KEY] as RtdbTabSyncBridge | undefined;
}

export function registerAuthTabSyncBridge(bridge: AuthTabSyncBridge): void {
  localAuthBridge = bridge;
  hostRecord()[AUTH_BRIDGE_KEY] = bridge;
}

export function getAuthTabSyncBridge(): AuthTabSyncBridge | undefined {
  if (localAuthBridge !== undefined) return localAuthBridge;
  return hostRecord()[AUTH_BRIDGE_KEY] as AuthTabSyncBridge | undefined;
}

// ─── Per-sandbox synchronous notifications ────────────────────────────────

/** Subscribe to Firestore atomic batch/transaction group completions on `sandbox`. */
export function onFirestoreWriteGroupEnd(
  sandbox: Sandbox,
  cb: (groupId: string) => void,
): () => void {
  const map = listenerMap<(groupId: string) => void>(FS_GROUP_LISTENERS_KEY);
  let set = map.get(sandbox);
  if (!set) {
    set = new Set();
    map.set(sandbox, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) map.delete(sandbox);
  };
}

/** Notify tab-sync adapters that Firestore finished emitting all writes for `groupId`. */
export function notifyFirestoreWriteGroupEnd(sandbox: Sandbox, groupId: string): void {
  const set = listenerMap<(groupId: string) => void>(FS_GROUP_LISTENERS_KEY).get(sandbox);
  if (!set || set.size === 0) return;
  for (const cb of [...set]) {
    try {
      cb(groupId);
    } catch {
      // Observational — never break Firestore write commit flow.
    }
  }
}

/** Subscribe to Auth user-pool mutations on `sandbox` (survives lazy `getAuth()` init). */
export function onAuthUsersChanged(sandbox: Sandbox, cb: (isSeed: boolean) => void): () => void {
  const map = listenerMap<(isSeed: boolean) => void>(AUTH_USERS_LISTENERS_KEY);
  let set = map.get(sandbox);
  if (!set) {
    set = new Set();
    map.set(sandbox, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) map.delete(sandbox);
  };
}

/** Notify tab-sync adapters that `sandbox`'s Auth user pool changed. */
export function notifyAuthUsersChanged(sandbox: Sandbox, isSeed = false): void {
  const set = listenerMap<(isSeed: boolean) => void>(AUTH_USERS_LISTENERS_KEY).get(sandbox);
  if (!set || set.size === 0) return;
  for (const cb of [...set]) {
    try {
      cb(isSeed);
    } catch {
      // Observational — never break Auth mutations.
    }
  }
}
