/**
 * Regression suite for #1367 (FW-4, FW-5, FW-10):
 * - FW-4: nested `deleteField()` under `{ merge: true }` and `{ mergeFields }`
 *   behaves identically across `setDoc`, `writeBatch.set`, and `runTransaction`.
 * - FW-5: `mergeFields` validates entry types, dot-separated path syntax,
 *   literal `FieldPath` vs plain-string backticks, and missing masked fields
 *   synchronously on batch/transaction/offline writes while honoring `merge: true`
 *   precedence.
 * - FW-10: pending `serverTimestamp()` reads honor `none` / `estimate` /
 *   `previous` across non-merge `setDoc`, multi-op `writeBatch`, consecutive
 *   offline writes, and chained offline `serverTimestamp()` writes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { FirebaseError, deleteApp, getApps, initializeApp } from 'pyric/app';
import { resetAppRegistryForTests } from 'pyric/app/internal';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/firestore';
import {
  collection,
  deleteDoc,
  deleteField,
  disableNetwork,
  doc,
  enableNetwork,
  FieldPath,
  getDoc,
  getDocFromCache,
  getDocs,
  getFirestore,
  initializeFirestore,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
  terminate,
  Timestamp,
  updateDoc,
  writeBatch,
  type DocumentSnapshot,
  type QuerySnapshot,
} from 'pyric/firestore';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

function openDb() {
  const sandbox = initializeSandbox();
  setRules(sandbox, OPEN_RULES);
  const db = getFirestore(sandbox.withAuth({ uid: 'u1' }));
  return { sandbox, db };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function expectSyncInvalidArg(fn: () => unknown, pattern?: RegExp): FirebaseError {
  let caught: unknown;
  try {
    const out = fn();
    if (out !== null && typeof out === 'object' && 'catch' in out && typeof (out as Promise<unknown>).catch === 'function') {
      (out as Promise<unknown>).catch(() => undefined);
    }
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FirebaseError);
  const fbErr = caught as FirebaseError;
  expect(fbErr.code).toBe('invalid-argument');
  if (pattern !== undefined) {
    expect(fbErr.message).toMatch(pattern);
  }
  return fbErr;
}

describe('Firestore merge masks, nested deleteField, and pending serverTimestamp reads (#1367)', () => {
  beforeEach(async () => {
    await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)));
    await resetAppRegistryForTests();
  });

  afterEach(async () => {
    await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)));
    await resetAppRegistryForTests();
  });

  it('FW-4: setDoc, writeBatch.set, and tx.set handle nested deleteField identically under merge and mergeFields', async () => {
    const { sandbox, db } = openDb();
    try {
      const setRef = doc(db, 'fw4/set');
      const batchRef = doc(db, 'fw4/batch');
      const txRef = doc(db, 'fw4/tx');
      const maskLeafRef = doc(db, 'fw4/mask-leaf');
      const maskParentRef = doc(db, 'fw4/mask-parent');

      const seed = { a: { b: 1, c: 2 }, keep: true };
      await Promise.all([
        setDoc(setRef, seed),
        setDoc(batchRef, seed),
        setDoc(txRef, seed),
        setDoc(maskLeafRef, seed),
        setDoc(maskParentRef, seed),
      ]);

      await setDoc(setRef, { a: { b: deleteField() } }, { merge: true });

      const batch = writeBatch(db);
      batch.set(batchRef, { a: { b: deleteField() } }, { merge: true });
      await batch.commit();

      await runTransaction(db, async (tx) => {
        tx.set(txRef, { a: { b: deleteField() } }, { merge: true });
      });

      await setDoc(maskLeafRef, { a: { b: deleteField(), c: 99 } }, { mergeFields: ['a.b'] });
      await setDoc(maskParentRef, { a: { b: deleteField() } }, { mergeFields: ['a'] });

      expect((await getDoc(setRef)).data()).toEqual({ a: { c: 2 }, keep: true });
      expect((await getDoc(batchRef)).data()).toEqual({ a: { c: 2 }, keep: true });
      expect((await getDoc(txRef)).data()).toEqual({ a: { c: 2 }, keep: true });
      expect((await getDoc(maskLeafRef)).data()).toEqual({ a: { c: 2 }, keep: true });
      expect((await getDoc(maskParentRef)).data()).toEqual({ a: {}, keep: true });
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-5: validates mergeFields types, dot-separated syntax, backticks vs FieldPath, and merge:true precedence', async () => {
    const { sandbox, db } = openDb();
    try {
      const ref = doc(db, 'fw5/d1');
      await setDoc(ref, { 'a.b': 'old-dot', keep: 'stay', nested: { x: 1, y: 2 } });

      // Non-string / non-FieldPath entries throw synchronously.
      expectSyncInvalidArg(
        () => setDoc(ref, { '123': 1 }, { mergeFields: [123 as unknown as string] }),
        /Field path arguments must be of type string or/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { null: 1 }, { mergeFields: [null as unknown as string] }),
        /Field path arguments must be of type string or/,
      );
      expectSyncInvalidArg(
        () => writeBatch(db).set(ref, { '123': 1 }, { mergeFields: [123 as unknown as string] }),
        /Field path arguments must be of type string or/,
      );

      // Invalid dot-separated string field paths throw synchronously.
      expectSyncInvalidArg(
        () => setDoc(ref, { 'a~b': 1 }, { mergeFields: ['a~b'] }),
        /Invalid field path \(a~b\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { 'a*b': 1 }, { mergeFields: ['a*b'] }),
        /Invalid field path \(a\*b\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { 'a/b': 1 }, { mergeFields: ['a/b'] }),
        /Invalid field path \(a\/b\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { 'a[0]': 1 }, { mergeFields: ['a[0]'] }),
        /Invalid field path \(a\[0\]\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: { b: 1 } }, { mergeFields: ['a..b'] }),
        /Invalid field path \(a\.\.b\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: 1 }, { mergeFields: [''] }),
        /Invalid field path \(\)|Document fields must not be empty/,
      );

      // Plain string with backticks is NOT escape syntax — it splits on '.' and does not match literal 'a.b'.
      expectSyncInvalidArg(
        () => setDoc(ref, { 'a.b': 'from-backtick-string' }, { mergeFields: ['`a.b`'] }),
        /missing from your input data/,
      );
      expect((await getDoc(ref)).data()).toEqual({ 'a.b': 'old-dot', keep: 'stay', nested: { x: 1, y: 2 } });

      // FieldPath('a.b') matches literal top-level 'a.b'.
      await setDoc(ref, { 'a.b': 'from-fieldpath', keep: 'ignored' }, { mergeFields: [new FieldPath('a.b')] });
      expect((await getDoc(ref)).data()).toEqual({ 'a.b': 'from-fieldpath', keep: 'stay', nested: { x: 1, y: 2 } });

      // merge: true short-circuits and ignores mergeFields even when mergeFields contains invalid entries.
      await setDoc(
        ref,
        { nested: { x: 9 } },
        { merge: true, mergeFields: [123 as unknown as string, 'missing'] } as never,
      );
      expect((await getDoc(ref)).data()).toEqual({ 'a.b': 'from-fieldpath', keep: 'stay', nested: { x: 9, y: 2 } });
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-5: writeBatch.set, tx.set, and offline setDoc synchronously reject missing mergeFields without corrupting cache', async () => {
    const { sandbox, db } = openDb();
    try {
      const ref = doc(db, 'fw5/mask-missing');
      await setDoc(ref, { a: 1, b: 'original' });

      expectSyncInvalidArg(
        () => writeBatch(db).set(ref, { a: 2 }, { mergeFields: ['b'] }),
        /Field 'b' is specified in your field mask but missing from your input data\./,
      );
      expectSyncInvalidArg(
        () => writeBatch(db).set(ref, { a: 2 }, { mergeFields: ['a.nested'] }),
        /Field 'a\.nested' is specified in your field mask but missing from your input data\./,
      );

      let txErr: unknown;
      try {
        await runTransaction(db, async (tx) => {
          tx.set(ref, { a: 2 }, { mergeFields: ['b'] });
        });
      } catch (err) {
        txErr = err;
      }
      expect(txErr).toBeInstanceOf(FirebaseError);
      expect((txErr as FirebaseError).code).toBe('invalid-argument');
      expect((txErr as FirebaseError).message).toMatch(/Field 'b' is specified in your field mask/);

      // Offline setDoc refuses missing mergeFields synchronously and leaves cached doc intact.
      await disableNetwork(db);
      expectSyncInvalidArg(
        () => setDoc(ref, { a: 2 }, { mergeFields: ['b'] }),
        /Field 'b' is specified in your field mask but missing from your input data\./,
      );
      const cached = await getDocFromCache(ref);
      expect(cached.data()).toEqual({ a: 1, b: 'original' });
      await enableNetwork(db);
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-5: mergeFields rejects fields stripped by ignoreUndefinedProperties', async () => {
    const app = initializeApp({ projectId: 'fw5-ignore-undef' }, `fw5-undef-${Date.now()}`);
    try {
      const db = initializeFirestore(app, { ignoreUndefinedProperties: true });
      try {
        const ref = doc(db, 'fw5/undef');
        expectSyncInvalidArg(
          () => writeBatch(db).set(ref, { a: undefined, b: 1 }, { mergeFields: ['a'] }),
          /Field 'a' is specified in your field mask but missing from your input data\./,
        );
        expectSyncInvalidArg(
          () => setDoc(ref, { a: { b: { c: undefined }, d: 1 } }, { mergeFields: ['a.b'] }),
          /Field 'a\.b' is specified in your field mask but missing from your input data\./,
        );
        // Under a surviving mask `a`, the emptied sub-map `b` overwrites as `{}`
        // (matching upstream parseObject + PatchMutation ordering).
        await setDoc(ref, { a: { b: { c: 9, stale: true }, d: 0 }, other: 'keep' });
        await setDoc(ref, { a: { b: { c: undefined }, d: 1 } }, { mergeFields: ['a'] });
        expect((await getDoc(ref)).data()).toEqual({ a: { b: {}, d: 1 }, other: 'keep' });
      } finally {
        await terminate(db);
      }
    } finally {
      await deleteApp(app);
    }
  });

  it('FW-10: non-merge setDoc over an existing doc preserves prior value under serverTimestamps: previous (online and offline)', async () => {
    const { sandbox, db } = openDb();
    try {
      const ref = doc(db, 'fw10/non-merge');
      await setDoc(ref, { ts: 'old-val', extra: 'gone' });

      const events: Array<{
        pending: boolean;
        none: unknown;
        estimate: boolean;
        previous: unknown;
        getPrevious: unknown;
      }> = [];
      const stop = onSnapshot(ref, { includeMetadataChanges: true }, (raw) => {
        const snap = raw as DocumentSnapshot;
        events.push({
          pending: snap.metadata.hasPendingWrites,
          none: snap.data()?.ts,
          estimate: snap.data({ serverTimestamps: 'estimate' })?.ts instanceof Timestamp,
          previous: snap.data({ serverTimestamps: 'previous' })?.ts,
          getPrevious: snap.get('ts', { serverTimestamps: 'previous' }),
        });
      });

      await flush();
      await setDoc(ref, { ts: serverTimestamp() });
      await flush();
      stop();

      const pendingEvent = events.find((e) => e.pending);
      expect(pendingEvent).toEqual({
        pending: true,
        none: null,
        estimate: true,
        previous: 'old-val',
        getPrevious: 'old-val',
      });
      const settledEvent = events.at(-1)!;
      expect(settledEvent.pending).toBe(false);
      expect(settledEvent.none).toBeInstanceOf(Timestamp);

      // Offline non-merge setDoc over existing doc also exposes prior timestamp under previous.
      const priorTs = settledEvent.none as Timestamp;
      await disableNetwork(db);
      const pendingOff = setDoc(ref, { ts: serverTimestamp() });
      const offSnap = await getDocFromCache(ref);
      expect(offSnap.data()).toEqual({ ts: null });
      expect(offSnap.data({ serverTimestamps: 'estimate' })?.ts).toBeInstanceOf(Timestamp);
      expect(offSnap.data({ serverTimestamps: 'previous' })?.ts).toEqual(priorTs);
      expect(offSnap.get('ts', { serverTimestamps: 'previous' })).toEqual(priorTs);

      await enableNetwork(db);
      await pendingOff;
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-10: consecutive offline writes keep untouched pending serverTimestamp, unwrap chained serverTimestamp, and clear overwritten/deleted fields', async () => {
    const { sandbox, db } = openDb();
    try {
      const ref = doc(db, 'fw10/offline-chain');
      await setDoc(ref, { ts: 'v0', n: 1 });
      await disableNetwork(db);

      // 1. Write serverTimestamp(), then update an unrelated field -> ts stays pending with previous 'v0'.
      const w1 = updateDoc(ref, { ts: serverTimestamp() });
      const w2 = updateDoc(ref, { n: 2 });
      const snapAfterUnrelated = await getDocFromCache(ref);
      expect(snapAfterUnrelated.data()).toEqual({ ts: null, n: 2 });
      expect(snapAfterUnrelated.data({ serverTimestamps: 'estimate' })?.ts).toBeInstanceOf(Timestamp);
      expect(snapAfterUnrelated.data({ serverTimestamps: 'previous' })).toEqual({ ts: 'v0', n: 2 });

      // Query read while offline also sees pending serverTimestamp options.
      const qSnap = await getDocs(collection(db, 'fw10'));
      const qDoc = qSnap.docs.find((d) => d.id === 'offline-chain')!;
      expect(qDoc.data()).toEqual({ ts: null, n: 2 });
      expect(qDoc.data({ serverTimestamps: 'estimate' }).ts).toBeInstanceOf(Timestamp);
      expect(qDoc.data({ serverTimestamps: 'previous' })).toEqual({ ts: 'v0', n: 2 });

      // 2. Second serverTimestamp() to the same field preserves original 'v0' (not the first local estimate).
      const w3 = updateDoc(ref, { ts: serverTimestamp() });
      const snapAfterChained = await getDocFromCache(ref);
      expect(snapAfterChained.data()).toEqual({ ts: null, n: 2 });
      expect(snapAfterChained.data({ serverTimestamps: 'estimate' })?.ts).toBeInstanceOf(Timestamp);
      expect(snapAfterChained.data({ serverTimestamps: 'previous' })).toEqual({ ts: 'v0', n: 2 });

      // 3. Explicit overwrite clears the pending serverTimestamp marker.
      const w4 = updateDoc(ref, { ts: 'explicit' });
      const snapAfterExplicit = await getDocFromCache(ref);
      expect(snapAfterExplicit.data()).toEqual({ ts: 'explicit', n: 2 });
      expect(snapAfterExplicit.data({ serverTimestamps: 'previous' })).toEqual({ ts: 'explicit', n: 2 });

      await enableNetwork(db);
      await Promise.all([w1, w2, w3, w4]);
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-10: multi-op writeBatch on the same document tracks all pending serverTimestamps and clears overwritten ones', async () => {
    const { sandbox, db } = openDb();
    try {
      const ref = doc(db, 'fw10/batch-multi');
      await setDoc(ref, { ts1: 'p1', ts2: 'p2', ts3: 'p3' });

      const pendingSnaps: Array<{
        none: Record<string, unknown> | undefined;
        previous: Record<string, unknown> | undefined;
        ts1Estimate: boolean;
        ts2Estimate: boolean;
      }> = [];
      const stop = onSnapshot(collection(db, 'fw10'), { includeMetadataChanges: true }, (raw) => {
        const q = raw as QuerySnapshot;
        if (!q.metadata.hasPendingWrites) return;
        const match = q.docs.find((d) => d.id === 'batch-multi');
        if (!match) return;
        pendingSnaps.push({
          none: match.data(),
          previous: match.data({ serverTimestamps: 'previous' }),
          ts1Estimate: match.data({ serverTimestamps: 'estimate' }).ts1 instanceof Timestamp,
          ts2Estimate: match.data({ serverTimestamps: 'estimate' }).ts2 instanceof Timestamp,
        });
      });

      await flush();
      const batch = writeBatch(db);
      batch.update(ref, { ts1: serverTimestamp(), ts3: serverTimestamp() });
      batch.update(ref, { ts2: serverTimestamp(), ts3: 'overwritten' });
      await batch.commit();
      await flush();
      stop();

      expect(pendingSnaps).toHaveLength(1);
      expect(pendingSnaps[0]).toEqual({
        none: { ts1: null, ts2: null, ts3: 'overwritten' },
        previous: { ts1: 'p1', ts2: 'p2', ts3: 'overwritten' },
        ts1Estimate: true,
        ts2Estimate: true,
      });

      // Deleting the doc in an offline chain clears pending state cleanly.
      // Offline `getDoc` rejects unavailable when the projected view is empty
      // (upstream `readDocumentViaSnapshotListener`), while `getDocFromCache`
      // surfaces the pending `isNoDocument()` delete.
      await disableNetwork(db);
      const wSet = setDoc(ref, { ts1: serverTimestamp() });
      const wDel = deleteDoc(ref);
      await expect(getDoc(ref)).rejects.toMatchObject({ code: 'unavailable' });
      const afterDel = await getDocFromCache(ref);
      expect(afterDel.exists()).toBe(false);
      const wSetAfter = setDoc(ref, { ts1: serverTimestamp(), other: 1 });
      const recreated = await getDoc(ref);
      expect(recreated.data()).toEqual({ ts1: null, other: 1 });
      expect(recreated.data({ serverTimestamps: 'previous' })).toEqual({ ts1: null, other: 1 });
      await enableNetwork(db);
      await Promise.all([wSet, wDel, wSetAfter]);
    } finally {
      sandbox.dispose();
    }
  });
});
