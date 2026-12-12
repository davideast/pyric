import { runSdkWrite, sdkActivity } from 'pyric/sandbox/internal';
import { beginWorkerFirestoreActivity } from './sdk-activity.js';
/**
 * Firestore write execution — single-document writes, `writeBatch`, and
 * `runTransaction` with read-set validation + retry for multi-tab correctness.
 */

import type { WriteDescriptor, TxnReadEntry, UpdateFieldDescriptor } from '../protocol.js';
import {
  normalizeMergeFields,
  parseUpdateArguments,
  validateSetWriteData,
} from 'pyric/firestore/internal/update-fields';
import { shouldIgnoreUndefinedForHandle } from 'pyric/firestore/internal';
import { encodeDocValue, DOC_VALUE_ENCODING } from 'pyric/firestore/internal/value-codec';
import { nextId } from './core.js';
import { clientDatabaseIdOf, firestoreDataRpc } from './firestore-database.js';
import type { ClientDb, DocRefHandle, CollRefHandle } from './handles.js';
import { makeDocSnapshot } from './snapshots.js';
import {
  assertWorkerFirestoreActive,
  markWorkerHandleStarted,
  ownerOfWorkerHandle,
} from './firestore-lifecycle.js';
import type { RawDocResult, ClientDocSnapshot } from './snapshots.js';
import { createDocumentReference } from './firestore-reference.js';
import { TransactionRetryBackoff } from './firestore-transaction-backoff.js';
import {
  TRANSACTION_NON_PROMISE_MESSAGE,
  assertSameFirestoreInstance,
  assertTransactionDocumentReference,
  assertWriteBatchNotCommitted,
  isPromiseReturn,
  isRetryableCallbackAbortedError,
} from './firestore-transaction-validation.js';
import {
  captureWorkerFirestoreCacheEpoch,
  enqueueWorkerOfflineWrite,
  generateWorkerAutoId,
  isWorkerFirestoreOffline,
  markWorkerCommittedWrite,
  recordWorkerOnlineDoc,
  type WorkerOfflineMutation,
} from './firestore-network.js';
import type {
  DocumentData,
  FieldPath,
  FirestoreDataConverter,
  PartialWithFieldValue,
  WithFieldValue,
} from 'pyric/firestore';
import { FirebaseError } from 'pyric/app';

interface ClientSetOptions {
  merge?: boolean;
  mergeFields?: readonly (string | FieldPath)[];
}

function captureSetOptions(
  options: ClientSetOptions | undefined,
): { merge?: boolean; mergeFields?: string[] } | undefined {
  if (options === undefined) return undefined;
  if (options.merge === true) {
    return { merge: true };
  }
  const captured: { merge?: boolean; mergeFields?: string[] } = {};
  if (options.merge !== undefined) captured.merge = options.merge;
  if (options.mergeFields !== undefined) {
    captured.mergeFields = normalizeMergeFields(options.mergeFields);
  }
  return captured;
}

/** Convert models before encoding; update payloads bypass model converters. */
function convertSetData<T>(
  methodName: string,
  ref: DocRefHandle<unknown> | CollRefHandle<unknown>,
  data: PartialWithFieldValue<T> | WithFieldValue<T>,
  options?: ClientSetOptions,
  targetDocPath?: string,
): DocumentData {
  const converter = ref.converter as FirestoreDataConverter<T> | null;
  let payload: unknown = data;
  if (converter !== null) {
    const usesMergeConverter =
      options !== undefined && (Boolean(options.merge) || options.mergeFields !== undefined);
    if (usesMergeConverter) {
      payload = converter.toFirestore(data, options);
    } else {
      payload = converter.toFirestore(data as WithFieldValue<T>);
    }
  }
  const isMerge = options !== undefined && (options.merge === true || options.mergeFields !== undefined);
  return validateSetWriteData(methodName, targetDocPath ?? ref.descriptor.path, payload, {
    isMerge,
    hasConverter: converter !== null,
    ignoreUndefinedProperties: shouldIgnoreUndefinedForHandle(ownerOfWorkerHandle(ref)),
    strictWrappers: true,
  });
}

