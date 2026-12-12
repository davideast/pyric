/**
 * `pyric/firestore` -- document + query reads.
 *
 * `getDoc` / `getDocs`: resolve the chainable ref under current auth, apply
 * any converter, and hand back a snapshot rehydrated to the modular-SDK
 * shape (see `snapshots.ts`).
 */
import { withFirestoreFirebaseError } from './errors.js';
import { FirebaseError } from '../sandbox/internal/firebase-error.js';
import type {
  AdminDocumentSnapshot as ChainDocSnap,
  AdminQuerySnapshot as ChainQuerySnap,
  DocumentData,
} from 'pyric/sandbox/admin-firestore';

import {
  targetOf,
  converterOf,
  tag,
  chainDocFor,
  chainQueryFor,
  assertHasExplicitOrderByForLimitToLast,
} from './state.js';
import {
  wrapSandboxDocSnap,
  applyConverterToDocSnap,
  tagSnapshotRefs,
  recordQuerySnapshot,
} from './snapshots.js';
import { attachQuerySnapshotToJson } from './ssr-snapshots.js';
import type {
  DocumentReference,
  DocumentSnapshot,
  Query,
  QuerySnapshot,
  QueryDocumentSnapshot,
  FirestoreDataConverter,
} from './types.js';
import { clientStateFor } from './client-state.js';
import { createSnapshotMetadata } from './snapshot-metadata.js';
import { forEachDocument } from './sandbox/for-each-document.js';
import { resolveQueryPlan } from './sandbox/client-listener-bridge.js';
import { computeDocumentChanges, createDocChanges } from './sandbox/snapshot-listeners.js';
import { beginFirestoreActivity } from './sdk-activity.js';
import { finishSdkRead, type SdkActivityHandle } from '../sandbox/internal/sdk-activity.js';

export function getDoc<T = DocumentData>(ref: DocumentReference<T>): Promise<DocumentSnapshot<T>> {
  return readDocumentAs(ref, 'getDoc');
}

const OFFLINE_DOC_MESSAGE = 'Failed to get document because the client is offline.';
const OFFLINE_DOC_SERVER_CACHED_MESSAGE =
  'Failed to get document from server. (However, this document does exist in the local cache. '
  + 'Run again without setting source to "server" to retrieve the cached document.)';
const OFFLINE_DOCS_SERVER_MESSAGE =
  'Failed to get documents from server. (However, these documents may exist in the local cache. '
  + 'Run again without setting source to "server" to retrieve the cached documents.)';
const CACHE_MISS_DOC_MESSAGE =
  "Failed to get document from cache. (However, this document may exist on the server. "
  + "Run again without setting 'source' in the GetOptions to attempt to retrieve the document from the server.)";

/** Keep served aliases on the same backend path while preserving their public name. */
export async function readDocumentAs<T = DocumentData>(
  ref: DocumentReference<T>,
  method: string,
): Promise<DocumentSnapshot<T>> {
  const source = method === 'getDocFromServer' ? 'server' : 'default';
  return readDocument(ref, beginFirestoreActivity(targetOf(ref), ref, method, 'operation'), source);
}

function finalizeDocSnapshot<T>(
  rawSnap: unknown,
  conv: ReturnType<typeof converterOf>,
  target: ReturnType<typeof targetOf>,
  metadataOverride?: ReturnType<typeof createSnapshotMetadata>,
): DocumentSnapshot<T> {
  let out: DocumentSnapshot<T>;
  if (conv) {
    out = applyConverterToDocSnap(
      rawSnap as unknown as ChainDocSnap,
      conv as FirestoreDataConverter<T>,
      target,
      'document',
    );
  } else {
    tagSnapshotRefs(rawSnap, target);
    out = wrapSandboxDocSnap<T>(rawSnap as object, target);
  }
  if (metadataOverride !== undefined) {
    Object.defineProperty(out, 'metadata', { value: metadataOverride, configurable: true });
  }
  return out;
}

