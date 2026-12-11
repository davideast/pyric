/**
 * Served worker-client regression suite for #1368:
 * Firestore transactions and batches (FW-6, FW-7, FW-8, FW-9, FW-12).
 */
import { describe, expect, it } from 'bun:test';
import { types } from 'node:util';
import { FirebaseError } from 'pyric/app';
import { setRules } from 'pyric/sandbox/firestore';
import {
  Timestamp,
  type FirestoreDataConverter,
  type SetOptions,
  type SnapshotOptions,
} from 'pyric/firestore';
import * as client from '../../../src/serve/worker/index.js';
import { connectClientToHost, makeHostCtx } from './integration-support.js';
import { restoreSharedWorker } from './oracle-captures/support.ts';

restoreSharedWorker();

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

describe('worker client Firestore transactions and batches checks (#1368)', () => {
  it('FW-6: rejects swallowed read-after-write and non-Promise returns without committing', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    try {
      const { db } = connectClientToHost(host, 'worker://div-1368-fw6');
      const target = client.doc(db, 'items/swallowed');
      const other = client.doc(db, 'items/other');

      let swallowedErr: unknown;
      try {
        await client.runTransaction(db, async (tx) => {
          tx.set(target, { a: 1 });
          try {
            await tx.get(other);
          } catch {
            // Swallowed by user callback.
          }
          return 'should-not-commit';
        });
      } catch (err) {
        swallowedErr = err;
      }
      expect(swallowedErr).toBeInstanceOf(FirebaseError);
      expect((swallowedErr as FirebaseError).code).toBe('invalid-argument');
      expect((await client.getDoc(target)).exists()).toBe(false);

      const nonPromiseTarget = client.doc(db, 'items/non-promise');
      for (const makeReturn of [
        () => 'not-a-promise',
        () => undefined,
        () => null,
        () => ({ then: (resolve: (v: number) => void) => resolve(1) }),
      ]) {
        let caught: unknown;
        try {
          await client.runTransaction(db, ((tx) => {
            tx.set(nonPromiseTarget, { bad: true });
            return makeReturn();
          }) as (tx: client.ClientTransaction) => Promise<unknown>);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(FirebaseError);
        expect((caught as { code?: unknown }).code).toBeUndefined();
        expect((caught as Error).message).toBe('Transaction callback must return a Promise');
        expect((await client.getDoc(nonPromiseTarget)).exists()).toBe(false);
      }
    } finally {
      host.sandbox.dispose();
    }
  });

  it('FW-7: enforces maxAttempts <= 0, refuses collection/query in tx.get, and retries async aborted', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    try {
      const { db } = connectClientToHost(host, 'worker://div-1368-fw7');
      const ref = client.doc(db, 'items/a');
      await client.setDoc(ref, { n: 1 });

      for (const bad of [0, -1]) {
        const err = captureSync(() => client.runTransaction(db, async () => 1, { maxAttempts: bad }));
        expect(err).toBeInstanceOf(FirebaseError);
        expect((err as FirebaseError).code).toBe('invalid-argument');
        expect((err as FirebaseError).message).toBe('Max attempts must be at least 1');
      }

      const coll = client.collection(db, 'items');
      const q = client.query(coll, client.where('n', '==', 1));
      for (const badTarget of [coll, q]) {
        let caught: unknown;
        try {
          await client.runTransaction(db, async (tx) => {
            await tx.get(badTarget as never);
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FirebaseError);
        expect((caught as FirebaseError).code).toBe('invalid-argument');
      }

      // Async FirebaseError('aborted') retries and commits only the succeeding attempt.
      let attempts = 0;
      const retryRef = client.doc(db, 'items/retry');
      const res = await client.runTransaction(
        db,
        async (tx) => {
          attempts += 1;
          if (attempts === 1) {
            tx.set(retryRef, { stale: true });
            throw new FirebaseError('aborted', 'transient');
          }
          tx.set(retryRef, { final: true });
          return 'ok';
        },
        { maxAttempts: 2 },
      );
      expect(attempts).toBe(2);
      expect(res).toBe('ok');
      expect((await client.getDoc(retryRef)).data()).toEqual({ final: true });

      // Exhaustion rethrows the callback's aborted FirebaseError unchanged.
      let exhaustedAttempts = 0;
      const terminalErr = new FirebaseError('aborted', 'exhausted-aborted');
      let caughtExhausted: unknown;
      try {
        await client.runTransaction(
          db,
          async () => {
            exhaustedAttempts += 1;
            throw terminalErr;
          },
          { maxAttempts: 2 },
        );
      } catch (err) {
        caughtExhausted = err;
      }
      expect(exhaustedAttempts).toBe(2);
      expect(caughtExhausted).toBe(terminalErr);

      // Sync throw of aborted is NOT retried.
      let syncAttempts = 0;
      let syncCaught: unknown;
      try {
        await client.runTransaction(
          db,
          (() => {
            syncAttempts += 1;
            throw terminalErr;
          }) as () => Promise<void>,
          { maxAttempts: 2 },
        );
      } catch (err) {
        syncCaught = err;
      }
      expect(syncAttempts).toBe(1);
      expect(syncCaught).toBe(terminalErr);

      // Non-FirebaseError with code === 'aborted' is NOT retried.
      let domainAttempts = 0;
      const domainAborted = new DomainError('aborted', 'user-domain-aborted');
      let domainCaught: unknown;
      try {
        await client.runTransaction(
          db,
          async () => {
            domainAttempts += 1;
            throw domainAborted;
          },
          { maxAttempts: 2 },
        );
      } catch (err) {
        domainCaught = err;
      }
      expect(domainAttempts).toBe(1);
      expect(domainCaught).toBe(domainAborted);
    } finally {
      host.sandbox.dispose();
    }
  }, 15_000);

  it('FW-8: preserves custom coded errors, non-Error throws, and unwrapped return values', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    try {
      const { db } = connectClientToHost(host, 'worker://div-1368-fw8');
      const domainErr = new DomainError('INSUFFICIENT_FUNDS', 'low balance');

      let caught: unknown;
      try {
        await client.runTransaction(db, async () => {
          throw domainErr;
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(domainErr);
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).not.toBeInstanceOf(FirebaseError);

      let caughtRaw: unknown;
      try {
        await client.runTransaction(db, async () => {
          throw 'raw-string-error';
        });
      } catch (err) {
        caughtRaw = err;
      }
      expect(caughtRaw).toBe('raw-string-error');

      const payload = { ok: true, map: new Map([['a', 1]]) };
      const returned = await client.runTransaction(db, async () => payload);
      expect(returned).toBe(payload);
      expect(types.isProxy(returned)).toBe(false);
      expect(returned.map.get('a')).toBe(1);
    } finally {
      host.sandbox.dispose();
    }
  });

  it('FW-9: synchronously rejects committed WriteBatch reuse and cross-instance refs', async () => {
    const hostA = await makeHostCtx();
    const hostB = await makeHostCtx();
    setRules(hostA.sandbox, OPEN_RULES);
    setRules(hostB.sandbox, OPEN_RULES);
    try {
      const { db: dbA } = connectClientToHost(hostA, 'worker://div-1368-fw9-a');
      const { db: dbB } = connectClientToHost(hostB, 'worker://div-1368-fw9-b');
      const refA = client.doc(dbA, 'items/a1');
      const refB = client.doc(dbB, 'items/b1');

      // Online committed batch
      const batch = client.writeBatch(dbA);
      batch.set(refA, { v: 1 });
      await batch.commit();

      for (const op of [
        () => batch.set(refA, { v: 2 }),
        () => batch.update(refA, { v: 2 }),
        () => batch.delete(refA),
        () => batch.commit(),
      ]) {
        const err = captureSync(op);
        expect(err).toBeInstanceOf(FirebaseError);
        expect((err as FirebaseError).code).toBe('failed-precondition');
        expect((err as FirebaseError).message).toBe(
          'A write batch can no longer be used after commit() has been called.',
        );
      }

      // Cross-instance refs in writeBatch and runTransaction
      const crossBatch = client.writeBatch(dbA);
      for (const op of [
        () => crossBatch.set(refB, { v: 1 }),
        () => crossBatch.update(refB, { v: 1 }),
        () => crossBatch.delete(refB),
      ]) {
        const err = captureSync(op);
        expect(err).toBeInstanceOf(FirebaseError);
        expect((err as FirebaseError).code).toBe('invalid-argument');
        expect((err as FirebaseError).message).toBe(
          'Provided document reference is from a different Firestore instance.',
        );
      }

      for (const txOp of [
        async (tx: client.ClientTransaction) => { await tx.get(refB); },
        async (tx: client.ClientTransaction) => { tx.set(refB, { v: 1 }); },
        async (tx: client.ClientTransaction) => { tx.update(refB, { v: 1 }); },
        async (tx: client.ClientTransaction) => { tx.delete(refB); },
      ]) {
        await expect(client.runTransaction(dbA, txOp)).rejects.toMatchObject({
          code: 'invalid-argument',
          message: 'Provided document reference is from a different Firestore instance.',
        });
      }

      // Failed commit still marks batch committed
      setRules(hostA.sandbox, DENY_RULES);
      const deniedBatch = client.writeBatch(dbA);
      deniedBatch.set(refA, { v: 9 });
      await expect(deniedBatch.commit()).rejects.toMatchObject({ code: 'permission-denied' });
      const reuseErr = captureSync(() => deniedBatch.commit());
      expect(reuseErr).toBeInstanceOf(FirebaseError);
      expect((reuseErr as FirebaseError).code).toBe('failed-precondition');
      expect((reuseErr as FirebaseError).message).toBe(
        'A write batch can no longer be used after commit() has been called.',
      );
    } finally {
      hostA.sandbox.dispose();
      hostB.sandbox.dispose();
    }
  });

  it('FW-12: forwards converter options across setDoc, writeBatch, runTransaction, and reads', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    try {
      const { db } = connectClientToHost(host, 'worker://div-1368-fw12');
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

      const rawRef = client.doc(db, 'notes/n1');
      const typedRef = rawRef.withConverter(converter);

      await client.setDoc(typedRef, { title: 'v1', count: 1 });
      await client.setDoc(typedRef, { title: 'v1b', count: 2 }, { merge: false });
      await client.setDoc(typedRef, { count: 3 }, { merge: true });
      await client.setDoc(typedRef, { title: 'v2', count: 999 }, { mergeFields: ['dbTitle'] });
      expect((await client.getDoc(rawRef)).data()).toEqual({ dbTitle: 'v2', dbCount: 3 });

      const batch = client.writeBatch(db);
      batch.set(typedRef, { count: 4 }, { merge: true });
      batch.set(typedRef, { title: 'v3', count: 888 }, { mergeFields: ['dbTitle'] });
      await batch.commit();
      expect((await client.getDoc(rawRef)).data()).toEqual({ dbTitle: 'v3', dbCount: 4 });

      const txRead = await client.runTransaction(db, async (tx) => {
        const snap = await tx.get(typedRef);
        const d1 = snap.data();
        const d2 = snap.data({ serverTimestamps: 'estimate' });
        tx.set(typedRef, { count: 5 }, { merge: true });
        tx.set(typedRef, { title: 'v4', count: 777 }, { mergeFields: ['dbTitle'] });
        return { d1, d2 };
      });
      expect(txRead.d1).toEqual({ title: 'v3', count: 4, createdAt: undefined });
      expect(txRead.d2).toEqual({ title: 'v3', count: 4, createdAt: undefined });
      expect((await client.getDoc(rawRef)).data()).toEqual({ dbTitle: 'v4', dbCount: 5 });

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

      await client.disableNetwork(db);
      const pending = client.setDoc(
        typedRef,
        { title: 'offline', createdAt: client.serverTimestamp() },
        { merge: true },
      );
      const offDoc = await client.getDoc(typedRef);
      expect(offDoc.data()?.createdAt).toBeNull();
      expect(offDoc.data({ serverTimestamps: 'estimate' })?.createdAt).toBeInstanceOf(Timestamp);

      await client.enableNetwork(db);
      await pending;

      expect(fromCalls.length).toBeGreaterThanOrEqual(4);
      expect(fromCalls.every((c) => c.argCount === 2 && c.options !== undefined)).toBe(true);
      expect(fromCalls.some((c) => c.options?.serverTimestamps === 'estimate')).toBe(true);
    } finally {
      host.sandbox.dispose();
    }
  });
});
