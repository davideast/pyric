/**
 * Served worker-client regression suite for #1366
 * (FW-1, FW-2, FW-13, FW-15, FP-14, FP-15).
 */
import { describe, expect, it } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import { setRules } from 'pyric/sandbox/firestore';
import {
  Bytes,
  FieldPath,
  GeoPoint,
  Timestamp,
  vector,
  type FirestoreDataConverter,
} from 'pyric/firestore';
import * as client from '../../../../src/serve/worker/index.js';
import { connectClientToHost, makeHostCtx } from '../integration-support.js';
import { restoreSharedWorker } from '../oracle-captures/support.ts';

restoreSharedWorker();

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

class CustomPayload {
  constructor(readonly value: number) {}
}

function expectSyncInvalidArg(fn: () => unknown, messageMatch?: RegExp): FirebaseError {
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
  if (messageMatch !== undefined) {
    expect(fbErr.message).toMatch(messageMatch);
  }
  return fbErr;
}

describe('worker client write validation, paths, refs, and transaction options (#1366)', () => {
  it('FW-1, FW-2 & FP-14: synchronously throws invalid-argument before posting frames for invalid writes', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    try {
      const { db } = connectClientToHost(host, 'worker://div-1366-writes');
      const col = client.collection(db, 'items');
      const ref = client.doc(db, 'items/d1');

      // FP-14: functions and Symbols throw synchronously instead of DataCloneError / dropping
      expectSyncInvalidArg(
        () => client.setDoc(ref, { f: () => 1 }),
        /Unsupported field value: a function \(found in field f in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { s: Symbol('k') }),
        /Unsupported field value: symbol \(found in field s in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => client.addDoc(col, { f: () => 1 }),
        /Function addDoc\(\) called with invalid data\. Unsupported field value: a function/,
      );
      expectSyncInvalidArg(
        () => client.updateDoc(ref, { f: () => 1 }),
        /Unsupported field value: a function/,
      );
      expectSyncInvalidArg(
        () => client.updateDoc(ref, { s: Symbol('k') }),
        /Unsupported field value: symbol/,
      );

      // FW-1 & FW-2: undefined, nested arrays, custom classes, Map/Set/RegExp/Uint8Array, keys, sentinels
      expectSyncInvalidArg(() => client.setDoc(ref, null as never), /Data must be an object, but it was: null/);
      expectSyncInvalidArg(() => client.setDoc(ref, [1] as never), /Data must be an object, but it was: an array/);
      expectSyncInvalidArg(
        () => client.setDoc(ref, { a: undefined }),
        /Unsupported field value: undefined \(found in field a in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { a: [[1]] }),
        /Nested arrays are not supported \(found in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { a: new CustomPayload(1) }),
        /Unsupported field value: a custom CustomPayload object/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { m: new Map() }),
        /Unsupported field value: a custom Map object/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { s: new Set() }),
        /Unsupported field value: a custom Set object/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { r: /x/ }),
        /Unsupported field value: a custom RegExp object/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { b: new Uint8Array([1]) }),
        /Unsupported field value: a custom Uint8Array object/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { '': 1 }),
        /Document fields must not be empty/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { __reserved__: 1 }),
        /Document fields cannot begin and end with "__"/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { a: client.deleteField() }),
        /deleteField\(\) cannot be used with set\(\) unless you pass \{merge:true\}/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { a: [client.serverTimestamp()] }),
        /serverTimestamp\(\) is not currently supported inside arrays/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { a: client.arrayUnion([1]) }),
        /Function arrayUnion\(\) called with invalid data\. Nested arrays are not supported/,
      );
      expectSyncInvalidArg(
        () => client.setDoc(ref, { a: client.arrayUnion(client.serverTimestamp()) }),
        /Function arrayUnion\(\) called with invalid data\. serverTimestamp\(\) can only be used with update\(\) and set\(\)/,
      );
      expectSyncInvalidArg(
        () => client.updateDoc(ref, { nested: { drop: client.deleteField() } }),
        /deleteField\(\) can only appear at the top level of your update data/,
      );
      expectSyncInvalidArg(
        () => client.updateDoc(ref, new FieldPath('__x__'), 1),
        /Document fields cannot begin and end with "__"/,
      );

      // Batch and transaction synchronous checks
      const batch = client.writeBatch(db);
      expectSyncInvalidArg(() => batch.set(ref, { f: () => 1 }), /Unsupported field value: a function/);
      expectSyncInvalidArg(() => batch.set(ref, { a: client.deleteField() }), /deleteField\(\) cannot be used with set\(\)/);
      expectSyncInvalidArg(() => batch.update(ref, { a: { b: client.deleteField() } }), /deleteField\(\) can only appear at the top level/);

      await client.runTransaction(db, async (tx) => {
        expectSyncInvalidArg(() => tx.set(ref, { s: Symbol('x') }), /Unsupported field value: symbol/);
        expectSyncInvalidArg(() => tx.set(ref, { a: client.deleteField() }), /deleteField\(\) cannot be used with set\(\)/);
        expectSyncInvalidArg(() => tx.update(ref, { a: { b: client.deleteField() } }), /deleteField\(\) can only appear at the top level/);
      });

      // Valid writes including SDK value classes and merge deleteField still succeed
      await client.setDoc(ref, {
        ok: true,
        __: 'allowed',
        nestedArr: [{ inner: [1, 2] }],
        date: new Date(1_700_000_000_000),
        ts: Timestamp.fromMillis(1_700_000_000_000),
        geo: new GeoPoint(37.4, -122.1),
        bin: Bytes.fromUint8Array(new Uint8Array([1, 2])),
        vec: vector([1, 2]),
        link: client.doc(db, 'items/other'),
      });
      await client.setDoc(ref, { ok: client.deleteField() }, { merge: true });
      const snap = await client.getDoc(ref);
      expect(snap.exists()).toBe(true);
      expect(snap.data()?.ok).toBeUndefined();
      expect(snap.data()?.__).toBe('allowed');
    } finally {
      host.sandbox.dispose();
    }
  });

  it('FW-13, FW-15 & FP-15: normalizes paths, exposes ref/query .firestore/.parent/.type/.converter, and rejects maxAttempts < 1 synchronously', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    try {
      const { db } = connectClientToHost(host, 'worker://div-1366-refs');
      const conv: FirestoreDataConverter<{ title: string }> = {
        toFirestore: (v) => ({ title: v.title }),
        fromFirestore: (snap) => ({ title: String(snap.data().title) }),
      };

      // FW-13 paths
      const rootCol = client.collection(db, '/items/');
      expect(rootCol.path).toBe('items');
      const d1 = client.doc(db, '/items/d1/');
      expect(d1.path).toBe('items/d1');
      expect(client.doc(db, 'items', '/d1/').path).toBe('items/d1');
      expect(client.doc(rootCol, 'd1', '').path).toBe('items/d1');
      expect(client.collection(db, 'items', '').path).toBe('items');

      expectSyncInvalidArg(() => client.doc(db, ''));
      expectSyncInvalidArg(() => client.doc(db, '/'));
      expectSyncInvalidArg(() => client.doc(db, 'items//d1'));
      expectSyncInvalidArg(() => client.doc(db, 'items'));
      expectSyncInvalidArg(() => client.collection(db, ''));
      expectSyncInvalidArg(() => client.collection(db, '/'));
      expectSyncInvalidArg(() => client.collection(db, 'items/d1'));
      expectSyncInvalidArg(() => client.collectionGroup(db, ''));
      expectSyncInvalidArg(() => client.collectionGroup(db, 'a/b'));

      // FW-15 ref/query properties
      expect(rootCol.type).toBe('collection');
      expect(rootCol.firestore).toBe(db);
      expect(rootCol.parent).toBeNull();
      expect(rootCol.converter).toBeNull();

      expect(d1.type).toBe('document');
      expect(d1.firestore).toBe(db);
      expect(d1.converter).toBeNull();
      expect(d1.parent.type).toBe('collection');
      expect(d1.parent.path).toBe('items');
      expect(d1.parent.firestore).toBe(db);

      const subCol = client.collection(d1, 'sub');
      expect(subCol.firestore).toBe(db);
      expect(subCol.parent?.path).toBe('items/d1');
      expect(subCol.parent?.firestore).toBe(db);

      const q = client.query(rootCol, client.where('title', '==', 'hi'));
      expect(q.type).toBe('query');
      expect(q.firestore).toBe(db);
      expect(q.converter).toBeNull();

      const cg = client.collectionGroup(db, 'sub');
      expect(cg.type).toBe('query');
      expect(cg.firestore).toBe(db);
      expect(cg.converter).toBeNull();

      const typedDoc = d1.withConverter(conv);
      expect(typedDoc.firestore).toBe(db);
      expect(typedDoc.converter).toBe(conv);
      expect(typedDoc.parent.firestore).toBe(db);
      expect(typedDoc.parent.converter).toBe(conv);

      const typedQ = q.withConverter(conv);
      expect(typedQ.firestore).toBe(db);
      expect(typedQ.converter).toBe(conv);

      const added = await client.addDoc(rootCol, { title: 'hi' });
      expect(added.firestore).toBe(db);
      const snap = await client.getDoc(added);
      expect(snap.ref.firestore).toBe(db);
      const qSnap = await client.getDocs(rootCol);
      expect(qSnap.docs[0]?.ref.firestore).toBe(db);

      // FP-15: maxAttempts < 1 throws synchronously with invalid-argument
      for (const bad of [0, -1, 0.5]) {
        expectSyncInvalidArg(
          () => client.runTransaction(db, async () => 'never', { maxAttempts: bad }),
          /^Max attempts must be at least 1$/,
        );
      }
    } finally {
      host.sandbox.dispose();
    }
  });
});
