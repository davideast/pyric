import { runSdkWrite } from '../sandbox/internal/sdk-write-activity.js';
import { FirebaseError } from '../sandbox/internal/firebase-error.js';
import { beginFirestoreGroupActivity } from './sdk-activity.js';
import { toFirestoreFirebaseError, withFirestoreFirebaseError } from './errors.js';
/**
 * `pyric/firestore` — transactions + batched writes.
 *
 * `runTransaction` and `writeBatch`. Handles resolve a chainable bound to
 * the current user and freeze that identity for the duration.
 */
import type {
  Transaction as ChainTransaction,
  Query as ChainQuery,
  AdminQuerySnapshot,
} from 'pyric/sandbox/admin-firestore';

import {
  targetOf,
  sandboxDb,
  tag,
  converterOf,
  type Target,
} from './state.js';
import { clientStateFor } from './client-state.js';
import { applyConverterToDocSnap, tagSnapshotRefs, wrapSandboxDocSnap } from './snapshots.js';
import { registerAtomicWriterCreate } from './internal/atomic-create.js';
import { chainUpdateFromMarkedFields, parseChainUpdate, validationOptionsForTarget } from './chain-update.js';
import type { OfflineMutation } from './sandbox/client-offline-overlay.js';
import {
  fieldPathKey,
  parseUpdateArguments,
  parseWebMergeFields,
  updateFieldsData,
  validateSetWriteData,
} from './sandbox/update-fields.js';
import { FieldPath } from './field-values.js';
import { markUserWriteValue } from './sandbox/unescaped-map.js';
import type { SetOptions } from './writes.js';
import {
  DocumentReference,
  type DocumentData,
  type DocumentSnapshot,
  type Firestore,
  type FirestoreDataConverter,
  type PartialWithFieldValue,
  type Transaction,
  type TransactionOptions,
  type WithFieldValue,
  type WriteBatch,
} from './types.js';

const WRITE_BATCH_COMMITTED_MESSAGE =
  'A write batch can no longer be used after commit() has been called.';
const TRANSACTION_NON_PROMISE_MESSAGE =
  'Transaction callback must return a Promise';

function isPromiseReturn<R>(value: unknown): value is Promise<R> {
  return value !== null
    && value !== undefined
    && typeof (value as { then?: unknown }).then === 'function'
    && typeof (value as { catch?: unknown }).catch === 'function';
}

function assertTransactionDocumentReference(
  candidate: unknown,
): asserts candidate is DocumentReference<unknown> {
  if (candidate !== null && typeof candidate === 'object' && candidate instanceof DocumentReference && !('where' in candidate)) {
    return;
  }
  const kind = candidate !== null && typeof candidate === 'object' ? (candidate as { type?: unknown }).type : undefined;
  let description = 'an invalid value';
  if (kind === 'collection') {
    description = 'a custom CollectionReference object';
  } else if (kind === 'query') {
    description = 'a custom Query object';
  }
  throw new FirebaseError('invalid-argument', `Expected type 'DocumentReference', but it was: ${description}`);
}

// ─── Transactions + batches ───────────────────────────────────────────

/** Apply the model converter before the backing adapter captures document data. */
function convertSetData<T>(
  methodName: string,
  ref: DocumentReference<T>,
  data: PartialWithFieldValue<T> | WithFieldValue<T>,
  target: Target,
  options?: SetOptions,
): DocumentData {
  const converter = converterOf(ref) as FirestoreDataConverter<T> | null | undefined;
  let payload: unknown = data;
  if (converter !== undefined && converter !== null) {
    const usesMergeConverter =
      options !== undefined && (Boolean(options.merge) || options.mergeFields !== undefined);
    if (usesMergeConverter) {
      payload = converter.toFirestore(data, options);
    } else {
      payload = converter.toFirestore(data as WithFieldValue<T>);
    }
  }
  const isMerge = options !== undefined && (options.merge === true || options.mergeFields !== undefined);
  const checked = validateSetWriteData(methodName, ref.path, payload, {
    ...validationOptionsForTarget(target),
    isMerge,
    hasConverter: converter !== undefined && converter !== null,
    mergeFieldValidation: options?.merge !== true && options?.mergeFields !== undefined
      ? (dropped) => { parseWebMergeFields(methodName, ref.path, options.mergeFields!, dropped); }
      : undefined,
  });
  return markUserWriteValue(checked) as DocumentData;
}

function prepareAtomicSetOptions(
  methodName: string,
  path: string,
  payload: DocumentData,
  options?: SetOptions,
): { readonly chainOptions?: SetOptions; readonly mergeFields?: string[] } {
  if (options === undefined) return {};
  if (options.merge === true) return { chainOptions: { merge: true } };
  if (options.mergeFields !== undefined) {
    const segments = parseWebMergeFields(methodName, path, options.mergeFields, payload);
    return {
      chainOptions: { mergeFields: segments.map((parts) => new FieldPath(...parts)) },
      mergeFields: segments.map(fieldPathKey),
    };
  }
  return { chainOptions: options };
}