/** Shared executor; the public caller supplies its own activity identity. */
export async function readDocument<T = DocumentData>(
  ref: DocumentReference<T>,
  activity: SdkActivityHandle,
  source: 'default' | 'server' = 'default',
): Promise<DocumentSnapshot<T>> {
  const target = targetOf(ref);
  const client = clientStateFor(target);
  client.syncMissingDatabaseOfflineState(target, ref.path);
  try {
    const conv = converterOf(ref);
    if (!client.isNetworkEnabled()) {
      const projected = client.overlay.projectDoc(ref.path);
      if (source === 'server') {
        if (projected.known && projected.data !== null) {
          throw new FirebaseError('unavailable', OFFLINE_DOC_SERVER_CACHED_MESSAGE);
        }
        throw new FirebaseError('unavailable', OFFLINE_DOC_MESSAGE);
      }
      if (projected.known && projected.data !== null) {
        const offlineSnap = client.overlay.buildOfflineDocSnapshot(ref.path);
        client.cachePath(ref.path);
        return finishSdkRead(activity, finalizeDocSnapshot<T>(offlineSnap, conv, target));
      }
      throw new FirebaseError('unavailable', OFFLINE_DOC_MESSAGE);
    }
    const snap = await withFirestoreFirebaseError(() => chainDocFor(target, ref).get());
    client.cachePath(ref.path);
    return finishSdkRead(activity, finalizeDocSnapshot<T>(snap, conv, target));
  } catch (error) {
    activity.fail();
    throw error;
  }
}

/** Explicit cache-only document read (`getDocFromCache`). */
export async function readCachedDocument<T = DocumentData>(
  ref: DocumentReference<T>,
  activity: SdkActivityHandle,
): Promise<DocumentSnapshot<T>> {
  const target = targetOf(ref);
  const client = clientStateFor(target);
  client.markStarted();
  try {
    const conv = converterOf(ref);
    const projected = client.overlay.projectDoc(ref.path);
    if (!projected.known || (!projected.hasPendingWrites && !client.isPathCached(ref.path))) {
      throw new FirebaseError('unavailable', CACHE_MISS_DOC_MESSAGE);
    }
    const cachedSnap = client.overlay.buildOfflineDocSnapshot(ref.path);
    const meta = createSnapshotMetadata(true, projected.data !== null && projected.hasPendingWrites);
    return finishSdkRead(activity, finalizeDocSnapshot<T>(cachedSnap, conv, target, meta));
  } catch (error) {
    activity.fail();
    throw error;
  }
}

export function getDocs<T = DocumentData>(query: Query<T>): Promise<QuerySnapshot<T>> {
  assertHasExplicitOrderByForLimitToLast(query as object);
  return readQueryAs(query, 'getDocs');
}

/** Keep served aliases on the same backend path while preserving their public name. */
export async function readQueryAs<T = DocumentData>(
  query: Query<T>,
  method: string,
): Promise<QuerySnapshot<T>> {
  const source = method === 'getDocsFromServer' ? 'server' : 'default';
  return readQuery(query, beginFirestoreActivity(targetOf(query), query, method, 'operation'), source);
}

function emptyCachedQuerySnapshot<T>(
  query: Query<T>,
  target: ReturnType<typeof targetOf>,
): QuerySnapshot<T> {
  const emptySnap = tag({
    query,
    size: 0,
    empty: true,
    docs: [],
    forEach: forEachDocument([]),
    docChanges: createDocChanges([], false),
    metadata: createSnapshotMetadata(true, false),
    toJSON: () => ({}),
  }, target) as QuerySnapshot<T>;
  attachQuerySnapshotToJson(emptySnap, target, query as object);
  recordQuerySnapshot(emptySnap, emptySnap, target, query as object, 'read');
  return emptySnap;
}

