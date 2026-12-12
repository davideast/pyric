/**
 * Explicit client-cache (`getDocFromCache`, `getDocsFromCache`) and offline
 * read execution for the SharedWorker and Node-hosted WebSocket Firestore
 * planes (`FS-148`, `FW-16`).
 */
import { FirebaseError } from 'pyric/app';
import { finishSdkRead, type SdkActivityHandle } from 'pyric/sandbox/internal';
import type { TargetDescriptor } from '../protocol.js';
import { isDisconnectedPort } from './core.js';
import { clientDatabaseIdOf } from './firestore-database.js';
import {
  assertWorkerFirestoreActive,
  markWorkerHandleStarted,
  ownerOfWorkerHandle,
} from './firestore-lifecycle.js';
import {
  buildWorkerOfflineWire,
  readWorkerCachedDocProjection,
} from './firestore-network.js';
import { assertExecutableQueryDescriptor } from './firestore-query-validation.js';
import type { CollRefHandle, DocRefHandle, QueryHandle } from './handles.js';
import { beginWorkerFirestoreActivity } from './sdk-activity.js';
import {
  makeDocSnapshot,
  makeQuerySnapshot,
  type ClientDocSnapshot,
  type ClientQuerySnapshot,
  type RawQueryResult,
} from './snapshots.js';
import type { DocumentData } from 'pyric/firestore';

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

function assertPortConnected(target: DocRefHandle<unknown> | CollRefHandle | QueryHandle): void {
  if (isDisconnectedPort(target.port)) {
    throw new FirebaseError('failed-precondition', 'The client has already been terminated.');
  }
}

export function readWorkerOfflineDocument<T = DocumentData>(
  ref: DocRefHandle<T>,
  method: string,
  activity: SdkActivityHandle,
): ClientDocSnapshot<T> {
  assertPortConnected(ref);
  const dbId = clientDatabaseIdOf(ref);
  const projected = readWorkerCachedDocProjection(ref.port, ref.descriptor.path, dbId);
  if (method === 'getDocFromServer') {
    if (projected.known && projected.result.exists) {
      throw new FirebaseError('unavailable', OFFLINE_DOC_SERVER_CACHED_MESSAGE);
    }
    throw new FirebaseError('unavailable', OFFLINE_DOC_MESSAGE);
  }
  if (projected.known && projected.result.exists) {
    const offlineMeta = Object.freeze({
      fromCache: true,
      hasPendingWrites: projected.result.hasPendingWrites === true,
    });
    return finishSdkRead(activity, makeDocSnapshot(projected.result, ref.port, ref, offlineMeta));
  }
  throw new FirebaseError('unavailable', OFFLINE_DOC_MESSAGE);
}

export function readWorkerOfflineQuery(
  source: CollRefHandle | QueryHandle,
  method: string,
  sourceDescriptor: TargetDescriptor,
  activity: SdkActivityHandle,
): ClientQuerySnapshot {
  assertPortConnected(source);
  if (method === 'getDocsFromServer') {
    throw new FirebaseError('unavailable', OFFLINE_DOCS_SERVER_MESSAGE);
  }
  const dbId = clientDatabaseIdOf(source);
  const offlineResult = buildWorkerOfflineWire(source.port, sourceDescriptor, dbId) as RawQueryResult;
  const offlineMeta = Object.freeze({
    fromCache: true,
    hasPendingWrites: offlineResult.docs.some((d) => d.hasPendingWrites === true),
  });
  return finishSdkRead(
    activity,
    makeQuerySnapshot(
      offlineResult,
      source.port,
      source.converter,
      undefined,
      sourceDescriptor,
      offlineMeta,
      ownerOfWorkerHandle(source),
      dbId,
    ),
  );
}

export async function readWorkerDocFromCache<T = DocumentData>(
  ref: DocRefHandle<T>,
): Promise<ClientDocSnapshot<T>> {
  assertWorkerFirestoreActive(ref);
  assertPortConnected(ref);
  markWorkerHandleStarted(ref);
  const activity = beginWorkerFirestoreActivity(ref, 'getDocFromCache', 'operation');
  try {
    const dbId = clientDatabaseIdOf(ref);
    const projected = readWorkerCachedDocProjection(ref.port, ref.descriptor.path, dbId);
    if (!projected.known) {
      throw new FirebaseError('unavailable', CACHE_MISS_DOC_MESSAGE);
    }
    const metadata = Object.freeze({
      fromCache: true,
      hasPendingWrites: projected.result.exists && Boolean(projected.result.hasPendingWrites),
    });
    return finishSdkRead(activity, makeDocSnapshot(projected.result, ref.port, ref, metadata));
  } catch (error) {
    activity.fail();
    throw error;
  }
}

export async function readWorkerQueryFromCache(
  source: CollRefHandle | QueryHandle,
): Promise<ClientQuerySnapshot> {
  assertWorkerFirestoreActive(source);
  assertPortConnected(source);
  markWorkerHandleStarted(source);
  const activity = beginWorkerFirestoreActivity(source, 'getDocsFromCache', 'operation');
  try {
    if (source.__kind === 'query') {
      assertExecutableQueryDescriptor(source.descriptor.constraints);
    }
    let sourceDescriptor: TargetDescriptor = (source as QueryHandle).descriptor;
    if (source.__kind === 'coll-ref') {
      sourceDescriptor = (source as CollRefHandle).descriptor;
    }
    const dbId = clientDatabaseIdOf(source);
    const offlineResult = buildWorkerOfflineWire(source.port, sourceDescriptor, dbId) as RawQueryResult;
    const cacheMeta = Object.freeze({
      fromCache: true,
      hasPendingWrites: offlineResult.docs.some((d) => d.hasPendingWrites === true),
    });
    return finishSdkRead(
      activity,
      makeQuerySnapshot(
        offlineResult,
        source.port,
        source.converter,
        undefined,
        sourceDescriptor,
        cacheMeta,
        ownerOfWorkerHandle(source),
        dbId,
      ),
    );
  } catch (error) {
    activity.fail();
    throw error;
  }
}