export function setDoc<T = DocumentData>(
  ref: DocRefHandle<T>,
  data: WithFieldValue<T>,
): Promise<void>;
export function setDoc<T = DocumentData>(
  ref: DocRefHandle<T>,
  data: PartialWithFieldValue<T>,
  options: ClientSetOptions,
): Promise<void>;
export function setDoc<T = DocumentData>(
  ref: DocRefHandle<T>,
  data: WithFieldValue<T>,
  options?: ClientSetOptions,
): Promise<void>;
export function setDoc<T = DocumentData>(
  ref: DocRefHandle<T>,
  data: PartialWithFieldValue<T> | WithFieldValue<T>,
  options?: ClientSetOptions,
): Promise<void> {
  try {
    assertWorkerFirestoreActive(ref);
  } catch (error) {
    return Promise.reject(error);
  }
  markWorkerHandleStarted(ref);
  const capturedOptions = captureSetOptions(options);
  const payload = convertSetData('setDoc', ref, data, options);
  const encodedData = encodeDocValue(payload);
  return runSdkWrite(beginWorkerFirestoreActivity(ref, 'setDoc', 'operation'), async () => {
    const mutation: WorkerOfflineMutation = {
      kind: 'set',
      path: ref.descriptor.path,
      encodedData,
      options: capturedOptions,
    };
    const dbId = clientDatabaseIdOf(ref);
    const sendOnline = async (): Promise<void> => {
      await firestoreDataRpc(ref, {
        t: 'op',
        id: nextId(),
        method: 'setDoc',
        path: ref.descriptor.path,
        data: encodedData,
        valueEncoding: DOC_VALUE_ENCODING,
        options: capturedOptions,
      });
    };
    if (isWorkerFirestoreOffline(ref.port)) {
      return enqueueWorkerOfflineWrite(ref.port, [mutation], sendOnline, dbId);
    }
    const sinceEpoch = captureWorkerFirestoreCacheEpoch(ref.port, dbId);
    await sendOnline();
    markWorkerCommittedWrite(ref.port, [mutation], dbId, sinceEpoch);
  });
}

/**
 * Parse an update call with the Web SDK's rules and encode each field for
 * the wire. Field paths travel as segment vectors, so a `FieldPath` segment
 * that contains `.` stays one literal field name.
 */
function encodeUpdate(
  methodName: string,
  ref: DocRefHandle,
  dataOrField: unknown,
  rest: readonly unknown[],
): UpdateFieldDescriptor[] {
  return parseUpdateArguments(methodName, ref.descriptor.path, dataOrField, rest, {
    ignoreUndefinedProperties: shouldIgnoreUndefinedForHandle(ownerOfWorkerHandle(ref)),
    strictWrappers: true,
  })
    .map((field) => ({ path: [...field.path], value: encodeDocValue(field.value) }));
}

export function updateDoc(ref: DocRefHandle, data: Record<string, unknown>): Promise<void>;
export function updateDoc(
  ref: DocRefHandle,
  field: string | FieldPath,
  value: unknown,
  ...moreFieldsAndValues: unknown[]
): Promise<void>;
export function updateDoc(
  ref: DocRefHandle,
  dataOrField: Record<string, unknown> | string | FieldPath,
  ...valueAndMoreFieldsAndValues: unknown[]
): Promise<void> {
  try {
    assertWorkerFirestoreActive(ref);
  } catch (error) {
    return Promise.reject(error);
  }
  markWorkerHandleStarted(ref);
  const fields = encodeUpdate('updateDoc', ref, dataOrField, valueAndMoreFieldsAndValues);
  return runSdkWrite(beginWorkerFirestoreActivity(ref, 'updateDoc', 'operation'), async () => {
    const mutation: WorkerOfflineMutation = {
      kind: 'update',
      path: ref.descriptor.path,
      fields,
    };
    const dbId = clientDatabaseIdOf(ref);
    const sendOnline = async (): Promise<void> => {
      await firestoreDataRpc(ref, {
        t: 'op',
        id: nextId(),
        method: 'updateDoc',
        path: ref.descriptor.path,
        fields,
        valueEncoding: DOC_VALUE_ENCODING,
      });
    };
    if (isWorkerFirestoreOffline(ref.port)) {
      return enqueueWorkerOfflineWrite(ref.port, [mutation], sendOnline, dbId);
    }
    const sinceEpoch = captureWorkerFirestoreCacheEpoch(ref.port, dbId);
    await sendOnline();
    markWorkerCommittedWrite(ref.port, [mutation], dbId, sinceEpoch);
  });
}