function finalizeQuerySnapshot<T>(
  query: Query<T>,
  snap: unknown,
  target: ReturnType<typeof targetOf>,
  client: ReturnType<typeof clientStateFor>,
  forceFromCache: boolean,
): QuerySnapshot<T> {
  const conv = converterOf(query);
  const rawDocs = (snap as unknown as ChainQuerySnap).docs;
  if (typeof (snap as { docChanges?: unknown }).docChanges !== 'function') {
    const rawChanges = computeDocumentChanges(
      undefined,
      rawDocs.map((doc) => ({ path: doc.ref.path })),
      rawDocs,
      () => false,
      () => rawDocs[0] as typeof rawDocs[number],
    );
    Object.defineProperty(snap, 'docChanges', {
      value: createDocChanges(rawChanges, false),
      configurable: true,
    });
  }
  const makeMetadata = (docPaths: readonly string[]) => {
    const base = client.querySnapshotMetadata(docPaths);
    if (!forceFromCache) return base;
    return createSnapshotMetadata(true, base.hasPendingWrites);
  };
  if (conv) {
    const c = conv as FirestoreDataConverter<T>;
    const wrappedDocs = rawDocs.map((d) =>
      applyConverterToDocSnap(
        d as unknown as ChainDocSnap,
        c,
        target,
        'query-child',
      ),
    ) as unknown as QuerySnapshot<T>['docs'];
    const changes = computeDocumentChanges(
      undefined,
      wrappedDocs.map((doc) => ({ path: doc.ref.path })),
      [...wrappedDocs],
      () => false,
      () => wrappedDocs[0] as QueryDocumentSnapshot<T>,
    );
    const wrapped = tag(
      {
        query,
        size: wrappedDocs.length,
        empty: wrappedDocs.length === 0,
        docs: wrappedDocs,
        forEach: forEachDocument(wrappedDocs),
        docChanges: createDocChanges(changes, false),
        metadata: makeMetadata(wrappedDocs.map((d) => d.ref.path)),
        toJSON: () => ({}),
      },
      target,
    );
    attachQuerySnapshotToJson(wrapped, target, query as object);
    if (!forceFromCache) {
      for (const document of wrappedDocs) client.cachePath(document.ref.path);
    }
    recordQuerySnapshot(wrapped, snap as object, target, query as object, 'read');
    return wrapped as QuerySnapshot<T>;
  }
  tagSnapshotRefs(snap, target);
  for (const d of rawDocs) {
    if (!forceFromCache) client.cachePath(d.ref.path);
    wrapSandboxDocSnap(d as object, target);
  }
  Object.defineProperty(snap, 'query', {
    value: query,
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(snap, 'metadata', {
    value: makeMetadata(rawDocs.map((d) => d.ref.path)),
    configurable: true,
  });
  recordQuerySnapshot(snap as object, snap as object, target, query as object, 'read');
  return snap as unknown as QuerySnapshot<T>;
}

/** Shared executor; the public caller supplies its own activity identity. */
export async function readQuery<T = DocumentData>(
  query: Query<T>,
  activity: SdkActivityHandle,
  source: 'default' | 'server' = 'default',
): Promise<QuerySnapshot<T>> {
  const target = targetOf(query);
  const client = clientStateFor(target);
  const missingDb = client.syncMissingDatabaseOfflineState(target);
  try {
    if (missingDb) {
      throw new FirebaseError('unavailable', OFFLINE_DOC_MESSAGE);
    }
    const chainQuery = chainQueryFor(target, query);
    let snap: unknown;
    if (!client.isNetworkEnabled()) {
      if (source === 'server') {
        throw new FirebaseError('unavailable', OFFLINE_DOCS_SERVER_MESSAGE);
      }
      const { scope, execution } = resolveQueryPlan(
        query as unknown as { readonly type?: string; readonly path?: string },
        chainQuery,
      );
      if (scope === undefined) {
        return finishSdkRead(activity, emptyCachedQuerySnapshot(query, target));
      }
      snap = client.overlay.buildOfflineQuerySnapshot(scope, execution, false).snapshot;
      return finishSdkRead(activity, finalizeQuerySnapshot(query, snap, target, client, true));
    }
    snap = await withFirestoreFirebaseError(() => chainQuery.get());
    client.cacheQuery(query as object);
    return finishSdkRead(activity, finalizeQuerySnapshot(query, snap, target, client, false));
  } catch (error) {
    activity.fail();
    throw error;
  }
}

/** Explicit cache-only query read (`getDocsFromCache`). */
export async function readCachedQuery<T = DocumentData>(
  query: Query<T>,
  activity: SdkActivityHandle,
): Promise<QuerySnapshot<T>> {
  const target = targetOf(query);
  const client = clientStateFor(target);
  client.markStarted();
  try {
    const chainQuery = chainQueryFor(target, query);
    const { scope, execution } = resolveQueryPlan(
      query as unknown as { readonly type?: string; readonly path?: string },
      chainQuery,
    );
    if (scope === undefined) {
      return finishSdkRead(activity, emptyCachedQuerySnapshot(query, target));
    }
    const snap = client.overlay.buildOfflineQuerySnapshot(scope, execution, false).snapshot;
    return finishSdkRead(activity, finalizeQuerySnapshot(query, snap, target, client, true));
  } catch (error) {
    activity.fail();
    throw error;
  }
}
