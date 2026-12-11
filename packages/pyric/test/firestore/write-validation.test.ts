/**
 * Regression suite for #1366 (FW-1, FW-2, FW-13, FW-15, FP-15):
 * - Synchronous write data validation (undefined, nested arrays, class instances,
 *   Map/Set/RegExp/Uint8Array, functions, symbol, bigint, empty and reserved keys,
 *   deleteField placement, sentinels inside arrays and arrayUnion/arrayRemove,
 *   non-object top-level data) across setDoc, addDoc, updateDoc, writeBatch,
 *   and runTransaction.
 * - Path normalization and FirebaseError('invalid-argument') validation in
 *   doc(), collection(), collectionGroup(), and admin-compat paths.
 * - Reference and query properties: firestore, parent, type, converter across
 *   direct factories, withConverter(), addDoc(), and snapshots.
 * - Synchronous runTransaction maxAttempts < 1 validation.
 */
import { describe, expect, it } from 'bun:test';
import { initializeApp as initializeUpstreamApp, deleteApp as deleteUpstreamApp } from 'firebase/app';
import * as upstreamFs from 'firebase/firestore';
import { FirebaseError } from 'pyric/app';
import { initializeSandbox } from 'pyric/sandbox';
import { getFirestore as getAdminCompatFirestore } from 'pyric/sandbox/admin-firestore';
import { setRules } from 'pyric/sandbox/firestore';
import {
  addDoc,
  arrayRemove,
  arrayUnion,
  Bytes,
  collection,
  collectionGroup,
  deleteField,
  doc,
  DocumentReference,
  FieldPath,
  GeoPoint,
  getDoc,
  getDocs,
  getFirestore,
  increment,
  initializeFirestore,
  maximum,
  minimum,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  vector,
  where,
  writeBatch,
  type FirestoreDataConverter,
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

class CustomWidget {
  constructor(readonly name: string) {}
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

describe('Firestore write validation, paths, refs, and transaction options (#1366)', () => {
  it('FW-1 & FW-2: synchronously rejects invalid values, keys, and sentinel placements in setDoc and addDoc', () => {
    const { sandbox, db } = openDb();
    try {
      const col = collection(db, 'items');
      const ref = doc(db, 'items/d1');

      // Non-object top-level data
      expectSyncInvalidArg(() => setDoc(ref, null as never), /Data must be an object, but it was: null/);
      expectSyncInvalidArg(() => setDoc(ref, undefined as never), /Data must be an object, but it was: undefined/);
      expectSyncInvalidArg(() => setDoc(ref, [1, 2] as never), /Data must be an object, but it was: an array/);
      expectSyncInvalidArg(() => setDoc(ref, 'hello' as never), /Data must be an object, but it was: "hello"/);
      expectSyncInvalidArg(() => setDoc(ref, new CustomWidget('w') as never), /Data must be an object, but it was: a custom CustomWidget object/);
      expectSyncInvalidArg(() => addDoc(col, null as never), /Data must be an object, but it was: null/);

      // Undefined values
      expectSyncInvalidArg(
        () => setDoc(ref, { a: undefined }),
        /Unsupported field value: undefined \(found in field a in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { nested: { b: undefined } }),
        /Unsupported field value: undefined \(found in field nested\.b in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { arr: [1, undefined] }),
        /Unsupported field value: undefined \(found in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => addDoc(col, { a: undefined }),
        /Function addDoc\(\) called with invalid data\. Unsupported field value: undefined/,
      );

      // Functions, symbols, bigint
      expectSyncInvalidArg(
        () => setDoc(ref, { fn: () => 1 }),
        /Unsupported field value: a function \(found in field fn in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { sym: Symbol('s') }),
        /Unsupported field value: symbol \(found in field sym in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { big: 1n }),
        /Unsupported field value: bigint \(found in field big in document items\/d1\)/,
      );

      // Nested arrays (direct and inside arrayUnion/arrayRemove)
      expectSyncInvalidArg(
        () => setDoc(ref, { arr: [[1]] }),
        /Nested arrays are not supported \(found in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { arr: arrayUnion([1]) }),
        /Function arrayUnion\(\) called with invalid data\. Nested arrays are not supported/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { arr: arrayRemove([1]) }),
        /Function arrayRemove\(\) called with invalid data\. Nested arrays are not supported/,
      );

      // Unsupported custom class instances / built-ins
      expectSyncInvalidArg(
        () => setDoc(ref, { w: new CustomWidget('x') }),
        /Unsupported field value: a custom CustomWidget object \(found in field w in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { m: new Map([['a', 1]]) }),
        /Unsupported field value: a custom Map object \(found in field m in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { s: new Set([1]) }),
        /Unsupported field value: a custom Set object \(found in field s in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { r: /abc/ }),
        /Unsupported field value: a custom RegExp object \(found in field r in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { raw: new Uint8Array([1, 2]) }),
        /Unsupported field value: a custom Uint8Array object \(found in field raw in document items\/d1\)/,
      );

      // Empty and reserved __*__ field keys
      expectSyncInvalidArg(
        () => setDoc(ref, { '': 1 }),
        /Document fields must not be empty \(found in field `` in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { __reserved__: 1 }),
        /Document fields cannot begin and end with "__" \(found in field __reserved__ in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { ____: 1 }),
        /Document fields cannot begin and end with "__"/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { nested: { __bad__: 1 } }),
        /Document fields cannot begin and end with "__" \(found in field nested\.__bad__ in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { arr: [{ __bad__: 1 }] }),
        /Document fields cannot begin and end with "__" \(found in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { arr: arrayUnion({ '': 1 }) }),
        /Function arrayUnion\(\) called with invalid data\. Document fields must not be empty/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { d: new Date(8e15) }),
        /Timestamp seconds out of range/,
      );

      // deleteField without merge
      expectSyncInvalidArg(
        () => setDoc(ref, { a: deleteField() }),
        /deleteField\(\) cannot be used with set\(\) unless you pass \{merge:true\}/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: deleteField() }, { merge: false }),
        /deleteField\(\) cannot be used with set\(\) unless you pass \{merge:true\}/,
      );
      expectSyncInvalidArg(
        () => addDoc(col, { a: deleteField() }),
        /deleteField\(\) cannot be used with set\(\) unless you pass \{merge:true\}/,
      );

      // Sentinels inside arrays and inside arrayUnion/arrayRemove
      expectSyncInvalidArg(
        () => setDoc(ref, { a: [serverTimestamp()] }),
        /serverTimestamp\(\) is not currently supported inside arrays/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: [{ nested: increment(1) }] }),
        /increment\(\) is not currently supported inside arrays/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: [deleteField()] }),
        /deleteField\(\) is not currently supported inside arrays/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: arrayUnion(serverTimestamp()) }),
        /Function arrayUnion\(\) called with invalid data\. serverTimestamp\(\) can only be used with update\(\) and set\(\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: arrayUnion({ nested: serverTimestamp() }) }),
        /Function arrayUnion\(\) called with invalid data\. serverTimestamp\(\) can only be used with update\(\) and set\(\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: arrayRemove(deleteField()) }),
        /Function arrayRemove\(\) called with invalid data\. deleteField\(\) can only be used with update\(\) and set\(\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { a: arrayRemove(minimum(3)) }),
        /Function arrayRemove\(\) called with invalid data\. minimum\(\) can only be used with update\(\) and set\(\)/,
      );
      expectSyncInvalidArg(
        () => setDoc(ref, { x: maximum(undefined as unknown as number) }),
        /Unsupported field value: undefined/,
      );
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-1 & FW-2: synchronously validates updateDoc, writeBatch, and transaction writes while accepting valid SDK values', async () => {
    const { sandbox, db } = openDb();
    try {
      const ref = doc(db, 'items/d1');
      await setDoc(ref, {
        ok: true,
        __: 'two underscores allowed',
        ___: 'three underscores allowed',
        __leadingOnly: 1,
        nestedArrayInMapInArray: [{ inner: [1, 2] }],
        date: new Date(1_700_000_000_000),
        ts: Timestamp.fromMillis(1_700_000_000_000),
        geo: new GeoPoint(37.4, -122.1),
        bin: Bytes.fromUint8Array(new Uint8Array([1, 2, 3])),
        vec: vector([1, 2, 3]),
        link: doc(db, 'items/other'),
        nullProto: Object.assign(Object.create(null), { k: 'v' }),
      });

      // deleteField is allowed with merge: true and mergeFields
      await setDoc(ref, { ok: deleteField() }, { merge: true });
      await setDoc(ref, { nested: { drop: deleteField() } }, { merge: true });
      await setDoc(ref, { ok: deleteField() }, { mergeFields: ['ok'] });

      // updateDoc allows top-level and dotted deleteField, rejects nested deleteField and invalid values/keys
      await updateDoc(ref, { 'nested.drop': deleteField() });
      expectSyncInvalidArg(
        () => updateDoc(ref, { nested: { drop: deleteField() } }),
        /deleteField\(\) can only appear at the top level of your update data \(found in field nested\.drop in document items\/d1\)/,
      );
      expectSyncInvalidArg(
        () => updateDoc(ref, { fn: () => 1 }),
        /Unsupported field value: a function/,
      );
      expectSyncInvalidArg(
        () => updateDoc(ref, { __bad__: 1 }),
        /Document fields cannot begin and end with "__"/,
      );
      expectSyncInvalidArg(
        () => updateDoc(ref, new FieldPath('__bad__'), 1),
        /Document fields cannot begin and end with "__"/,
      );
      expectSyncInvalidArg(
        () => updateDoc(ref, { nested: { '': 1 } }),
        /Document fields must not be empty/,
      );
      expectSyncInvalidArg(
        () => updateDoc(ref, { arr: [[1]] }),
        /Nested arrays are not supported/,
      );
      expectSyncInvalidArg(
        () => updateDoc(ref, { m: new Map() }),
        /Unsupported field value: a custom Map object/,
      );

      // WriteBatch synchronous validation
      const batch = writeBatch(db);
      expectSyncInvalidArg(() => batch.set(ref, { a: undefined }), /Unsupported field value: undefined/);
      expectSyncInvalidArg(() => batch.set(ref, { a: deleteField() }), /deleteField\(\) cannot be used with set\(\)/);
      expectSyncInvalidArg(() => batch.update(ref, { a: { b: deleteField() } }), /deleteField\(\) can only appear at the top level/);
      expectSyncInvalidArg(() => batch.update(ref, { a: [serverTimestamp()] }), /serverTimestamp\(\) is not currently supported inside arrays/);

      // Transaction synchronous validation
      await runTransaction(db, async (tx) => {
        expectSyncInvalidArg(() => tx.set(ref, { a: () => 1 }), /Unsupported field value: a function/);
        expectSyncInvalidArg(() => tx.set(ref, { a: deleteField() }), /deleteField\(\) cannot be used with set\(\)/);
        expectSyncInvalidArg(() => tx.update(ref, { a: { b: deleteField() } }), /deleteField\(\) can only appear at the top level/);
        expectSyncInvalidArg(() => tx.update(ref, { a: [[1]] }), /Nested arrays are not supported/);
      });
    } finally {
      sandbox.dispose();
    }
  });

  it('honors ignoreUndefinedProperties and rejects oversized post-update documents (FW-14)', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = initializeFirestore(sandbox.withAuth({ uid: 'u1' }), { ignoreUndefinedProperties: true });
    try {
      const ref = doc(db, 'items/ignore');
      await setDoc(ref, { keep: 1, drop: undefined, nested: { also: 2, gone: undefined }, arr: [1, undefined] });
      expect((await getDoc(ref)).data()).toEqual({ keep: 1, nested: { also: 2 }, arr: [1, null] });
      await setDoc(ref, { nested: { gone: undefined } }, { merge: true });
      await updateDoc(ref, 'skip', undefined, 'keep', 3);
      expect((await getDoc(ref)).data()).toEqual({ keep: 3, nested: { also: 2 }, arr: [1, null] });
      expectSyncInvalidArg(() => setDoc(ref, { '': undefined }), /must not be empty/);

      const chunk = 'a'.repeat(600_000);
      await setDoc(ref, { first: chunk });
      await expect(updateDoc(ref, { second: chunk })).rejects.toMatchObject({ code: 'invalid-argument' });
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-13 & FW-2: normalizes and validates paths across modular and admin-compat surfaces with FirebaseError', () => {
    const { sandbox, db } = openDb();
    try {
      const col = collection(db, '/items/');
      expect(col.path).toBe('items');
      expect(col.id).toBe('items');

      const d1 = doc(db, '/items/d1/');
      expect(d1.path).toBe('items/d1');
      expect(d1.id).toBe('d1');
      expect(doc(db, 'items', '/d1/').path).toBe('items/d1');
      expect(doc(db, 'items/d1', '').path).toBe('items/d1');
      expect(doc(col, 'd1', '').path).toBe('items/d1');
      expect(collection(db, 'items', '').path).toBe('items');

      // Invalid paths throw FirebaseError('invalid-argument'), never SandboxError
      expectSyncInvalidArg(() => doc(db, ''));
      expectSyncInvalidArg(() => doc(db, '/'), /even number of segments, but  has 0/);
      expectSyncInvalidArg(() => doc(db, 'items//d1'));
      expectSyncInvalidArg(() => doc(db, 'items', 'd1//d2'));
      expectSyncInvalidArg(() => doc(db, 'items'));
      expectSyncInvalidArg(() => doc(db, 'items', ''));
      expectSyncInvalidArg(() => doc(db, 'items', '/'));
      expectSyncInvalidArg(() => collection(db, ''));
      expectSyncInvalidArg(() => collection(db, '/'));
      expectSyncInvalidArg(() => collection(db, 'items/d1'));
      expectSyncInvalidArg(() => collection(db, 'items//d1/sub'));
      expectSyncInvalidArg(() => collectionGroup(db, ''));
      expectSyncInvalidArg(() => collectionGroup(db, 'a/b'));

      // Admin-compat path normalization and double-slash rejection
      const adminCompat = getAdminCompatFirestore(sandbox.withAuth({ uid: 'u1' }));
      const adminDoc = adminCompat.doc('/items/d1/');
      expect(adminDoc.path).toBe('items/d1');
      expect(adminDoc.id).toBe('d1');
      const adminCol = adminCompat.collection('/items/');
      expect(adminCol.path).toBe('items');
      expect(adminDoc.collection('/sub/').path).toBe('items/d1/sub');
      expect(adminCol.doc('/d2/').path).toBe('items/d2');
      for (const badAdmin of [
        () => adminCompat.doc('//items/d1'),
        () => adminCompat.doc('items//d1'),
        () => adminCompat.collection('//items'),
      ]) {
        let caught: unknown;
        try {
          badAdmin();
        } catch (err) {
          caught = err;
        }
        expect((caught as { code?: string })?.code).toBe('invalid-argument');
      }
    } finally {
      sandbox.dispose();
    }
  });

  it('FW-15: exposes firestore, parent, type, and converter on refs, queries, converters, and snapshots', async () => {
    const { sandbox, db } = openDb();
    try {
      const conv: FirestoreDataConverter<{ label: string }> = {
        toFirestore: (v) => ({ label: v.label }),
        fromFirestore: (snap) => ({ label: String(snap.data().label) }),
      };

      const rootCol = collection(db, 'items');
      expect(rootCol.type).toBe('collection');
      expect(rootCol.firestore).toBe(db);
      expect(rootCol.parent).toBeNull();
      expect(rootCol.converter).toBeNull();

      const d1 = doc(db, 'items/d1');
      expect(d1.type).toBe('document');
      expect(d1.firestore).toBe(db);
      expect(d1.converter).toBeNull();
      expect(d1.parent.type).toBe('collection');
      expect(d1.parent.path).toBe('items');
      expect(d1.parent.firestore).toBe(db);
      expect(d1.parent.parent).toBeNull();

      const subCol = collection(d1, 'sub');
      expect(subCol.type).toBe('collection');
      expect(subCol.firestore).toBe(db);
      expect(subCol.parent).not.toBeNull();
      expect(subCol.parent?.type).toBe('document');
      expect(subCol.parent?.path).toBe('items/d1');
      expect(subCol.parent?.firestore).toBe(db);

      const q = query(rootCol, where('label', '==', 'a'), orderBy('label'));
      expect(q.type).toBe('query');
      expect(q.firestore).toBe(db);
      expect(q.converter).toBeNull();

      const cg = collectionGroup(db, 'sub');
      expect(cg.type).toBe('query');
      expect(cg.firestore).toBe(db);
      expect(cg.converter).toBeNull();

      // Converter views preserve firestore and expose converter
      const typedCol = rootCol.withConverter(conv);
      expect(typedCol.type).toBe('collection');
      expect(typedCol.firestore).toBe(db);
      expect(typedCol.converter).toBe(conv);
      expect(typedCol.withConverter(null).firestore).toBe(db);
      expect(typedCol.withConverter(null).converter).toBeNull();

      const typedDoc = d1.withConverter(conv);
      expect(typedDoc.type).toBe('document');
      expect(typedDoc.firestore).toBe(db);
      expect(typedDoc.converter).toBe(conv);
      expect(typedDoc.parent.firestore).toBe(db);
      expect(typedDoc.parent.converter).toBe(conv);

      const typedQ = q.withConverter(conv);
      expect(typedQ.type).toBe('query');
      expect(typedQ.firestore).toBe(db);
      expect(typedQ.converter).toBe(conv);

      // addDoc, getDoc, getDocs, and DocumentReference.fromJSON preserve firestore
      const added = await addDoc(rootCol, { label: 'a' });
      expect(added.firestore).toBe(db);
      expect(added.type).toBe('document');
      expect(added.parent.firestore).toBe(db);

      const snap = await getDoc(added);
      expect(snap.ref.firestore).toBe(db);
      expect(snap.ref.type).toBe('document');
      expect(snap.ref.parent.firestore).toBe(db);

      const qSnap = await getDocs(rootCol);
      expect(qSnap.docs.length).toBe(1);
      expect(qSnap.docs[0]?.ref.firestore).toBe(db);
      expect(qSnap.docs[0]?.ref.type).toBe('document');

      const fromJson = DocumentReference.fromJSON(db, added.toJSON());
      expect(fromJson.firestore).toBe(db);
      expect(fromJson.path).toBe(added.path);
    } finally {
      sandbox.dispose();
    }
  });

  it('FP-15: synchronously throws invalid-argument for runTransaction with maxAttempts < 1', () => {
    const { sandbox, db } = openDb();
    try {
      for (const bad of [0, -1, 0.5]) {
        expectSyncInvalidArg(
          () => runTransaction(db, async () => 'never', { maxAttempts: bad }),
          /^Max attempts must be at least 1$/,
        );
      }
    } finally {
      sandbox.dispose();
    }
  });

  it('matches upstream firebase/firestore error codes and sync throw semantics on core write checks', async () => {
    const upApp = initializeUpstreamApp({ projectId: 'diff-1366' }, 'diff-1366');
    const upDb = upstreamFs.getFirestore(upApp);
    const { sandbox, db } = openDb();
    try {
      const upRef = upstreamFs.doc(upDb, 'items/d1');
      const pyRef = doc(db, 'items/d1');

      const cases: Array<[string, () => unknown, () => unknown]> = [
        ['undefined in setDoc', () => setDoc(pyRef, { a: undefined }), () => upstreamFs.setDoc(upRef, { a: undefined })],
        ['function in setDoc', () => setDoc(pyRef, { f: () => 1 }), () => upstreamFs.setDoc(upRef, { f: () => 1 })],
        ['nested array in setDoc', () => setDoc(pyRef, { a: [[1]] }), () => upstreamFs.setDoc(upRef, { a: [[1]] })],
        ['Map in setDoc', () => setDoc(pyRef, { m: new Map() }), () => upstreamFs.setDoc(upRef, { m: new Map() })],
        ['empty field key', () => setDoc(pyRef, { '': 1 }), () => upstreamFs.setDoc(upRef, { '': 1 })],
        ['empty field inside array', () => setDoc(pyRef, { a: [{ '': 1 }] }), () => upstreamFs.setDoc(upRef, { a: [{ '': 1 }] })],
        ['reserved __x__ key', () => setDoc(pyRef, { __x__: 1 }), () => upstreamFs.setDoc(upRef, { __x__: 1 })],
        ['reserved prefix in update', () => updateDoc(pyRef, '__x__.ok', 1), () => upstreamFs.updateDoc(upRef, '__x__.ok', 1)],
        ['deleteField without merge', () => setDoc(pyRef, { a: deleteField() }), () => upstreamFs.setDoc(upRef, { a: upstreamFs.deleteField() })],
        ['nested deleteField in updateDoc', () => updateDoc(pyRef, { a: { b: deleteField() } }), () => upstreamFs.updateDoc(upRef, { a: { b: upstreamFs.deleteField() } })],
        ['sentinel in array', () => setDoc(pyRef, { a: [serverTimestamp()] }), () => upstreamFs.setDoc(upRef, { a: [upstreamFs.serverTimestamp()] })],
        ['runTransaction maxAttempts: 0', () => runTransaction(db, async () => 1, { maxAttempts: 0 }), () => upstreamFs.runTransaction(upDb, async () => 1, { maxAttempts: 0 })],
      ];

      for (const [label, runPyric, runUpstream] of cases) {
        let pyErr: unknown;
        let upErr: unknown;
        try { runPyric(); } catch (e) { pyErr = e; }
        try { runUpstream(); } catch (e) { upErr = e; }
        expect((pyErr as { code?: string })?.code, label).toBe((upErr as { code?: string })?.code);
        expect((pyErr as { message?: string })?.message, label).toBe((upErr as { message?: string })?.message);
      }
    } finally {
      sandbox.dispose();
      await deleteUpstreamApp(upApp);
    }
  });
});