export async function deleteDoc(ref: DocRefHandle): Promise<void> {
  assertWorkerFirestoreActive(ref);
  markWorkerHandleStarted(ref);
  return runSdkWrite(beginWorkerFirestoreActivity(ref, 'deleteDoc', 'operation'), async () => {
    const mutation: WorkerOfflineMutation = { kind: 'delete', path: ref.descriptor.path };
    const dbId = clientDatabaseIdOf(ref);
    const sendOnline = async (): Promise<void> => {
      await firestoreDataRpc(ref, {
        t: 'op',
        id: nextId(),
        method: 'deleteDoc',
        path: ref.descriptor.path,
      });
    };
    if (isWorkerFirestoreOffline(ref.port)) {
      return enqueueWorkerOfflineWrite(ref.port, [mutation], sendOnline, dbId);
    }
    const sinceEpoch = captureWorkerFirestoreCacheEpoch(ref.port, dbId);
    await sendOnline();
    markWorkerCommittedWrite(ref.port, [mutation], dbId, sinceEpoch);
  });
}

export function addDoc(
  coll: CollRefHandle,
  data: Record<string, unknown>,
): Promise<DocRefHandle> {
  try {
    assertWorkerFirestoreActive(coll);
  } catch (error) {
    return Promise.reject(error);
  }
  markWorkerHandleStarted(coll);
  const mintedId = generateWorkerAutoId();
  const mintedPath = `${coll.descriptor.path}/${mintedId}`;
  const payload = convertSetData('addDoc', coll, data, undefined, mintedPath);
  const encodedData = encodeDocValue(payload);
  return runSdkWrite(beginWorkerFirestoreActivity(coll, 'addDoc', 'operation'), async () => {
    const dbId = clientDatabaseIdOf(coll);
    const owner = ownerOfWorkerHandle(coll);
    if (isWorkerFirestoreOffline(coll.port)) {
      const mutation: WorkerOfflineMutation = { kind: 'set', path: mintedPath, encodedData };
      await enqueueWorkerOfflineWrite(coll.port, [mutation], async () => {
        await firestoreDataRpc(coll, {
          t: 'op',
          id: nextId(),
          method: 'setDoc',
          path: mintedPath,
          data: encodedData,
          valueEncoding: DOC_VALUE_ENCODING,
        });
      }, dbId);
      return createDocumentReference(coll.port, mintedPath, coll.converter, owner);
    }
    const sinceEpoch = captureWorkerFirestoreCacheEpoch(coll.port, dbId);
    const result = await firestoreDataRpc(coll, {
      t: 'op',
      id: nextId(),
      method: 'addDoc',
      collectionPath: coll.descriptor.path,
      data: encodedData,
      valueEncoding: DOC_VALUE_ENCODING,
    }) as { id: string; path: string };
    markWorkerCommittedWrite(coll.port, [{ kind: 'set', path: result.path, encodedData }], dbId, sinceEpoch);
    return createDocumentReference(coll.port, result.path, coll.converter, owner);
  });
}

// ─── writeBatch ──────────────────────────────────────────────────────────

/** Buffers `set`/`update`/`delete` and sends `batchCommit` on `.commit()`. */
interface ClientSetOperations {
  set<T = DocumentData>(ref: DocRefHandle<T>, data: WithFieldValue<T>): this;
  set<T = DocumentData>(ref: DocRefHandle<T>, data: PartialWithFieldValue<T>, options: ClientSetOptions): this;
  set<T = DocumentData>(ref: DocRefHandle<T>, data: WithFieldValue<T>, options?: ClientSetOptions): this;
}