function assertMatchingDatabaseTarget(owner: Target, candidate: object): void {
  const refTarget = targetOf(candidate);
  const ownerDb = owner.databaseId ?? '(default)';
  const refDb = refTarget.databaseId ?? '(default)';
  const differentApp =
    owner.app !== undefined && refTarget.app !== undefined && owner.app !== refTarget.app;
  if (owner.sandbox !== refTarget.sandbox || ownerDb !== refDb || differentApp) {
    throw new FirebaseError(
      'invalid-argument',
      'Provided document reference is from a different Firestore instance.',
    );
  }
}

export function runTransaction<R>(
  db: Firestore,
  fn: (tx: Transaction) => Promise<R> | R,
  options?: TransactionOptions,
): Promise<R> {
  if (options?.maxAttempts !== undefined && options.maxAttempts < 1) {
    throw new FirebaseError('invalid-argument', 'Max attempts must be at least 1');
  }
  const target = targetOf(db);
  const client = clientStateFor(target);
  const missingDb = client.syncMissingDatabaseOfflineState(target);
  if (missingDb) {
    return Promise.reject(
      new FirebaseError('unavailable', 'Failed to get document because the client is offline.'),
    );
  }
  // For sandbox-live, the transaction runs under the auth captured at
  // `runTransaction` start and stays identity-stable until completion.
  const database = sandboxDb(target);
  const touchedPaths = new Set<string>();
  return runSdkWrite(
    beginFirestoreGroupActivity(target, 'runTransaction'),
    async () => {
      const result = await withFirestoreFirebaseError(() => database.runTransaction((backing) => {
        touchedPaths.clear();
        let hasWrites = false;
        let stickyError: FirebaseError | undefined;
        const readExistence = new Map<string, boolean>();
        const writtenPaths = new Set<string>();
        const baseGet = modularTransactionRead(backing.get.bind(backing), database, target);
        function get<T = DocumentData>(reference: DocumentReference<T>): Promise<DocumentSnapshot<T> & { exists(): boolean }>;
        function get(query: ChainQuery): Promise<AdminQuerySnapshot>;
        function get<T>(reference: DocumentReference<T> | ChainQuery): Promise<(DocumentSnapshot<T> & { exists(): boolean }) | AdminQuerySnapshot> {
          assertTransactionDocumentReference(reference);
          assertMatchingDatabaseTarget(target, reference as object);
          return (async () => {
            if (hasWrites) {
              const err = new FirebaseError(
                'invalid-argument',
                'Firestore transactions require all reads to be executed before all writes.',
              );
              stickyError ??= err;
              throw err;
            }
            const snap = await baseGet(reference as DocumentReference<T>);
            if (!writtenPaths.has(reference.path) && !readExistence.has(reference.path)) {
              readExistence.set(reference.path, snap.exists());
            }
            return snap;
          })();
        }
        const transaction: Transaction = {
          get,
          set<T = DocumentData>(
            ref: DocumentReference<T>,
            data: PartialWithFieldValue<T> | WithFieldValue<T>,
            options?: SetOptions,
          ) {
            assertMatchingDatabaseTarget(target, ref as object);
            const payload = convertSetData('Transaction.set', ref, data, target, options);
            const { chainOptions } = prepareAtomicSetOptions('Transaction.set', ref.path, payload, options);
            hasWrites = true;
            writtenPaths.add(ref.path);
            backing.set(database.doc(ref.path), payload, chainOptions);
            touchedPaths.add(ref.path);
            return transaction;
          },
          update(ref, dataOrField: unknown, ...rest: unknown[]) {
            assertMatchingDatabaseTarget(target, ref as object);
            const args = parseChainUpdate('Transaction.update', ref.path, dataOrField, rest, validationOptionsForTarget(target));
            hasWrites = true;
            if (readExistence.get(ref.path) === false && !writtenPaths.has(ref.path)) {
              stickyError ??= new FirebaseError(
                'invalid-argument',
                "Can't update a document that doesn't exist.",
              );
              return transaction;
            }
            writtenPaths.add(ref.path);
            backing.update(database.doc(ref.path), ...args);
            touchedPaths.add(ref.path);
            return transaction;
          },
          delete(ref) {
            assertMatchingDatabaseTarget(target, ref as object);
            hasWrites = true;
            writtenPaths.add(ref.path);
            readExistence.set(ref.path, false);
            backing.delete(database.doc(ref.path));
            touchedPaths.add(ref.path);
            return transaction;
          },
        };
        registerAtomicWriterCreate(transaction, (ref, data) => {
          assertMatchingDatabaseTarget(target, ref as object);
          const payload = convertSetData('Transaction.create', ref, data, target);
          hasWrites = true;
          writtenPaths.add(ref.path);
          backing.create(database.doc(ref.path), payload);
          touchedPaths.add(ref.path);
        });
        const rawOut = fn(transaction);
        if (!isPromiseReturn<R>(rawOut)) {
          throw new Error(TRANSACTION_NON_PROMISE_MESSAGE);
        }
        return rawOut.then((out) => {
          if (stickyError) throw stickyError;
          return out;
        });
      }, options));
      for (const path of touchedPaths) client.cachePath(path);
      return result;
    },
  );
}

