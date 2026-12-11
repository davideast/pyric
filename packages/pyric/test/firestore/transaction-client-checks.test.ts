/**
 * Regression suite for #1368: Firestore transactions and batches —
 * swallowed errors, non-Promise returns, error shapes, aborted retries,
 * custom error/value pass-through, committed batch reuse, cross-instance refs,
 * and converter options (FW-6, FW-7, FW-8, FW-9, FW-12).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { types } from 'node:util';
import {
  deleteApp as deleteUpstreamApp,
  initializeApp as initializeUpstreamApp,
  FirebaseError as UpstreamFirebaseError,
} from 'firebase/app';
import * as upstreamFs from 'firebase/firestore';
import { deleteApp, FirebaseError, getApps, initializeApp } from 'pyric/app';
import { resetAppRegistryForTests } from 'pyric/app/internal';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/firestore';
import {
  collection,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  getDocs,
  getFirestore,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  where,
  writeBatch,
  type FirestoreDataConverter,
  type SetOptions,
  type SnapshotOptions,
} from 'pyric/firestore';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

const DENY_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if false; }
  }
}`;

class DomainError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
  }
}

function captureSync(fn: () => unknown): unknown {
  try {
    const out = fn();
    if (out !== null && typeof out === 'object' && typeof (out as Promise<unknown>).catch === 'function') {
      (out as Promise<unknown>).catch(() => undefined);
    }
    return undefined;
  } catch (err) {
    return err;
  }
}

describe('Firestore transactions and batches client checks (#1368)', () => {
  const sandboxes: Array<ReturnType<typeof initializeSandbox>> = [];
  function setup(rules = OPEN_RULES) {
    const sandbox = initializeSandbox();
    sandboxes.push(sandbox);
    setRules(sandbox, rules);
    return { sandbox, db: getFirestore(sandbox) };
  }
  beforeEach(async () => {
    await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)));
    await resetAppRegistryForTests();
  });
  afterEach(async () => {
    for (const sb of sandboxes.splice(0)) sb.dispose();
    await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)));
    await resetAppRegistryForTests();
  });

  describe('FW-6: swallowed errors and non-Promise transaction returns', () => {
    it('rejects with invalid-argument and commits nothing when read-after-write is swallowed', async () => {
      const { db } = setup();
      const target = doc(db, 'items/swallowed');
      const other = doc(db, 'items/other');

      let caught: unknown;
      try {
        await runTransaction(db, async (tx) => {
          tx.set(target, { a: 1 });
          try {
            await tx.get(other);
          } catch {
            // Swallowed by user callback.
          }
          return 'should-not-commit';
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FirebaseError);
      expect((caught as FirebaseError).code).toBe('invalid-argument');
      expect((caught as FirebaseError).message).toBe(
        'Firestore transactions require all reads to be executed before all writes.',
      );
      expect((await getDoc(target)).exists()).toBe(false);
    });

    it('rejects non-Promise returns with plain Error matching upstream and commits nothing', async () => {
      const { db } = setup();
      const target = doc(db, 'items/non-promise');
      const upApp = initializeUpstreamApp({ projectId: 'demo-1368-fw6', apiKey: 'fake' }, 'up-1368-fw6');
      const upDb = upstreamFs.getFirestore(upApp);

      try {
        const cases: Array<[string, () => unknown]> = [
          ['string', () => 'not-a-promise'],
          ['undefined', () => undefined],
          ['null', () => null],
          ['number', () => 42],
          ['thenable-without-catch', () => ({ then: (resolve: (v: number) => void) => resolve(1) })],
        ];

        for (const [label, makeReturn] of cases) {
          let pyErr: unknown;
          try {
            await runTransaction(db, ((tx) => {
              tx.set(target, { label });
              return makeReturn();
            }) as (tx: Parameters<Parameters<typeof runTransaction>[1]>[0]) => Promise<unknown>);
          } catch (err) {
            pyErr = err;
          }

          let upErr: unknown;
          try {
            await upstreamFs.runTransaction(upDb, (() => makeReturn()) as never);
          } catch (err) {
            upErr = err;
          }

          expect(pyErr).toBeInstanceOf(Error);
          expect(pyErr).not.toBeInstanceOf(FirebaseError);
          expect((pyErr as { code?: unknown }).code).toBeUndefined();
          expect((pyErr as Error).message).toBe((upErr as Error).message);
          expect((pyErr as Error).message).toBe('Transaction callback must return a Promise');
          expect((await getDoc(target)).exists()).toBe(false);
        }
      } finally {
        await deleteUpstreamApp(upApp);
      }
    });
  });

  describe('FW-7: error shapes, maxAttempts, tx.get doc-ref guard, and aborted retries', () => {
    it('rejects update after reading a missing doc with invalid-argument and writes nothing', async () => {
      const { db } = setup();
      const missing = doc(db, 'items/missing');
      const sibling = doc(db, 'items/sibling');

      let caught: unknown;
      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(missing);
          expect(snap.exists()).toBe(false);
          tx.set(sibling, { ok: true });
          tx.update(missing, { a: 1 });
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FirebaseError);
      expect((caught as FirebaseError).code).toBe('invalid-argument');
      expect((caught as FirebaseError).message).toBe("Can't update a document that doesn't exist.");
      expect((await getDoc(missing)).exists()).toBe(false);
      expect((await getDoc(sibling)).exists()).toBe(false);
    });

    it('synchronously throws invalid-argument for maxAttempts <= 0', () => {
      const { db } = setup();
      for (const bad of [0, -1, -5]) {
        const err = captureSync(() => runTransaction(db, async () => 1, { maxAttempts: bad }));
        expect(err).toBeInstanceOf(FirebaseError);
        expect((err as FirebaseError).code).toBe('invalid-argument');
        expect((err as FirebaseError).message).toBe('Max attempts must be at least 1');
      }
    });

    it('refuses CollectionReference and Query in modular tx.get()', async () => {
      const { db } = setup();
      await setDoc(doc(db, 'items/a'), { n: 1 });
      const coll = collection(db, 'items');
      const q = query(coll, where('n', '==', 1));

      for (const badTarget of [coll, q]) {
        let caught: unknown;
        try {
          await runTransaction(db, async (tx) => {
            await tx.get(badTarget as never);
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FirebaseError);
        expect((caught as FirebaseError).code).toBe('invalid-argument');
      }
    });

    it('retries async callback rejection with FirebaseError("aborted") up to maxAttempts', async () => {
      const { db } = setup();
      const ref = doc(db, 'items/retry-aborted');

      // Succeeds on retry without committing writes from failed attempts.
      let attempts = 0;
      const value = await runTransaction(
        db,
        async (tx) => {
          attempts += 1;
          if (attempts < 3) {
            tx.set(ref, { staleAttempt: attempts });
            throw new FirebaseError('aborted', `transient-${attempts}`);
          }
          tx.set(ref, { finalAttempt: attempts });
          return 'recovered';
        },
        { maxAttempts: 4 },
      );

      expect(attempts).toBe(3);
      expect(value).toBe('recovered');
      expect((await getDoc(ref)).data()).toEqual({ finalAttempt: 3 });

      // Exhaustion rethrows the callback's own aborted FirebaseError unchanged.
      let exhaustedAttempts = 0;
      const terminalErr = new FirebaseError('aborted', 'still-aborted');
      let caught: unknown;
      try {
        await runTransaction(
          db,
          async () => {
            exhaustedAttempts += 1;
            throw terminalErr;
          },
          { maxAttempts: 3 },
        );
      } catch (err) {
        caught = err;
      }

      expect(exhaustedAttempts).toBe(3);
      expect(caught).toBe(terminalErr);
      expect((caught as FirebaseError).code).toBe('aborted');

      // Sync throw of aborted is NOT retried (matches upstream TransactionRunner).
      let syncAttempts = 0;
      let syncCaught: unknown;
      try {
        await runTransaction(
          db,
          (() => {
            syncAttempts += 1;
            throw terminalErr;
          }) as () => Promise<void>,
          { maxAttempts: 3 },
        );
      } catch (err) {
        syncCaught = err;
      }
      expect(syncAttempts).toBe(1);
      expect(syncCaught).toBe(terminalErr);

      // Non-FirebaseError with code === 'aborted' is NOT retried.
      let domainAttempts = 0;
      const domainAborted = new DomainError('aborted', 'user-aborted');
      let domainCaught: unknown;
      try {
        await runTransaction(
          db,
          async () => {
            domainAttempts += 1;
            throw domainAborted;
          },
          { maxAttempts: 3 },
        );
      } catch (err) {
        domainCaught = err;
      }
      expect(domainAttempts).toBe(1);
      expect(domainCaught).toBe(domainAborted);
    });
  });

  describe('FW-8: custom error pass-through and unwrapped return values', () => {
    it('propagates custom coded errors and non-Error throws without rewrapping', async () => {
      const { db } = setup();
      const customErr = new DomainError('INSUFFICIENT_FUNDS', 'balance too low');

      let caughtCustom: unknown;
      try {
        await runTransaction(db, async () => {
          throw customErr;
        });
      } catch (err) {
        caughtCustom = err;
      }
      expect(caughtCustom).toBe(customErr);
      expect(caughtCustom).toBeInstanceOf(DomainError);
      expect(caughtCustom).not.toBeInstanceOf(FirebaseError);
      expect((caughtCustom as DomainError).code).toBe('INSUFFICIENT_FUNDS');

      for (const primitive of ['plain-string-error', null, 123, { custom: true }]) {
        let caughtRaw: unknown = Symbol('unset');
        try {
          await runTransaction(db, async () => {
            throw primitive;
          });
        } catch (err) {
          caughtRaw = err;
        }
        expect(caughtRaw).toBe(primitive);
      }
    });

    it('returns plain objects, arrays, and Maps unwrapped (not wrapped in Proxy)', async () => {
      const { db } = setup();
      const plain = { ok: true, nested: { n: 1 } };
      const returnedPlain = await runTransaction(db, async () => plain);
      expect(returnedPlain).toBe(plain);
      expect(types.isProxy(returnedPlain)).toBe(false);

      const map = new Map([['k', 'v']]);
      const returnedMap = await runTransaction(db, async () => map);
      expect(returnedMap).toBe(map);
      expect(types.isProxy(returnedMap)).toBe(false);
      expect(returnedMap.get('k')).toBe('v');

      const list = [1, 2, 3];
      const returnedList = await runTransaction(db, async () => list);
      expect(returnedList).toBe(list);
      expect(types.isProxy(returnedList)).toBe(false);
    });
  });

  describe('FW-9: WriteBatch post-commit guard and cross-instance references', () => {
    it('synchronously refuses set/update/delete/commit after commit() online, offline, and after failure', async () => {
      const { db } = setup();
      const ref = doc(db, 'items/b1');
      const upApp = initializeUpstreamApp({ projectId: 'demo-1368-fw9', apiKey: 'fake' }, 'up-1368-fw9');
      const upDb = upstreamFs.getFirestore(upApp);

      try {
        const upBatch = upstreamFs.writeBatch(upDb);
        await upBatch.commit();
        const upSetErr = captureSync(() => upBatch.set(upstreamFs.doc(upDb, 'items/b1'), { x: 1 })) as UpstreamFirebaseError;
        const upCommitErr = captureSync(() => upBatch.commit()) as UpstreamFirebaseError;

        // Online committed batch
        const batch = writeBatch(db);
        batch.set(ref, { v: 1 });
        await batch.commit();

        for (const op of [
          () => batch.set(ref, { v: 2 }),
          () => batch.update(ref, { v: 2 }),
          () => batch.delete(ref),
          () => batch.commit(),
        ]) {
          const err = captureSync(op);
          expect(err).toBeInstanceOf(FirebaseError);
          expect((err as FirebaseError).code).toBe(upSetErr.code);
          expect((err as FirebaseError).message).toBe(upSetErr.message);
          expect((err as FirebaseError).message).toBe(upCommitErr.message);
        }

        // Offline committed batch must ALSO refuse further use before reconnect
        await disableNetwork(db);
        const offlineBatch = writeBatch(db);
        offlineBatch.set(ref, { v: 10 });
        const pendingCommit = offlineBatch.commit();
        for (const op of [
          () => offlineBatch.set(ref, { v: 11 }),
          () => offlineBatch.update(ref, { v: 11 }),
          () => offlineBatch.delete(ref),
          () => offlineBatch.commit(),
        ]) {
          const err = captureSync(op);
          expect(err).toBeInstanceOf(FirebaseError);
          expect((err as FirebaseError).code).toBe('failed-precondition');
          expect((err as FirebaseError).message).toBe(
            'A write batch can no longer be used after commit() has been called.',
          );
        }
        await enableNetwork(db);
        await pendingCommit;
        expect((await getDoc(ref)).data()).toEqual({ v: 10 });

        // Failed commit still marks the batch as committed
        const { db: deniedDb } = setup(DENY_RULES);
        const deniedRef = doc(deniedDb, 'items/denied');
        const failedBatch = writeBatch(deniedDb);
        failedBatch.set(deniedRef, { v: 1 });
        await expect(failedBatch.commit()).rejects.toMatchObject({ code: 'permission-denied' });
        const afterFailErr = captureSync(() => failedBatch.set(deniedRef, { v: 2 }));
        expect(afterFailErr).toBeInstanceOf(FirebaseError);
        expect((afterFailErr as FirebaseError).code).toBe('failed-precondition');
      } finally {
        await deleteUpstreamApp(upApp);
      }
    });

    it('refuses references from a different Sandbox or FirebaseApp in writeBatch and runTransaction', async () => {
      const first = setup();
      const second = setup();
      const foreignRef = doc(second.db, 'items/x');

      const batch = writeBatch(first.db);
      for (const op of [
        () => batch.set(foreignRef, { a: 1 }),
        () => batch.update(foreignRef, { a: 1 }),
        () => batch.delete(foreignRef),
      ]) {
        const err = captureSync(op);
        expect(err).toBeInstanceOf(FirebaseError);
        expect((err as FirebaseError).code).toBe('invalid-argument');
        expect((err as FirebaseError).message).toBe(
          'Provided document reference is from a different Firestore instance.',
        );
      }

      for (const txOp of [
        async (tx: Parameters<Parameters<typeof runTransaction>[1]>[0]) => { await tx.get(foreignRef); },
        async (tx: Parameters<Parameters<typeof runTransaction>[1]>[0]) => { tx.set(foreignRef, { a: 1 }); },
        async (tx: Parameters<Parameters<typeof runTransaction>[1]>[0]) => { tx.update(foreignRef, { a: 1 }); },
        async (tx: Parameters<Parameters<typeof runTransaction>[1]>[0]) => { tx.delete(foreignRef); },
      ]) {
        await expect(runTransaction(first.db, txOp)).rejects.toMatchObject({
          code: 'invalid-argument',
          message: 'Provided document reference is from a different Firestore instance.',
        });
      }

      // Distinct FirebaseApp handles sharing the runtime config also reject cross-instance references
      const appA = initializeApp({ projectId: 'proj-1368' }, 'app-1368-a');
      const appB = initializeApp({ projectId: 'proj-1368' }, 'app-1368-b');
      try {
        const dbA = getFirestore(appA);
        const dbB = getFirestore(appB);
        const refB = doc(dbB, 'items/x');
        const appBatch = writeBatch(dbA);
        const appErr = captureSync(() => appBatch.set(refB, { a: 1 }));
        expect(appErr).toBeInstanceOf(FirebaseError);
        expect((appErr as FirebaseError).code).toBe('invalid-argument');
        expect((appErr as FirebaseError).message).toBe(
          'Provided document reference is from a different Firestore instance.',
        );
      } finally {
        await deleteApp(appA);
        await deleteApp(appB);
      }
    });
  });

  describe('FW-12: converter options across setDoc, writeBatch, runTransaction, and reads', () => {
    it('forwards toFirestore options on merge/mergeFields and fromFirestore options on reads', async () => {
      const { db } = setup();
      const toCalls: Array<{ argCount: number; options: SetOptions | undefined }> = [];
      const fromCalls: Array<{ argCount: number; options: SnapshotOptions | undefined }> = [];

      interface Note {
        title?: string;
        count?: number;
        createdAt?: unknown;
      }

      const converter: FirestoreDataConverter<Note> = {
        toFirestore(model: Note, options?: SetOptions) {
          toCalls.push({ argCount: arguments.length, options });
          const out: Record<string, unknown> = {};
          if (model.title !== undefined) out.dbTitle = model.title;
          if (model.count !== undefined) out.dbCount = model.count;
          if (model.createdAt !== undefined) out.dbCreatedAt = model.createdAt;
          return out;
        },
        fromFirestore(snapshot, options) {
          fromCalls.push({ argCount: arguments.length, options });
          const raw = snapshot.data(options);
          return {
            title: raw.dbTitle as string | undefined,
            count: raw.dbCount as number | undefined,
            createdAt: raw.dbCreatedAt,
          };
        },
      };

      const rawRef = doc(db, 'notes/n1');
      const typedRef = rawRef.withConverter(converter);

      // setDoc: full, { merge: false }, { merge: true }, { mergeFields }
      await setDoc(typedRef, { title: 'v1', count: 1 });
      await setDoc(typedRef, { title: 'v1b', count: 2 }, { merge: false });
      await setDoc(typedRef, { count: 3 }, { merge: true });
      await setDoc(typedRef, { title: 'v2', count: 999 }, { mergeFields: ['dbTitle'] });
      expect((await getDoc(rawRef)).data()).toEqual({ dbTitle: 'v2', dbCount: 3 });

      // writeBatch.set: full, merge, mergeFields
      const batch = writeBatch(db);
      batch.set(typedRef, { count: 4 }, { merge: true });
      batch.set(typedRef, { title: 'v3', count: 888 }, { mergeFields: ['dbTitle'] });
      await batch.commit();
      expect((await getDoc(rawRef)).data()).toEqual({ dbTitle: 'v3', dbCount: 4 });

      // runTransaction: tx.get with options & tx.set with merge/mergeFields
      const txRead = await runTransaction(db, async (tx) => {
        const snap = await tx.get(typedRef);
        const d1 = snap.data();
        const d2 = snap.data({ serverTimestamps: 'estimate' });
        tx.set(typedRef, { count: 5 }, { merge: true });
        tx.set(typedRef, { title: 'v4', count: 777 }, { mergeFields: ['dbTitle'] });
        return { d1, d2 };
      });
      expect(txRead.d1).toEqual({ title: 'v3', count: 4, createdAt: undefined });
      expect(txRead.d2).toEqual({ title: 'v3', count: 4, createdAt: undefined });
      expect((await getDoc(rawRef)).data()).toEqual({ dbTitle: 'v4', dbCount: 5 });

      expect(toCalls).toEqual([
        { argCount: 1, options: undefined },
        { argCount: 1, options: undefined },
        { argCount: 2, options: { merge: true } },
        { argCount: 2, options: { mergeFields: ['dbTitle'] } },
        { argCount: 2, options: { merge: true } },
        { argCount: 2, options: { mergeFields: ['dbTitle'] } },
        { argCount: 2, options: { merge: true } },
        { argCount: 2, options: { mergeFields: ['dbTitle'] } },
      ]);

      // getDoc, getDocs, onSnapshot with SnapshotOptions (pending serverTimestamp estimate)
      await disableNetwork(db);
      const pending = setDoc(typedRef, { title: 'offline', createdAt: serverTimestamp() }, { merge: true });
      const offDoc = await getDoc(typedRef);
      expect(offDoc.data()?.createdAt).toBeNull();
      expect(offDoc.data({ serverTimestamps: 'estimate' })?.createdAt).toBeInstanceOf(Timestamp);

      const offQuery = await getDocs(collection(db, 'notes').withConverter(converter));
      expect(offQuery.docs[0]?.data()?.createdAt).toBeNull();
      expect(offQuery.docs[0]?.data({ serverTimestamps: 'estimate' })?.createdAt).toBeInstanceOf(Timestamp);

      const listenerObserved = await new Promise<{ none: unknown; estimate: unknown }>((resolve, reject) => {
        const unsub = onSnapshot(
          typedRef,
          (snap) => {
            unsub();
            resolve({
              none: snap.data()?.createdAt,
              estimate: snap.data({ serverTimestamps: 'estimate' })?.createdAt,
            });
          },
          reject,
        );
      });
      expect(listenerObserved.none).toBeNull();
      expect(listenerObserved.estimate).toBeInstanceOf(Timestamp);

      await enableNetwork(db);
      await pending;

      // Every fromFirestore call received 2 args with an options object ({} or explicit)
      expect(fromCalls.length).toBeGreaterThanOrEqual(8);
      expect(fromCalls.every((c) => c.argCount === 2 && c.options !== undefined)).toBe(true);
      expect(fromCalls.some((c) => c.options?.serverTimestamps === 'estimate')).toBe(true);
    });
  });
});