export interface ClientWriteBatch extends ClientSetOperations {
  update(ref: DocRefHandle, data: Record<string, unknown>): ClientWriteBatch;
  update(ref: DocRefHandle, field: string | FieldPath, value: unknown, ...moreFieldsAndValues: unknown[]): ClientWriteBatch;
  delete(ref: DocRefHandle): ClientWriteBatch;
  commit(): Promise<void>;
}

export function writeBatch(db: ClientDb): ClientWriteBatch {
  assertWorkerFirestoreActive(db);
  markWorkerHandleStarted(db);
  const writes: WriteDescriptor[] = [];
  const offlineMutations: WorkerOfflineMutation[] = [];
  const port = db.port;
  let committed = false;

  const batch: ClientWriteBatch = {
    set<T = DocumentData>(
      ref: DocRefHandle<T>,
      data: PartialWithFieldValue<T> | WithFieldValue<T>,
      options?: ClientSetOptions,
    ) {
      assertWriteBatchNotCommitted(committed);
      assertSameFirestoreInstance(db, ref);
      const capturedOptions = captureSetOptions(options);
      const payload = convertSetData('WriteBatch.set', ref, data, options);
      const encodedData = encodeDocValue(payload);
      writes.push({ method: 'set', path: ref.descriptor.path, data: encodedData, valueEncoding: DOC_VALUE_ENCODING, options: capturedOptions });
      offlineMutations.push({ kind: 'set', path: ref.descriptor.path, encodedData, options: capturedOptions });
      return batch;
    },
    update(ref: DocRefHandle, dataOrField: unknown, ...rest: unknown[]) {
      assertWriteBatchNotCommitted(committed);
      assertSameFirestoreInstance(db, ref);
      const fields = encodeUpdate('WriteBatch.update', ref, dataOrField, rest);
      writes.push({ method: 'update', path: ref.descriptor.path, fields, valueEncoding: DOC_VALUE_ENCODING });
      offlineMutations.push({ kind: 'update', path: ref.descriptor.path, fields });
      return batch;
    },
    delete(ref) {
      assertWriteBatchNotCommitted(committed);
      assertSameFirestoreInstance(db, ref);
      writes.push({ method: 'delete', path: ref.descriptor.path });
      offlineMutations.push({ kind: 'delete', path: ref.descriptor.path });
      return batch;
    },
    commit() {
      assertWriteBatchNotCommitted(committed);
      try {
        assertWorkerFirestoreActive(db);
      } catch (error) {
        return Promise.reject(error);
      }
      committed = true;
      const dbId = clientDatabaseIdOf(db);
      const sendOnline = async (): Promise<void> => {
        await firestoreDataRpc(db, {
          t: 'op',
          id: nextId(),
          method: 'batchCommit',
          writes: [...writes],
        });
      };
      return runSdkWrite(
        beginGroupActivity(db, 'writeBatch.commit'),
        async () => {
          if (isWorkerFirestoreOffline(port)) {
            await enqueueWorkerOfflineWrite(port, offlineMutations, sendOnline, dbId);
            return;
          }
          const sinceEpoch = captureWorkerFirestoreCacheEpoch(port, dbId);
          await sendOnline();
          markWorkerCommittedWrite(port, offlineMutations, dbId, sinceEpoch);
        },
        () => ({
          documentWrites: writes.filter((write) => write.method !== 'delete').length,
          documentDeletes: writes.filter((write) => write.method === 'delete').length,
        }),
      );
    },
  };
  return batch;
}

// ─── runTransaction ──────────────────────────────────────────────────────

/** Client-side transaction handle. */
export interface ClientTransaction extends ClientSetOperations {
  get<T = DocumentData>(ref: DocRefHandle<T>): Promise<ClientDocSnapshot<T>>;
  update(ref: DocRefHandle, data: Record<string, unknown>): ClientTransaction;
  update(ref: DocRefHandle, field: string | FieldPath, value: unknown, ...moreFieldsAndValues: unknown[]): ClientTransaction;
  delete(ref: DocRefHandle): ClientTransaction;
}

