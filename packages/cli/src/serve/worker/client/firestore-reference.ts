import { CollectionReference, DocumentReference } from 'pyric/firestore/internal';
import { registerReferenceQueryValue } from 'pyric/firestore/internal/value-codec';
import type { FirestoreDataConverter, DocumentData } from 'pyric/firestore';
import type { CollRef } from '../protocol.js';
import { normalizeClientDatabaseId } from './firestore-database.js';
import { lastSegment, type ClientDb, type ClientPort, type CollRefHandle, type DocRefHandle } from './handles.js';
import { bindWorkerHandleOwner, getActiveWorkerDbForPort } from './firestore-lifecycle.js';

/** Resolve the `ClientDb` handle exposed as `.firestore` on worker references and queries. */
export function resolveClientDbHandle(
  port: ClientPort,
  owner?: object,
  databaseId?: string,
): ClientDb {
  const normalized = normalizeClientDatabaseId(databaseId);
  if (owner !== undefined && (owner as { __kind?: unknown }).__kind === 'client-db') {
    const db = owner as ClientDb;
    if (databaseId === undefined || normalizeClientDatabaseId(db.databaseId) === normalized) return db;
  }
  const active = getActiveWorkerDbForPort(port);
  if (active !== undefined && (databaseId === undefined || normalizeClientDatabaseId(active.databaseId) === normalized)) {
    return active;
  }
  if (normalized !== undefined) {
    return { __kind: 'client-db', type: 'firestore', port, databaseId: normalized };
  }
  return { __kind: 'client-db', type: 'firestore', port };
}

function parentCollectionPath(docPath: string): string {
  const slashIndex = docPath.lastIndexOf('/');
  if (slashIndex <= 0) {
    return '';
  }
  return docPath.slice(0, slashIndex);
}

function parentDocumentPath(collPath: string): string | null {
  const slashIndex = collPath.lastIndexOf('/');
  if (slashIndex <= 0) {
    return null;
  }
  return collPath.slice(0, slashIndex);
}

/** Collection handles are rebuilt per view so each carries its own converter. */
export function createCollectionReference<T = DocumentData>(
  port: ClientPort,
  path: string,
  converter: FirestoreDataConverter<unknown> | null,
  owner?: object,
  databaseId?: string,
): CollRefHandle<T> {
  let effectiveOwner = owner;
  if (effectiveOwner === undefined) {
    effectiveOwner = getActiveWorkerDbForPort(port);
  }
  const ownerDb = normalizeClientDatabaseId(
    databaseId ?? (effectiveOwner as { databaseId?: string } | undefined)?.databaseId,
  );
  function withConverter<A, D extends DocumentData = DocumentData>(
    next: FirestoreDataConverter<A, D>,
  ): CollRefHandle<A>;
  function withConverter(next: null): CollRefHandle;
  function withConverter(next: FirestoreDataConverter<unknown> | null): CollRefHandle<unknown> {
    return createCollectionReference(port, path, next, effectiveOwner, ownerDb);
  }
  const firestoreDb = resolveClientDbHandle(port, effectiveOwner, ownerDb);
  const descriptor: CollRef = { __ref: 'collection', path };
  const collRef = Object.assign(Object.create(CollectionReference.prototype) as CollRefHandle<T>, {
    __kind: 'coll-ref' as const,
    type: 'collection' as const,
    firestore: firestoreDb,
    descriptor,
    port,
    id: lastSegment(path),
    path,
    converter,
    withConverter,
  });
  Object.defineProperty(collRef, 'parent', {
    get(): DocRefHandle | null {
      const docPath = parentDocumentPath(path);
      if (docPath === null) {
        return null;
      }
      return createDocumentReference(port, docPath, null, effectiveOwner, ownerDb);
    },
    enumerable: true,
    configurable: true,
  });
  if (ownerDb !== undefined) {
    (collRef as { databaseId?: string }).databaseId = ownerDb;
  }
  return bindWorkerHandleOwner(collRef, effectiveOwner);
}

/** References returned by reads and factories share the receiving client's lifetime. */
export function createDocumentReference<T = DocumentData>(
  port: ClientPort,
  path: string,
  converter: FirestoreDataConverter<unknown> | null = null,
  owner?: object,
  databaseId?: string,
): DocRefHandle<T> {
  let effectiveOwner = owner;
  if (effectiveOwner === undefined) {
    effectiveOwner = getActiveWorkerDbForPort(port);
  }
  const ownerDb = normalizeClientDatabaseId(
    databaseId ?? (effectiveOwner as { databaseId?: string } | undefined)?.databaseId,
  );
  function withConverter<A, D extends DocumentData = DocumentData>(
    next: FirestoreDataConverter<A, D>,
  ): DocRefHandle<A>;
  function withConverter(next: null): DocRefHandle;
  function withConverter(next: FirestoreDataConverter<unknown> | null): DocRefHandle<unknown> {
    return createDocumentReference(port, path, next, effectiveOwner, ownerDb);
  }
  const firestoreDb = resolveClientDbHandle(port, effectiveOwner, ownerDb);
  const reference = Object.assign(Object.create(DocumentReference.prototype) as DocRefHandle<T>, {
    __kind: 'doc-ref' as const,
    type: 'document' as const,
    firestore: firestoreDb,
    descriptor: { __ref: 'doc' as const, path },
    port,
    id: lastSegment(path),
    path,
    converter,
    withConverter,
  });
  Object.defineProperty(reference, 'parent', {
    get(): CollRefHandle<T> {
      return createCollectionReference<T>(port, parentCollectionPath(path), converter, effectiveOwner, ownerDb);
    },
    enumerable: true,
    configurable: true,
  });
  if (ownerDb !== undefined) {
    (reference as { databaseId?: string }).databaseId = ownerDb;
  }
  registerReferenceQueryValue(reference, path, effectiveOwner ?? port, reference, ownerDb);
  return bindWorkerHandleOwner(reference, effectiveOwner);
}
