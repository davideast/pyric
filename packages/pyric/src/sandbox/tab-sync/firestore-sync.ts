/**
 * Firestore tab-sync adapter — handles single writes, atomic batch/transaction
 * group framing (`groupId` / `groupKind`), and late-join state hydration.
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
import type {
  FirestoreGroupMessage,
  FirestoreStatePayload,
  FirestoreWriteMessage,
  TabSyncGuard,
} from './protocol.js';

interface PendingFirestoreGroup {
  readonly groupId: string;
  readonly groupKind: 'batch' | 'transaction';
  readonly events: WriteSandboxEvent[];
  flushed: boolean;
}

export interface FirestoreTabSyncAdapter {
  handleLocalWrite(event: WriteSandboxEvent): void;
  applyRemoteWrite(event: WriteSandboxEvent): void;
  applyRemoteGroup(message: FirestoreGroupMessage): void;
  captureState(): FirestoreStatePayload | undefined;
  hydrateState(
    payload: FirestoreStatePayload | undefined,
    legacySnapshot?: SandboxSnapshot,
  ): void;
  dispose(): void;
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

export function createFirestoreTabSyncAdapter(
  sandbox: LocalSandbox,
  originId: string,
  guard: TabSyncGuard,
  post: (msg: FirestoreWriteMessage | FirestoreGroupMessage) => void,
): FirestoreTabSyncAdapter {
  let pendingGroup: PendingFirestoreGroup | null = null;
  let disposed = false;

  const flushPendingGroup = (): void => {
    const group = pendingGroup;
    if (group === null || group.flushed) return;
    group.flushed = true;
    pendingGroup = null;
    if (disposed || group.events.length === 0) return;
    post({
      kind: 'firestore-group',
      origin: originId,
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
    handleLocalWrite(event: WriteSandboxEvent): void {
      if (disposed || guard.isApplying()) return;

      if (event.groupId === undefined) {
        flushPendingGroup();
        post({ kind: 'write', origin: originId, event });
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

    applyRemoteWrite(event: WriteSandboxEvent): void {
      const write = toRemoteWrite(event);
      if (write === null) return;
      guard.run(() => {
        applyWritesQuietly(sandbox, [write]);
      });
    },

    applyRemoteGroup(message: FirestoreGroupMessage): void {
      if (!Array.isArray(message.events) || message.events.length === 0) return;
      const writes: RemoteFirestoreWrite[] = [];
      for (const event of message.events) {
        const write = toRemoteWrite(event);
        if (write !== null) writes.push(write);
      }
      if (writes.length === 0) return;
      guard.run(() => {
        applyWritesQuietly(sandbox, writes);
      });
    },

    captureState(): FirestoreStatePayload | undefined {
      const bridge = getFirestoreTabSyncBridge();
      if (bridge !== undefined) {
        return bridge.snapshotState(sandbox);
      }
      if (isSandboxImpl(sandbox)) {
        const documents = sandbox.rawFirestoreSnapshot();
        if (Object.keys(documents).length === 0) return undefined;
        return { documents };
      }
      return undefined;
    },

    hydrateState(
      payload: FirestoreStatePayload | undefined,
      legacySnapshot?: SandboxSnapshot,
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
      if (entries.length === 0) return;
      if (hasLocalFirestoreDocuments(sandbox)) return;

      const writes: RemoteFirestoreWrite[] = entries.map(([path, data]) => ({
        method: 'set',
        path,
        data,
        ...(effective.wrappers?.[path] !== undefined
          ? { wrapperPaths: effective.wrappers[path] }
          : {}),
        ...(effective.unescapedMaps?.[path] !== undefined
          ? { unescapedMapPaths: effective.unescapedMaps[path] }
          : {}),
      }));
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