/**
 * Maximum number of times the client will retry `updateFn` on a
 * worker-reported conflict (`aborted`). Matches Firestore SDK default.
 */
const TXN_MAX_ATTEMPTS = 5;

/**
 * Run a transaction. Mirrors `pyric/firestore`'s `runTransaction(db, fn)`.
 *
 * MULTI-TAB CORRECTNESS — READ-SET VALIDATION + RETRY
 * ----------------------------------------------------
 * A transaction spans two messages: the `txn.get` RPC (read) and the
 * `txnCommit` RPC (commit). Between those two messages another tab may
 * write to a doc the current tab read — a silent lost update without
 * validation. We fix this the standard way:
 *
 *   1. Each `txn.get(ref)` records `{ path, data }` in a per-attempt
 *      read-set (`data` is the raw `SerializedDocData` the worker
 *      returned, or `null` if the doc was missing).
 *   2. `txnCommit` carries both `reads` (the read-set) and `writes`.
 *   3. The worker re-reads each doc inside a sandbox transaction, re-
 *      serializes it the same way, and compares the JSON strings.
 *      Any mismatch → `{ ok: false, error: { code: 'aborted' } }`.
 *   4. On `aborted`, the client discards the result of `updateFn` and
 *      re-runs it with a fresh transaction object (fresh reads, empty
 *      write buffer). Up to `TXN_MAX_ATTEMPTS` attempts are made.
 *   5. After the cap, throws `failed-precondition`.
 */
