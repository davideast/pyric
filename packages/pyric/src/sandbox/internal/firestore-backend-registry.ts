/**
 * Lazy registration seam between `SandboxImpl` and Firestore's
 * `LocalEnvironment`, so RTDB-only (and Auth/Storage/Messaging/AI-only)
 * browser bundles never import or instantiate Firestore.
 */
import type { ListenerProvenanceBridge } from '../../firestore/sandbox/listener-provenance.js';
import type { LocalEnvironment } from '../../firestore/sandbox/local-environment.js';
import type { SandboxClock } from '../clock.js';
import type { AuthState } from '../types/auth-state.js';
import type { SandboxEvent } from '../types/events.js';
import type { SandboxSnapshot } from '../types/persistence.js';

export interface FirestoreAdapterCallbacks {
  onDocumentChange(path: string | null): void;
  emitEvent(event: SandboxEvent): void;
  onWriteGroupEnd?: (groupId: string) => void;
  makeEventId(): string;
  now(): number;
  provenanceBridge?: ListenerProvenanceBridge;
}

export interface FirestoreSnapshotSlice {
  firestore: Record<string, Record<string, unknown>>;
  firestoreRules?: string;
  firestoreWrappers?: Record<string, (string | number)[][]>;
  firestoreUnescapedMaps?: Record<string, (string | number)[][]>;
}

export interface FirestoreSandboxAdapter {
  readonly env: LocalEnvironment;
  attach(callbacks: FirestoreAdapterCallbacks): () => void;
  dispose(): void;
  reevaluateLiveListeners(auth: AuthState, bypassRules: boolean): void;
  snapshot(): FirestoreSnapshotSlice;
  loadSnapshot(data: FirestoreSnapshotSlice): void;
  adminGetDocument(path: string): Record<string, unknown> | null;
  adminListDocuments(prefix: string): Array<{ path: string; data: Record<string, unknown> }>;
  adminSetDocument(path: string, data: Record<string, unknown>): void;
  adminDeleteDocument(path: string): { deleted: boolean };
  adminSetDocumentQuiet(path: string, data: Record<string, unknown>): void;
  rawSnapshot(): Record<string, Record<string, unknown>>;
  rawGetDocument(path: string): Record<string, unknown> | null;
}

export type FirestoreBackendFactory = (clock: SandboxClock) => FirestoreSandboxAdapter;

const FACTORY_KEY = Symbol.for('pyric.sandbox.firestoreBackendFactory');
let localFactory: FirestoreBackendFactory | undefined;

/** Register the factory that builds a sandbox's default Firestore `LocalEnvironment`. */
export function registerFirestoreBackendFactory(factory: FirestoreBackendFactory): void {
  localFactory = factory;
  const g = globalThis as Record<symbol, unknown>;
  if (typeof g[FACTORY_KEY] !== 'function') {
    g[FACTORY_KEY] = factory;
  }
}

/** Return the registered Firestore backend factory, or `undefined` when Firestore is not loaded. */
export function getFirestoreBackendFactory(): FirestoreBackendFactory | undefined {
  if (localFactory !== undefined) return localFactory;
  const candidate = (globalThis as Record<symbol, unknown>)[FACTORY_KEY];
  return typeof candidate === 'function' ? (candidate as FirestoreBackendFactory) : undefined;
}
