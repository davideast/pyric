import { describe, expect, it } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { FieldValue, getFirestore } from '../../src/firestore/index.js';

describe('pyric-admin FieldValue class identity, isEqual, and sentinel lookalikes (#1360)', () => {
  it('produces FieldValue instances with structural isEqual matching firebase-admin', () => {
    const ts = FieldValue.serverTimestamp();
    const inc = FieldValue.increment(3);
    const incNaN = FieldValue.increment(Number.NaN);
    const del = FieldValue.delete();
    const union = FieldValue.arrayUnion('a', { k: 1 });
    const remove = FieldValue.arrayRemove('a', { k: 1 });
    const vec = FieldValue.vector([1, 2]);

    expect(ts instanceof FieldValue).toBe(true);
    expect(inc instanceof FieldValue).toBe(true);
    expect(del instanceof FieldValue).toBe(true);
    expect(union instanceof FieldValue).toBe(true);
    expect(remove instanceof FieldValue).toBe(true);
    expect(vec instanceof FieldValue).toBe(false);

    expect(ts.isEqual(FieldValue.serverTimestamp())).toBe(true);
    expect(ts.isEqual(del)).toBe(false);
    expect(inc.isEqual(FieldValue.increment(3))).toBe(true);
    expect(inc.isEqual(FieldValue.increment(4))).toBe(false);
    expect(incNaN.isEqual(FieldValue.increment(Number.NaN))).toBe(true);
    expect(union.isEqual(FieldValue.arrayUnion('a', { k: 1 }))).toBe(true);
    expect(union.isEqual(remove)).toBe(false);
  });

  it('stores plain user maps with __sentinel keys unchanged', async () => {
    const sandbox = initializeSandbox();
    try {
      const db = getFirestore(sandbox.withAuth(null));
      db.setRules(`rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`);
      const ref = db.doc('items/sentinel-map');
      await ref.set({
        fakeInc: { __sentinel: 'increment', n: 5 },
        fakeDel: { __sentinel: 'deleteField' },
        realInc: FieldValue.increment(2),
      });
      const snap = await ref.get();
      expect(snap.data()).toEqual({
        fakeInc: { __sentinel: 'increment', n: 5 },
        fakeDel: { __sentinel: 'deleteField' },
        realInc: 2,
      });
    } finally {
      sandbox.dispose();
    }
  });
});
