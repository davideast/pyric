/**
 * Firestore tab-sync adapter — handles single writes, atomic batch/transaction
 * group framing (`groupId` / `groupKind`), per-document Lamport LWW conflict
 * resolution, and seed-aware late-join state hydration/replacement.
 *
 * Uses {@link getFirestoreTabSyncBridge} so RTDB-only bundles never import
 * `LocalEnvironment`, while falling back safely to `SandboxImpl` when needed.
 */

import { getFirestoreBackendFactory } from '../internal/firestore-backend-registry.js';
import { getInternalEnv, isSandboxImpl } from '../internal/sandbox-impl.js';
import type { WriteSandboxEvent } from '../types/events.js';
import type { SandboxSnapshot } from '../types/persistence.js';
import type { LocalSandbox } from '../types/service.js';
import {
  getFirestoreTabSyncBridge,
  onFirestoreWriteGroupEnd,
  type RemoteFirestoreWrite,
} from './bridges.js';
import { firestoreStampKey, type TabSyncClock } from './clock.js';
import type {
  FirestoreGroupMessage,
  FirestoreStatePayload,
  FirestoreWriteMessage,
  TabSyncGuard,
  WriteStamp,
} from './protocol.js';

interface PendingFirestoreGroup {
  readonly groupId: string;
  readonly groupKind: 'batch' | 'transaction';
  readonly events: WriteSandboxEvent[];
  flushed: boolean;
}

export interface FirestoreTabSyncAdapter {
  hasLocalData(): boolean;
  stampInitialState(
    preAttachLivePaths: ReadonlyArray<{ readonly path: string; readonly databaseId?: string }>,
    initialLiveStamp?: WriteStamp,
  ): void;
  stampSeededDocs(): void;
  handleLocalWrite(event: WriteSandboxEvent): void;
  applyRemoteWrite(message: FirestoreWriteMessage): void;
  applyRemoteGroup(message: FirestoreGroupMessage): void;
  captureState(includeEmpty?: boolean): FirestoreStatePayload | undefined;
  hydrateState(
    payload: FirestoreStatePayload | undefined,
    legacySnapshot: SandboxSnapshot | undefined,
    replace: boolean,
  ): void;
  dispose(): void;
}