/** Normalize document results without moving reads outside the transaction. */
function modularTransactionRead(read: ChainTransaction['get'], database: ReturnType<typeof sandboxDb>, target: Target): Transaction['get'] {
  const client = clientStateFor(target);
  function get<T = DocumentData>(reference: DocumentReference<T>): Promise<DocumentSnapshot<T> & { exists(): boolean }>;
  function get(query: ChainQuery): Promise<AdminQuerySnapshot>;
  async function get<T>(reference: DocumentReference<T> | ChainQuery): Promise<(DocumentSnapshot<T> & { exists(): boolean }) | AdminQuerySnapshot> {
    const readsQuery = 'where' in reference;
    if (readsQuery) return withFirestoreFirebaseError(() => read(reference));
    const snapshot = await withFirestoreFirebaseError(() => read(database.doc(reference.path)));
    client.cachePath(reference.path);
    const converter = converterOf(reference);
    const hasConverter = converter !== undefined && converter !== null;
    if (hasConverter) {
      return applyConverterToDocSnap(snapshot, converter as FirestoreDataConverter<T>, target, 'document');
    }
    tagSnapshotRefs(snapshot, target);
    return wrapSandboxDocSnap<T>(snapshot, target);
  }
  return get;
}

export function writeBatch(db: Firestore): WriteBatch {
  const target = targetOf(db);
  const client = clientStateFor(target);
  client.syncMissingDatabaseOfflineState(target);
  const database = sandboxDb(target);
  const backing = database.batch();
  const touchedPaths = new Set<string>();
  const offlineMutations: OfflineMutation[] = [];
  let writes = 0;
  let deletes = 0;
  let committed = false;
  function assertNotCommitted(): void {
    if (committed) {
      throw new FirebaseError('failed-precondition', WRITE_BATCH_COMMITTED_MESSAGE);
    }
  }
  function withBatchError<R>(fn: () => R): R {
    try {
      return fn();
    } catch (error) {
      throw toFirestoreFirebaseError(error);
    }
  }
  const batch: WriteBatch = {
    set<T = DocumentData>(
      ref: DocumentReference<T>,
      data: PartialWithFieldValue<T> | WithFieldValue<T>,
      options?: SetOptions,
    ) {
      assertNotCommitted();
      assertMatchingDatabaseTarget(target, ref as object);
      const payload = convertSetData('WriteBatch.set', ref, data, target, options);
      const { chainOptions, mergeFields } = prepareAtomicSetOptions('WriteBatch.set', ref.path, payload, options);
      withBatchError(() => backing.set(database.doc(ref.path), payload, chainOptions));
      offlineMutations.push({
        kind: 'set',
        path: ref.path,
        data: payload,
        merge: options?.merge === true,
        mergeFields,
      });
      touchedPaths.add(ref.path);
      writes++;
      return batch;
    },
    update(ref, dataOrField: unknown, ...rest: unknown[]) {
      assertNotCommitted();
      assertMatchingDatabaseTarget(target, ref as object);
      const parsed = parseUpdateArguments('WriteBatch.update', ref.path, dataOrField, rest, validationOptionsForTarget(target))
        .map((f) => ({ path: f.path, value: markUserWriteValue(f.value) }));
      const args = chainUpdateFromMarkedFields(parsed);
      withBatchError(() => backing.update(database.doc(ref.path), ...args));
      offlineMutations.push({
        kind: 'update',
        path: ref.path,
        data: updateFieldsData(parsed),
      });
      touchedPaths.add(ref.path);
      writes++;
      return batch;
    },
    delete(ref) {
      assertNotCommitted();
      assertMatchingDatabaseTarget(target, ref as object);
      withBatchError(() => backing.delete(database.doc(ref.path)));
      offlineMutations.push({ kind: 'delete', path: ref.path });
      touchedPaths.add(ref.path);
      deletes++;
      return batch;
    },
    commit(options) {
      assertNotCommitted();
      committed = true;
      return runSdkWrite(
        beginFirestoreGroupActivity(target, 'writeBatch.commit'),
        () => client.runWrite(
          () => withFirestoreFirebaseError(() => backing.commit(options)),
          touchedPaths,
          offlineMutations,
        ),
        () => ({ documentWrites: writes, documentDeletes: deletes }),
      );
    },
  };
  registerAtomicWriterCreate(batch, (ref, data) => {
    assertNotCommitted();
    assertMatchingDatabaseTarget(target, ref as object);
    const payload = convertSetData('WriteBatch.create', ref, data, target);
    withBatchError(() => backing.create(database.doc(ref.path), payload));
    offlineMutations.push({ kind: 'set', path: ref.path, data: payload });
    touchedPaths.add(ref.path);
    writes++;
  });
  return tag(batch, target);
}
