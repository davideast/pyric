/**
 * Wires Firestore's `LocalEnvironment` into `SandboxImpl`'s lazy backend
 * registry when any Firestore entrypoint is imported.
 */
import type { SandboxClock } from '../../sandbox/clock.js';
import {
  registerFirestoreBackendFactory,
  type FirestoreAdapterCallbacks,
  type FirestoreSandboxAdapter,
  type FirestoreSnapshotSlice,
} from '../../sandbox/internal/firestore-backend-registry.js';
import {
  rehydrateSnapshotDocument,
  sanitizeAdminListedDocuments,
  sanitizeAdminReadDocument,
  snapshotFirestoreState,
} from '../../sandbox/internal/snapshot-firestore-docs.js';
import { getInternalEnv, isSandboxImpl } from '../../sandbox/internal/sandbox-impl.js';
import {
  registerFirestoreTabSyncBridge,
  type RemoteFirestoreWrite,
} from '../../sandbox/tab-sync/bridges.js';
import type { ListenerLifecycleEvent } from '../../sandbox/types/events.js';
import { recordedAdminDelete, recordedAdminSet } from './admin-writes.js';
import { LocalEnvironment } from './local-environment.js';

function createFirestoreAdapter(clock: SandboxClock): FirestoreSandboxAdapter {
  const env = new LocalEnvironment(clock);
  return {
    env,
    attach(callbacks: FirestoreAdapterCallbacks): () => void {
      env.setProvenanceBridge(callbacks.provenanceBridge);
      const unsubs: Array<() => void> = [
        env.onStateChange(callbacks.onDocumentChange),
        env.onRequest((event) => callbacks.emitEvent(event)),
        env.onWrite((event) => callbacks.emitEvent(event)),
        env.onWriteGroupEnd((groupId) => callbacks.onWriteGroupEnd?.(groupId)),
        env.onSnapshotDelivery((event) => callbacks.emitEvent(event)),
        env.onSnapshotSuppressed((event) => callbacks.emitEvent(event)),
        env.onListenerLifecycle((event) => callbacks.emitEvent(event)),
        env.onSnapshotError((err, target, listenerId) => {
          const ev: ListenerLifecycleEvent = {
            kind: 'listener_errored',
            id: callbacks.makeEventId(),
            at: callbacks.now(),
            listenerId,
            target:
              target.kind === 'doc'
                ? { kind: 'doc', path: target.path }
                : {
                    kind: 'query',
                    collection: target.collection,
                    ...(target.collectionGroup ? { collectionGroup: true as const } : {}),
                  },
            auth: err.request?.auth ?? null,
            error: {
              code: err.code,
              message: err.message,
            },
          };
          callbacks.emitEvent(ev);
        }),
      ];
      return () => {
        env.setProvenanceBridge(undefined);
        for (const unsub of unsubs) unsub();
      };
    },
    dispose(): void {
      env.dispose();
    },
    reevaluateLiveListeners(auth, bypassRules): void {
      env.reevaluateLiveListeners(auth, undefined, bypassRules);
    },
    snapshot(): FirestoreSnapshotSlice {
      const { firestore, firestoreWrappers, firestoreUnescapedMaps } = snapshotFirestoreState(
        env.snapshot(),
      );
      const slice: FirestoreSnapshotSlice = { firestore };
      const rules = env.getExplicitRules();
      if (rules !== null) slice.firestoreRules = rules;
      if (firestoreWrappers !== undefined) slice.firestoreWrappers = firestoreWrappers;
      if (firestoreUnescapedMaps !== undefined) slice.firestoreUnescapedMaps = firestoreUnescapedMaps;
      return slice;
    },
    loadSnapshot(data: FirestoreSnapshotSlice): void {
      if (typeof data.firestoreRules === 'string' && data.firestoreRules.length > 0) {
        env.deployRules(data.firestoreRules);
      }
      for (const [path, docData] of Object.entries(data.firestore)) {
        const hydrated = rehydrateSnapshotDocument(
          docData,
          data.firestoreWrappers?.[path],
          data.firestoreUnescapedMaps?.[path],
        );
        env.adminSetDocument(path, hydrated);
      }
    },
    adminGetDocument(path: string): Record<string, unknown> | null {
      return sanitizeAdminReadDocument(env.getDocument(path));
    },
    adminListDocuments(prefix: string): Array<{ path: string; data: Record<string, unknown> }> {
      return sanitizeAdminListedDocuments(env.listDocuments(prefix));
    },
    adminSetDocument(path: string, data: Record<string, unknown>): void {
      recordedAdminSet(env, path, data);
    },
    adminDeleteDocument(path: string): { deleted: boolean } {
      return recordedAdminDelete(env, path);
    },
    adminSetDocumentQuiet(path: string, data: Record<string, unknown>): void {
      env.adminSetDocument(path, data);
    },
    rawSnapshot(): Record<string, Record<string, unknown>> {
      return env.snapshot();
    },
    rawGetDocument(path: string): Record<string, unknown> | null {
      return env.getDocument(path);
    },
  };
}

let registered = false;

/** Ensure the default Firestore `LocalEnvironment` factory is registered on `globalThis`. */
export function ensureFirestoreBackendRegistered(): void {
  if (registered) return;
  registered = true;
  registerFirestoreBackendFactory(createFirestoreAdapter);
  registerFirestoreTabSyncBridge({
    hasDocuments(sandbox) {
      if (!isSandboxImpl(sandbox)) return false;
      return Object.keys(sandbox.rawFirestoreSnapshot()).length > 0;
    },
    listDocumentPaths(sandbox) {
      if (!isSandboxImpl(sandbox)) return [];
      return Object.keys(sandbox.rawFirestoreSnapshot());
    },
    snapshotState(sandbox, includeEmpty = false) {
      if (!isSandboxImpl(sandbox)) return undefined;
      const raw = sandbox.rawFirestoreSnapshot();
      if (Object.keys(raw).length === 0 && !includeEmpty) return undefined;
      const encoded = snapshotFirestoreState(raw);
      return {
        documents: encoded.firestore,
        ...(encoded.firestoreWrappers !== undefined ? { wrappers: encoded.firestoreWrappers } : {}),
        ...(encoded.firestoreUnescapedMaps !== undefined
          ? { unescapedMaps: encoded.firestoreUnescapedMaps }
          : {}),
      };
    },
    applyRemoteWrites(sandbox, writes: readonly RemoteFirestoreWrite[]) {
      const env = getInternalEnv(sandbox);
      env.adminApplyWrites(
        writes.map((write) =>
          write.method === 'delete'
            ? { method: 'delete' as const, path: write.path }
            : {
                method: 'set' as const,
                path: write.path,
                data: rehydrateSnapshotDocument(
                  write.data ?? {},
                  write.wrapperPaths,
                  write.unescapedMapPaths,
                ),
              },
        ),
      );
    },
  });
}
