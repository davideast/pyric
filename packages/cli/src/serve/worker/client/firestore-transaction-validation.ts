/**
 * Client-side transaction and batch validation helpers for the worker Firestore
 * surface (#1368: FW-6, FW-7, FW-9).
 */
import { FirebaseError } from 'pyric/app';
import { clientDatabaseIdOf } from './firestore-database.js';
import { ownerOfWorkerHandle } from './firestore-lifecycle.js';
import type { ClientDb, DocRefHandle } from './handles.js';

export const WRITE_BATCH_COMMITTED_MESSAGE =
  'A write batch can no longer be used after commit() has been called.';

export const TRANSACTION_NON_PROMISE_MESSAGE =
  'Transaction callback must return a Promise';

export function assertWriteBatchNotCommitted(committed: boolean): void {
  if (committed) {
    throw new FirebaseError('failed-precondition', WRITE_BATCH_COMMITTED_MESSAGE);
  }
}

export function assertSameFirestoreInstance(db: ClientDb, ref: DocRefHandle<unknown>): void {
  const ownerDbId = clientDatabaseIdOf(db) ?? '(default)';
  const refDbId = clientDatabaseIdOf(ref) ?? '(default)';
  const ownerApp = (db as { app?: unknown }).app;
  const refOwner = ownerOfWorkerHandle(ref) as { app?: unknown } | undefined;
  const refApp = refOwner?.app ?? (ref.firestore as { app?: unknown } | undefined)?.app;
  const differentApp = ownerApp !== undefined && refApp !== undefined && ownerApp !== refApp;
  if (ref.port !== db.port || ownerDbId !== refDbId || differentApp) {
    throw new FirebaseError(
      'invalid-argument',
      'Provided document reference is from a different Firestore instance.',
    );
  }
}

export function assertTransactionDocumentReference(
  candidate: unknown,
): asserts candidate is DocRefHandle<unknown> {
  if (
    candidate !== null
    && typeof candidate === 'object'
    && (candidate as { __kind?: unknown }).__kind === 'doc-ref'
    && (candidate as { type?: unknown }).type === 'document'
  ) {
    return;
  }
  const kind = candidate !== null && typeof candidate === 'object'
    ? (candidate as { type?: unknown }).type
    : undefined;
  let description = 'an invalid value';
  if (kind === 'collection') {
    description = 'a custom CollectionReference object';
  } else if (kind === 'query') {
    description = 'a custom Query object';
  }
  throw new FirebaseError('invalid-argument', `Expected type 'DocumentReference', but it was: ${description}`);
}

export function isPromiseReturn<R>(value: unknown): value is Promise<R> {
  return value !== null
    && value !== undefined
    && typeof (value as { then?: unknown }).then === 'function'
    && typeof (value as { catch?: unknown }).catch === 'function';
}

export function isRetryableCallbackAbortedError(error: unknown): boolean {
  return error instanceof Error
    && (error instanceof FirebaseError || error.name === 'FirebaseError')
    && (error as { code?: unknown }).code === 'aborted';
}