export function runTransaction<R>(
  db: ClientDb,
  updateFn: (txn: ClientTransaction) => Promise<R> | R,
  options?: { maxAttempts?: number },
): Promise<R> {
  if (options?.maxAttempts !== undefined && options.maxAttempts < 1) {
    throw new FirebaseError('invalid-argument', 'Max attempts must be at least 1');
  }
  try {
    assertWorkerFirestoreActive(db);
  } catch (error) {
    return Promise.reject(error);
  }
  markWorkerHandleStarted(db);

  return runSdkWrite(beginGroupActivity(db, 'runTransaction'), async () => {
    const dbId = clientDatabaseIdOf(db);
    const maxAttempts = options?.maxAttempts ?? TXN_MAX_ATTEMPTS;

    let attemptsRemaining = maxAttempts;
    let hasAttempts = attemptsRemaining > 0;
    const retryBackoff = new TransactionRetryBackoff();
    while (hasAttempts) {
      const waitedMs = await retryBackoff.waitForNextAttempt();
      if (waitedMs > 0) {
        assertWorkerFirestoreActive(db);
      }
      attemptsRemaining -= 1;
      const reads: TxnReadEntry[] = [];
      const writes: WriteDescriptor[] = [];
      let hasWrites = false;
      let stickyError: FirebaseError | undefined;
      const readExistence = new Map<string, boolean>();
      const writtenPaths = new Set<string>();

      const txn: ClientTransaction = {
        get<T = DocumentData>(ref: DocRefHandle<T>): Promise<ClientDocSnapshot<T>> {
          assertTransactionDocumentReference(ref);
          assertSameFirestoreInstance(db, ref);
          return (async () => {
            assertWorkerFirestoreActive(ref);
            if (hasWrites) {
              const err = new FirebaseError(
                'invalid-argument',
                'Firestore transactions require all reads to be executed before all writes.',
              );
              stickyError ??= err;
              throw err;
            }
            const rawResult = await firestoreDataRpc(db, {
              t: 'op',
              id: nextId(),
              method: 'getDoc',
              path: ref.descriptor.path,
              activity: { groupKind: 'transaction' },
            }) as RawDocResult;
            const serialized = rawResult.data;
            const hasData = rawResult.exists && serialized !== undefined;
            let readData: typeof serialized | null = null;
            if (hasData) {
              readData = serialized;
            }
            reads.push({
              path: ref.descriptor.path,
              data: readData,
            });
            if (!writtenPaths.has(ref.descriptor.path) && !readExistence.has(ref.descriptor.path)) {
              readExistence.set(ref.descriptor.path, Boolean(rawResult.exists));
            }

            recordWorkerOnlineDoc(ref.port, ref.descriptor.path, rawResult.exists, rawResult.data, dbId);
            return makeDocSnapshot(rawResult, ref.port, ref);
          })();
        },
        set<T = DocumentData>(
          ref: DocRefHandle<T>,
          data: PartialWithFieldValue<T> | WithFieldValue<T>,
          options?: ClientSetOptions,
        ) {
          assertSameFirestoreInstance(db, ref);
          const capturedOptions = captureSetOptions(options);
          const payload = convertSetData('Transaction.set', ref, data, options);
          hasWrites = true;
          writtenPaths.add(ref.descriptor.path);
          writes.push({ method: 'set', path: ref.descriptor.path, data: encodeDocValue(payload), valueEncoding: DOC_VALUE_ENCODING, options: capturedOptions });
          return txn;
        },
        update(ref: DocRefHandle, dataOrField: unknown, ...rest: unknown[]) {
          assertSameFirestoreInstance(db, ref);
          const fields = encodeUpdate('Transaction.update', ref, dataOrField, rest);
          hasWrites = true;
          if (readExistence.get(ref.descriptor.path) === false && !writtenPaths.has(ref.descriptor.path)) {
            stickyError ??= new FirebaseError(
              'invalid-argument',
              "Can't update a document that doesn't exist.",
            );
            return txn;
          }
          writtenPaths.add(ref.descriptor.path);
          writes.push({ method: 'update', path: ref.descriptor.path, fields, valueEncoding: DOC_VALUE_ENCODING });
          return txn;
        },
        delete(ref) {
          assertSameFirestoreInstance(db, ref);
          hasWrites = true;
          writtenPaths.add(ref.descriptor.path);
          readExistence.set(ref.descriptor.path, false);
          writes.push({ method: 'delete', path: ref.descriptor.path });
          return txn;
        },
      };

      const rawOut = updateFn(txn);
      if (!isPromiseReturn<R>(rawOut)) {
        throw new Error(TRANSACTION_NON_PROMISE_MESSAGE);
      }
      let result: R;
      try {
        result = await rawOut;
      } catch (callbackErr) {
        if (isRetryableCallbackAbortedError(callbackErr) && attemptsRemaining > 0) {
          hasAttempts = true;
          continue;
        }
        throw callbackErr;
      }
      if (stickyError) throw stickyError;

      try {
        const sinceEpoch = captureWorkerFirestoreCacheEpoch(db.port, dbId);
        await firestoreDataRpc(db, {
          t: 'op',
          id: nextId(),
          method: 'txnCommit',
          reads: [...reads],
          writes: [...writes],
        });
        const committedMutations: WorkerOfflineMutation[] = [];
        for (const w of writes) {
          if (w.method === 'set') {
            committedMutations.push({ kind: 'set', path: w.path, encodedData: w.data, options: w.options });
          } else if (w.method === 'update' && w.fields !== undefined) {
            committedMutations.push({ kind: 'update', path: w.path, fields: w.fields });
          } else if (w.method === 'delete') {
            committedMutations.push({ kind: 'delete', path: w.path });
          }
        }
        markWorkerCommittedWrite(db.port, committedMutations, dbId, sinceEpoch);
        return result;
      } catch (err) {
        const isErrorObject = err !== null && typeof err === 'object';
        const isConflict = isErrorObject && 'code' in err && err.code === 'aborted';
        if (isConflict) {
          // Conflict detected — retry updateFn on the next attempt.
          hasAttempts = attemptsRemaining > 0;
          continue;
        }
        // Permission-denied, not-found, etc. — propagate immediately.
        throw err;
      }
    }

    // Exceeded max attempts.
    throw new FirebaseError(
      'failed-precondition',
      `Transaction failed after ${maxAttempts} attempts due to repeated conflicts. ` +
        'Another tab is concurrently writing to the same documents.',
    );
  });
}

function beginGroupActivity(db: ClientDb, method: string) {
  return sdkActivity.begin({ app: db.port, method, kind: 'operation',
    source: { service: 'firestore', target: '/', key: 'database' } });
}
