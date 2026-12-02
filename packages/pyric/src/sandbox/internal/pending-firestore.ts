/**
 * In-memory buffer for Firestore documents and rules written via
 * `sandbox.admin.*`, `loadSnapshot`, or persistence restore before the lazy
 * Firestore `LocalEnvironment` backend has registered.
 */
import type { SandboxEvent } from '../types/events.js';
import type { FirestoreSnapshotSlice } from './firestore-backend-registry.js';

function requestTimeFromMs(at: number): { seconds: number; nanoseconds: number } {
  return {
    seconds: Math.floor(at / 1000),
    nanoseconds: (at % 1000) * 1_000_000,
  };
}

export class PendingFirestoreStore {
  private docs = new Map<string, Record<string, unknown>>();
  private rules: string | null = null;
  private wrappers: Record<string, (string | number)[][]> | undefined;
  private unescapedMaps: Record<string, (string | number)[][]> | undefined;

  hasData(): boolean {
    return this.rules !== null || this.docs.size > 0;
  }

  clear(): void {
    this.docs.clear();
    this.rules = null;
    this.wrappers = undefined;
    this.unescapedMaps = undefined;
  }

  takeSlice(): FirestoreSnapshotSlice {
    const slice: FirestoreSnapshotSlice = { firestore: Object.fromEntries(this.docs) };
    if (this.rules !== null) slice.firestoreRules = this.rules;
    if (this.wrappers !== undefined) slice.firestoreWrappers = this.wrappers;
    if (this.unescapedMaps !== undefined) slice.firestoreUnescapedMaps = this.unescapedMaps;
    this.clear();
    return slice;
  }

  rawSnapshot(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [path, data] of this.docs) {
      out[path] = structuredClone(data);
    }
    return out;
  }

  snapshot(): FirestoreSnapshotSlice {
    const slice: FirestoreSnapshotSlice = { firestore: this.rawSnapshot() };
    if (this.rules !== null) slice.firestoreRules = this.rules;
    if (this.wrappers !== undefined) slice.firestoreWrappers = structuredClone(this.wrappers);
    if (this.unescapedMaps !== undefined) {
      slice.firestoreUnescapedMaps = structuredClone(this.unescapedMaps);
    }
    return slice;
  }

  loadSnapshot(
    data: FirestoreSnapshotSlice,
    onDocumentChange: (path: string) => void,
  ): void {
    if (typeof data.firestoreRules === 'string' && data.firestoreRules.length > 0) {
      this.rules = data.firestoreRules;
    }
    if (data.firestoreWrappers !== undefined) {
      this.wrappers = structuredClone(data.firestoreWrappers);
    }
    if (data.firestoreUnescapedMaps !== undefined) {
      this.unescapedMaps = structuredClone(data.firestoreUnescapedMaps);
    }
    for (const [path, docData] of Object.entries(data.firestore)) {
      this.docs.set(path, structuredClone(docData));
      onDocumentChange(path);
    }
  }

  getDocument(path: string): Record<string, unknown> | null {
    const doc = this.docs.get(path);
    return doc === undefined ? null : structuredClone(doc);
  }

  listDocuments(prefix: string): Array<{ path: string; data: Record<string, unknown> }> {
    const normalized = prefix.replace(/^\/+|\/+$/g, '');
    const matchPrefix = normalized.length === 0 ? '' : `${normalized}/`;
    const entries: Array<{ path: string; data: Record<string, unknown> }> = [];
    for (const [docPath, data] of this.docs) {
      if (matchPrefix === '' || docPath === normalized || docPath.startsWith(matchPrefix)) {
        entries.push({ path: docPath, data: structuredClone(data) });
      }
    }
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  setDocumentQuiet(path: string, data: Record<string, unknown>): void {
    this.docs.set(path, structuredClone(data));
  }

  setDocument(
    path: string,
    data: Record<string, unknown>,
    at: number,
    id: string,
  ): SandboxEvent {
    const before = this.docs.get(path) ?? null;
    const after = structuredClone(data ?? {});
    this.docs.set(path, after);
    return {
      kind: 'write',
      id,
      at,
      method: 'set',
      path,
      auth: null,
      data: structuredClone(after),
      priorState: before === null ? null : structuredClone(before),
      nextState: structuredClone(after),
      requestTime: requestTimeFromMs(at),
      detail: { admin: true },
    };
  }

  deleteDocument(
    path: string,
    at: number,
    id: string,
  ): { deleted: false } | { deleted: true; event: SandboxEvent } {
    const before = this.docs.get(path);
    if (before === undefined) return { deleted: false };
    this.docs.delete(path);
    return {
      deleted: true,
      event: {
        kind: 'write',
        id,
        at,
        method: 'delete',
        path,
        auth: null,
        priorState: structuredClone(before),
        nextState: null,
        requestTime: requestTimeFromMs(at),
        detail: { admin: true },
      },
    };
  }
}