function eventDatabaseId(event: WriteSandboxEvent): string | undefined {
  const raw = (event as { database?: unknown }).database;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function toRemoteWrite(event: WriteSandboxEvent): RemoteFirestoreWrite | null {
  if (event.method === 'delete') {
    return { method: 'delete', path: event.path };
  }
  const data = event.nextState;
  if (data === null || data === undefined) return null;
  return {
    method: 'set',
    path: event.path,
    data: data as Record<string, unknown>,
    ...(event.nextUnescapedPaths !== undefined
      ? { unescapedMapPaths: event.nextUnescapedPaths }
      : {}),
  };
}

function applyWritesQuietly(
  sandbox: LocalSandbox,
  writes: readonly RemoteFirestoreWrite[],
): void {
  if (writes.length === 0) return;
  const bridge = getFirestoreTabSyncBridge();
  if (bridge !== undefined) {
    bridge.applyRemoteWrites(sandbox, writes);
    return;
  }
  // Fallback when Firestore's LocalEnvironment is loaded without the tab-sync bridge.
  if (getFirestoreBackendFactory() === undefined) return;
  const env = getInternalEnv(sandbox);
  env.adminApplyWrites(
    writes.map((write) =>
      write.method === 'delete'
        ? { method: 'delete' as const, path: write.path }
        : { method: 'set' as const, path: write.path, data: write.data ?? {} },
    ),
  );
}

function hasLocalFirestoreDocuments(sandbox: LocalSandbox): boolean {
  const bridge = getFirestoreTabSyncBridge();
  if (bridge !== undefined) {
    return bridge.hasDocuments(sandbox);
  }
  if (isSandboxImpl(sandbox)) {
    return Object.keys(sandbox.rawFirestoreSnapshot()).length > 0;
  }
  return false;
}

function listLocalFirestorePaths(sandbox: LocalSandbox): string[] {
  const bridge = getFirestoreTabSyncBridge();
  if (bridge !== undefined && typeof bridge.listDocumentPaths === 'function') {
    return bridge.listDocumentPaths(sandbox);
  }
  if (isSandboxImpl(sandbox)) {
    return Object.keys(sandbox.rawFirestoreSnapshot());
  }
  return [];
}

export function createFirestoreTabSyncAdapter(
  sandbox: LocalSandbox,
  originId: string,
  guard: TabSyncGuard,
  clock: TabSyncClock,
  markLiveMutation: () => void,
  post: (msg: FirestoreWriteMessage | FirestoreGroupMessage) => void,
): FirestoreTabSyncAdapter {
  let pendingGroup: PendingFirestoreGroup | null = null;
  let disposed = false;

  const stampSeededDocs = (): void => {
    for (const path of listLocalFirestorePaths(sandbox)) {
      clock.recordSeedIfMissing(firestoreStampKey(path));
    }
  };

  const flushPendingGroup = (): void => {
    const group = pendingGroup;
    if (group === null || group.flushed) return;
    group.flushed = true;
    pendingGroup = null;
    if (disposed || group.events.length === 0) return;
    markLiveMutation();
    const stamp = clock.next();
    for (const ev of group.events) {
      clock.record(firestoreStampKey(ev.path, eventDatabaseId(ev)), stamp);
    }
    post({
      kind: 'firestore-group',
      origin: originId,
      stamp,
      groupId: group.groupId,
      groupKind: group.groupKind,
      events: group.events,
    });
  };

  const unsubscribeGroupEnd = onFirestoreWriteGroupEnd(sandbox, (groupId) => {
    if (pendingGroup !== null && pendingGroup.groupId === groupId) {
      flushPendingGroup();
    }
  });

  return {
    hasLocalData(): boolean {
      return hasLocalFirestoreDocuments(sandbox);
    },

    stampInitialState(
      preAttachLivePaths: ReadonlyArray<{ readonly path: string; readonly databaseId?: string }>,
      initialLiveStamp?: WriteStamp,
    ): void {
      if (initialLiveStamp !== undefined) {
        for (const item of preAttachLivePaths) {
          clock.record(firestoreStampKey(item.path, item.databaseId), initialLiveStamp);
        }
      }
      stampSeededDocs();
    },

    stampSeededDocs,

    handleLocalWrite(event: WriteSandboxEvent): void {
      if (disposed || guard.isApplying()) return;

      if (event.groupId === undefined) {
        flushPendingGroup();
        markLiveMutation();
        const stamp = clock.next();
        clock.record(firestoreStampKey(event.path, eventDatabaseId(event)), stamp);
        post({ kind: 'write', origin: originId, stamp, event });
        return;
      }

      if (pendingGroup !== null && pendingGroup.groupId !== event.groupId) {
        flushPendingGroup();
      }
      if (pendingGroup === null) {
        const group: PendingFirestoreGroup = {
          groupId: event.groupId,
          groupKind: event.groupKind ?? 'batch',
          events: [event],
          flushed: false,
        };
        pendingGroup = group;
        // Fallback flush for synthetic grouped write events emitted outside AtomicWritePipeline.
        queueMicrotask(() => {
          if (!disposed && pendingGroup === group) {
            flushPendingGroup();
          }
        });
        return;
      }
      pendingGroup.events.push(event);
    },

    applyRemoteWrite(message: FirestoreWriteMessage): void {
      // Advance Lamport clock BEFORE checking whether this write wins so our
      // next local write strictly orders after everything we have observed.
      const stamp = clock.resolveIncoming(message.stamp, message.origin);
      const key = firestoreStampKey(message.event.path, eventDatabaseId(message.event));
      if (!clock.shouldAccept(key, stamp)) return;
      const write = toRemoteWrite(message.event);
      if (write === null) return;
      clock.record(key, stamp);
      if (stamp.lamport > 0) markLiveMutation();
      guard.run(() => {
        applyWritesQuietly(sandbox, [write]);
      });
    },

    applyRemoteGroup(message: FirestoreGroupMessage): void {
      // Advance Lamport clock BEFORE checking per-key acceptance.
      const stamp = clock.resolveIncoming(message.stamp, message.origin);
      if (!Array.isArray(message.events) || message.events.length === 0) return;

      // Coalesce multiple writes to the same document within one group to its
      // final post-commit write while preserving deterministic order.
      const finalByKey = new Map<string, RemoteFirestoreWrite>();
      for (const event of message.events) {
        const write = toRemoteWrite(event);
        if (write === null) continue;
        const key = firestoreStampKey(event.path, eventDatabaseId(event));
        finalByKey.delete(key);
        finalByKey.set(key, write);
      }

      const winningKeys: string[] = [];
      const winningWrites: RemoteFirestoreWrite[] = [];
      for (const [key, write] of finalByKey.entries()) {
        if (!clock.shouldAccept(key, stamp)) continue;
        winningKeys.push(key);
        winningWrites.push(write);
      }
      if (winningWrites.length === 0) return;

      for (const key of winningKeys) {
        clock.record(key, stamp);
      }
      if (stamp.lamport > 0) markLiveMutation();
      guard.run(() => {
        applyWritesQuietly(sandbox, winningWrites);
      });
    },

    captureState(includeEmpty = false): FirestoreStatePayload | undefined {
      const wantEmpty = includeEmpty || clock.hasKeyWithPrefix('fs:');
      const bridge = getFirestoreTabSyncBridge();
      if (bridge !== undefined) {
        return bridge.snapshotState(sandbox, wantEmpty);
      }
      if (isSandboxImpl(sandbox)) {
        const documents = sandbox.rawFirestoreSnapshot();
        if (Object.keys(documents).length === 0 && !wantEmpty) return undefined;
        return { documents };
      }
      return undefined;
    },

    hydrateState(
      payload: FirestoreStatePayload | undefined,
      legacySnapshot: SandboxSnapshot | undefined,
      replace: boolean,
    ): void {
      const effective: FirestoreStatePayload | undefined =
        payload ??
        (legacySnapshot !== undefined && Object.keys(legacySnapshot.firestore).length > 0
          ? {
              documents: legacySnapshot.firestore,
              ...(legacySnapshot.firestoreWrappers !== undefined
                ? { wrappers: legacySnapshot.firestoreWrappers }
                : {}),
              ...(legacySnapshot.firestoreUnescapedMaps !== undefined
                ? { unescapedMaps: legacySnapshot.firestoreUnescapedMaps }
                : {}),
            }
          : undefined);
      if (effective === undefined) return;
      const entries = Object.entries(effective.documents);
      if (!replace) {
        if (entries.length === 0) return;
        if (hasLocalFirestoreDocuments(sandbox)) return;
      }

      const writes: RemoteFirestoreWrite[] = [];
      if (replace) {
        for (const existingPath of listLocalFirestorePaths(sandbox)) {
          if (!Object.hasOwn(effective.documents, existingPath)) {
            writes.push({ method: 'delete', path: existingPath });
          }
        }
      }
      for (const [path, data] of entries) {
        writes.push({
          method: 'set',
          path,
          data,
          ...(effective.wrappers?.[path] !== undefined
            ? { wrapperPaths: effective.wrappers[path] }
            : {}),
          ...(effective.unescapedMaps?.[path] !== undefined
            ? { unescapedMapPaths: effective.unescapedMaps[path] }
            : {}),
        });
      }
      if (writes.length === 0) return;
      guard.run(() => {
        applyWritesQuietly(sandbox, writes);
      });
    },

    dispose(): void {
      disposed = true;
      pendingGroup = null;
      unsubscribeGroupEnd();
    },
  };
}
