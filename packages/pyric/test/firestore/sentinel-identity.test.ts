import { describe, expect, it } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/firestore';
import { FieldValue as AdminCompatFieldValue } from 'pyric/sandbox/admin-compat';
import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteField,
  doc,
  FieldValue,
  getDoc,
  getFirestore,
  increment,
  maximum,
  minimum,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  writeBatch,
} from 'pyric/firestore';
import {
  DOC_VALUE_ENCODING,
  decodeDocValue,
  encodeDocValue,
  rehydrateEncodedDocValue,
} from '../../src/firestore/internal/value-codec.js';
import { isUnescapedUserMap } from '../../src/firestore/sandbox/unescaped-map.js';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

function openInPageDb() {
  const sandbox = initializeSandbox();
  setRules(sandbox, OPEN_RULES);
  const db = getFirestore(sandbox.withAuth({ uid: 'u1' }));
  return { sandbox, db };
}

describe('Firestore FieldValue identity and literal sentinel-shaped maps (#1360)', () => {
  it('implements FieldValue class identity and structural isEqual on modular and admin-compat surfaces', () => {
    expect(serverTimestamp() instanceof FieldValue).toBe(true);
    expect(deleteField() instanceof FieldValue).toBe(true);
    expect(increment(3) instanceof FieldValue).toBe(true);
    expect(maximum(3) instanceof FieldValue).toBe(true);
    expect(minimum(3) instanceof FieldValue).toBe(true);
    expect(arrayUnion('a') instanceof FieldValue).toBe(true);
    expect(arrayRemove('a') instanceof FieldValue).toBe(true);

    expect(serverTimestamp().isEqual(serverTimestamp())).toBe(true);
    expect(deleteField().isEqual(deleteField())).toBe(true);
    expect(serverTimestamp().isEqual(deleteField())).toBe(false);
    expect(increment(Number.NaN).isEqual(increment(Number.NaN))).toBe(true);
    expect(increment(-0).isEqual(increment(0))).toBe(true);
    expect(arrayUnion({ a: 1 }).isEqual(arrayUnion({ a: 1 }))).toBe(true);
    expect(arrayUnion('a').isEqual(arrayRemove('a'))).toBe(false);

    // Admin-compat FieldValue must also produce FieldValue instances with isEqual().
    const adminTs = AdminCompatFieldValue.serverTimestamp();
    const adminInc = AdminCompatFieldValue.increment(5);
    const adminIncNaN = AdminCompatFieldValue.increment(Number.NaN);
    const adminDel = AdminCompatFieldValue.delete();
    const adminUnion = AdminCompatFieldValue.arrayUnion('x', 1);
    const adminRemove = AdminCompatFieldValue.arrayRemove('x', 1);

    expect(adminTs instanceof AdminCompatFieldValue).toBe(true);
    expect(adminTs instanceof FieldValue).toBe(true);
    expect(adminInc instanceof AdminCompatFieldValue).toBe(true);
    expect(adminDel instanceof AdminCompatFieldValue).toBe(true);
    expect(adminUnion instanceof AdminCompatFieldValue).toBe(true);
    expect(adminRemove instanceof AdminCompatFieldValue).toBe(true);

    expect((adminTs as unknown as FieldValue).isEqual(AdminCompatFieldValue.serverTimestamp())).toBe(true);
    expect((adminTs as unknown as FieldValue).isEqual(adminDel)).toBe(false);
    expect((adminInc as unknown as FieldValue).isEqual(AdminCompatFieldValue.increment(5))).toBe(true);
    expect((adminIncNaN as unknown as FieldValue).isEqual(AdminCompatFieldValue.increment(Number.NaN))).toBe(true);
    expect((adminUnion as unknown as FieldValue).isEqual(AdminCompatFieldValue.arrayUnion('x', 1))).toBe(true);
    expect((adminUnion as unknown as FieldValue).isEqual(adminRemove)).toBe(false);
  });

  it('stores plain maps shaped like __type and __sentinel sentinels as maps in-page across all write APIs', async () => {
    const { sandbox, db } = openInPageDb();
    try {
      const lookalikes = {
        typeTs: { __type: 'serverTimestamp' },
        typeTsExtra: { __type: 'serverTimestamp', extra: 'keep' },
        typeInc: { __type: 'increment', value: 5 },
        typeMax: { __type: 'maximum', value: 10 },
        typeMin: { __type: 'minimum', value: -2 },
        typeDel: { __type: 'deleteField' },
        typeUnion: { __type: 'arrayUnion', values: ['a'] },
        typeRemove: { __type: 'arrayRemove', values: ['b'] },
        sentinelTs: { __sentinel: 'serverTimestamp' },
        sentinelTsExtra: { __sentinel: 'serverTimestamp', extra: 'keep' },
        sentinelInc: { __sentinel: 'increment', n: 5 },
        sentinelIncBare: { __sentinel: 'increment' },
        sentinelDel: { __sentinel: 'deleteField' },
        sentinelMax: { __sentinel: 'maximum', n: 9 },
        sentinelMin: { __sentinel: 'minimum', n: 1 },
        sentinelUnion: { __sentinel: 'arrayUnion', values: ['a'] },
        sentinelRemove: { __sentinel: 'arrayRemove', values: ['b'] },
        sentinelVector: { __sentinel: 'vector', values: [1, 2] },
        sentinelCustom: { __sentinel: 'unknown' },
        nested: {
          innerType: { __type: 'deleteField' },
          innerSentinel: { __sentinel: 'increment', n: 3 },
        },
        inArray: [
          { __type: 'serverTimestamp' },
          { __type: 'increment', value: 1 },
          { __sentinel: 'increment', n: 2 },
          { __sentinel: 'maximum', n: 4 },
        ],
      };

      const setRef = doc(db, 'items', 'set-doc');
      await setDoc(setRef, lookalikes);
      expect((await getDoc(setRef)).data()).toEqual(lookalikes);

      const addRef = await addDoc(collection(db, 'items'), lookalikes);
      expect((await getDoc(addRef)).data()).toEqual(lookalikes);

      await updateDoc(setRef, {
        updatedType: { __type: 'serverTimestamp', extra: 1 },
        updatedSentinel: { __sentinel: 'deleteField' },
        tags: arrayUnion({ __type: 'serverTimestamp' }, { __sentinel: 'increment', n: 1 }),
        mixed: { __type: 'serverTimestamp', __sentinel: 'increment', realAt: serverTimestamp() },
      });
      const afterUpdate = (await getDoc(setRef)).data() as Record<string, unknown>;
      expect(afterUpdate.updatedType).toEqual({ __type: 'serverTimestamp', extra: 1 });
      expect(afterUpdate.updatedSentinel).toEqual({ __sentinel: 'deleteField' });
      expect(afterUpdate.tags).toEqual([
        { __type: 'serverTimestamp' },
        { __sentinel: 'increment', n: 1 },
      ]);
      const mixed = afterUpdate.mixed as Record<string, unknown>;
      expect(mixed.__type).toBe('serverTimestamp');
      expect(mixed.__sentinel).toBe('increment');
      expect(mixed.realAt).toBeInstanceOf(Timestamp);

      const batchRef = doc(db, 'items', 'batch-doc');
      const batch = writeBatch(db);
      batch.set(batchRef, { a: { __type: 'serverTimestamp' }, b: { __sentinel: 'increment', n: 7 } });
      await batch.commit();
      expect((await getDoc(batchRef)).data()).toEqual({
        a: { __type: 'serverTimestamp' },
        b: { __sentinel: 'increment', n: 7 },
      });

      const txRef = doc(db, 'items', 'tx-doc');
      await runTransaction(db, async (tx) => {
        tx.set(txRef, { a: { __type: 'deleteField' }, b: { __sentinel: 'serverTimestamp' } });
      });
      expect((await getDoc(txRef)).data()).toEqual({
        a: { __type: 'deleteField' },
        b: { __sentinel: 'serverTimestamp' },
      });
    } finally {
      sandbox.dispose();
    }
  });

  it('escapes __sentinel user maps in encodeDocValue while encoding only registered FieldValue sentinels', () => {
    const userSentinelMaps = {
      bareInc: { __sentinel: 'increment' },
      inc: { __sentinel: 'increment', n: 5 },
      ts: { __sentinel: 'serverTimestamp', extra: true },
      del: { __sentinel: 'deleteField' },
      union: { __sentinel: 'arrayUnion', values: ['a'] },
      remove: { __sentinel: 'arrayRemove', values: ['b'] },
      max: { __sentinel: 'maximum', n: 9 },
      min: { __sentinel: 'minimum', n: 1 },
      vec: { __sentinel: 'vector', values: [1, 2] },
      custom: { __sentinel: 'other' },
    };

    const encodedUser = JSON.parse(JSON.stringify(encodeDocValue(userSentinelMaps))) as Record<
      string,
      unknown
    >;
    for (const [key, expected] of Object.entries(userSentinelMaps)) {
      expect(encodedUser[key]).toEqual({
        type: 'pyric/map/1.0',
        fields: expected,
      });
    }

    const rehydrated = rehydrateEncodedDocValue(encodedUser, DOC_VALUE_ENCODING) as Record<
      string,
      unknown
    >;
    for (const [key, expected] of Object.entries(userSentinelMaps)) {
      expect(rehydrated[key]).toEqual(expected);
      expect(isUnescapedUserMap(rehydrated[key])).toBe(true);
    }

    const decoded = decodeDocValue(
      encodedUser,
      { create: (path, databaseId) => ({ path, databaseId }) },
      DOC_VALUE_ENCODING,
    );
    expect(decoded).toEqual(userSentinelMaps);

    // Genuine registered sentinels still encode to wire SentinelMarker envelopes.
    const encodedSentinels = JSON.parse(
      JSON.stringify(
        encodeDocValue({
          ts: serverTimestamp(),
          del: deleteField(),
          inc: increment(Number.NaN),
          max: maximum(-0),
          min: minimum(Number.NEGATIVE_INFINITY),
          union: arrayUnion({ __sentinel: 'increment', n: 1 }, Number.POSITIVE_INFINITY),
          remove: arrayRemove({ __type: 'serverTimestamp' }),
        }),
      ),
    ) as Record<string, unknown>;
    expect(encodedSentinels).toEqual({
      ts: { __sentinel: 'serverTimestamp' },
      del: { __sentinel: 'deleteField' },
      inc: { __sentinel: 'increment', n: { __type: 'number', value: 'NaN' } },
      max: { __sentinel: 'maximum', n: { __type: 'number', value: '-0' } },
      min: { __sentinel: 'minimum', n: { __type: 'number', value: '-Infinity' } },
      union: {
        __sentinel: 'arrayUnion',
        values: [
          { type: 'pyric/map/1.0', fields: { __sentinel: 'increment', n: 1 } },
          { __type: 'number', value: 'Infinity' },
        ],
      },
      remove: {
        __sentinel: 'arrayRemove',
        values: [{ type: 'pyric/map/1.0', fields: { __type: 'serverTimestamp' } }],
      },
    });
  });
});
