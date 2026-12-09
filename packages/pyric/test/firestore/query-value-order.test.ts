/**
 * In-page query ordering and equality against Firestore (#1364).
 *
 * Each case comes from a 2026-10-27 hunt repro (`SDK-FL-1.mjs` to
 * `SDK-FL-6.mjs`, `SDK-FL-31.mjs`). Expected values are the
 * upstream 12.13.0 offline engine's answers, or the production capture
 * `firestore-query-negative-zero` for FL-31.
 */
import { describe, it, expect } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/firestore';
import {
  Bytes,
  GeoPoint,
  Timestamp,
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  documentId,
  endAt,
  endBefore,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  limitToLast,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  startAfter,
  startAt,
  updateDoc,
  vector,
  where,
  type FirestoreDataConverter,
  type Query,
} from '../../src/firestore/index.js';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

type Db = ReturnType<typeof getFirestore>;

async function seed(docs: Record<string, Record<string, unknown>>): Promise<Db> {
  const sandbox = initializeSandbox();
  const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));
  setRules(sandbox, OPEN_RULES);
  for (const [path, data] of Object.entries(docs)) await setDoc(doc(db, path), data);
  return db;
}

async function ids(target: Query): Promise<string> {
  return (await getDocs(target)).docs.map((d) => d.id).join();
}

async function paths(target: Query): Promise<string> {
  return (await getDocs(target)).docs.map((d) => d.ref.path).join(' ');
}

describe('values rank by their Firestore type, never by shape', () => {
  it('FL-1: stored GeoPoints rank as geopoints', async () => {
    const db = await seed({
      'g/g1': { loc: new GeoPoint(1, 2) },
      'g/g2': { loc: new GeoPoint(3, 4) },
      'g/arr': { loc: [1] },
      'g/map': { loc: { a: 1 } },
    });
    const g = collection(db, 'g');
    expect(await ids(query(g, where('loc', '>', new GeoPoint(0, 0))))).toBe('g1,g2');
    expect(await ids(query(g, where('loc', '>=', new GeoPoint(-90, -180))))).toBe('g1,g2');
    expect(await ids(query(g, orderBy('loc')))).toBe('g1,g2,arr,map');
  });

  it('FL-2: vectors rank after arrays and before maps', async () => {
    const db = await seed({
      'v/vec': { e: vector([1, 2]) },
      'v/arr': { e: [9] },
      'v/map': { e: { a: 1 } },
    });
    const v = collection(db, 'v');
    expect(await ids(query(v, orderBy('e')))).toBe('arr,vec,map');
    expect(await ids(query(v, where('e', '>', vector([0]))))).toBe('vec');
  });

  it('FL-3: maps shaped like a Timestamp, GeoPoint or reference rank as maps', async () => {
    const db = await seed({
      't/ts': { v: new Timestamp(5, 0) },
      't/tsish': { v: { seconds: 1, nanoseconds: 0 } },
      't/refish': { v: { path: 'x/a' } },
      't/str': { v: 's' },
    });
    const t = collection(db, 't');
    expect(await ids(query(t, where('v', '>', new Timestamp(0, 0))))).toBe('ts');
    expect(await ids(query(t, orderBy('v')))).toBe('ts,str,tsish,refish');
  });
});

describe('implicit and key order', () => {
  it('FL-4: inequality fields add their implicit order in field-name order', async () => {
    const db = await seed({
      'k/p': { a: 2, b: 1 },
      'k/q': { a: 1, b: 2 },
      'k/r': { a: 1, b: 1 },
      'k/s': { a: 2, b: 2 },
    });
    const k = collection(db, 'k');
    expect(await ids(query(k, where('b', '>', 0), where('a', '>', 0)))).toBe('r,q,p,s');
  });

  it('FL-5: documentId() operands compare as full document keys', async () => {
    const db = await seed({
      'k/p': { v: 1 }, 'k/q': { v: 1 }, 'g/1': { v: 1 },
      'users/u/g/1': { v: 1 }, 'users/u/g/2': { v: 1 }, 'users/v/g/3': { v: 1 },
    });
    const k = collection(db, 'k');
    const cg = collectionGroup(db, 'g');
    const id = documentId();
    expect(await paths(query(k, where(id, 'in', [doc(db, 'k/p'), doc(db, 'other/q')])))).toBe('k/p');
    expect(await paths(query(cg, where(id, '==', 'users/u/g/2')))).toBe('users/u/g/2');
    expect(await paths(query(
      cg,
      where(id, '>=', 'users/u'),
      where(id, '<', `users/u${String.fromCharCode(0xf8ff)}`),
    ))).toBe('users/u/g/1 users/u/g/2');
    expect(await paths(query(cg, where(id, '==', doc(db, 'users/u/g/1'))))).toBe('users/u/g/1');
  });

  it('FL-5: a string documentId() operand on a collection query names a doc in that collection', async () => {
    const db = await seed({ 'k/p': { v: 1 }, 'k/q': { v: 1 } });
    const k = collection(db, 'k');
    expect(await ids(query(k, where(documentId(), '==', 'q')))).toBe('q');
    expect(await ids(query(k, where(documentId(), '>', 'p')))).toBe('q');
  });

  it('FL-6: collection-group order compares key segments, not path strings', async () => {
    const db = await seed({ 'users/u/g/1': { v: 1 }, 'users-x/u/g/2': { v: 1 } });
    expect(await paths(collectionGroup(db, 'g'))).toBe('users/u/g/1 users-x/u/g/2');
  });
});

describe('FL-31: -0 and 0 in equality filters', () => {
  async function zeros(): Promise<Db> {
    return seed({ 'z/pos': { v: 0 }, 'z/one': { v: 1 }, 'z/neg': { v: -0 } });
  }
  const sorted = async (target: Query) =>
    (await getDocs(target)).docs.map((d) => d.id).sort().join();

  it('== and != treat -0 and 0 as one value, as production does', async () => {
    const z = collection(await zeros(), 'z');
    expect(await sorted(query(z, where('v', '==', 0)))).toBe('neg,pos');
    expect(await sorted(query(z, where('v', '==', -0)))).toBe('neg,pos');
    expect(await sorted(query(z, where('v', '!=', 0)))).toBe('one');
  });

  it('in keeps them apart, as production does', async () => {
    const z = collection(await zeros(), 'z');
    expect(await sorted(query(z, where('v', 'in', [0])))).toBe('pos');
  });
});

function catchSyncError(fn: () => unknown): { code?: string; message?: string } | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error as { code?: string; message?: string };
  }
}

describe('FL-13: cursor and orderBy validation runs synchronously at query()', () => {
  it('rejects value cursors with more arguments than explicit orderBy clauses', async () => {
    const db = await seed({ 'c/a': { a: 1, b: 2 } });
    const col = collection(db, 'c');

    for (const [name, constraint] of [
      ['startAt', startAt(1)],
      ['startAfter', startAfter(1)],
      ['endAt', endAt(1)],
      ['endBefore', endBefore(1)],
    ] as const) {
      const noOrderErr = catchSyncError(() => query(col, constraint));
      expect(noOrderErr?.code).toBe('invalid-argument');
      expect(noOrderErr?.message).toContain(`Too many arguments provided to ${name}()`);

      const beforeOrderErr = catchSyncError(() => query(col, constraint, orderBy('a')));
      expect(beforeOrderErr?.code).toBe('invalid-argument');
      expect(beforeOrderErr?.message).toContain(`Too many arguments provided to ${name}()`);

      // Inequality filter implies ordering internally, not an explicit orderBy() clause.
      const ineqErr = catchSyncError(() => query(col, where('a', '>', 0), constraint));
      expect(ineqErr?.code).toBe('invalid-argument');
      expect(ineqErr?.message).toContain(`Too many arguments provided to ${name}()`);
    }

    const tooManyErr = catchSyncError(() => query(col, orderBy('a'), startAt(1, 2)));
    expect(tooManyErr?.code).toBe('invalid-argument');
    expect(tooManyErr?.message).toContain('Too many arguments provided to startAt()');

    const emptyCursorErr = catchSyncError(() => query(col, startAt()));
    expect(emptyCursorErr?.code).toBe('invalid-argument');
  });

  it('rejects orderBy() after startAt/startAfter/endAt/endBefore (value and snapshot cursors, including chained queries)', async () => {
    const db = await seed({ 'c/a': { a: 1, b: 2 } });
    const col = collection(db, 'c');
    const snapA = await getDoc(doc(db, 'c/a'));

    const afterStartVal = catchSyncError(() => query(col, orderBy('a'), startAt(1), orderBy('b')));
    expect(afterStartVal?.code).toBe('invalid-argument');
    expect(afterStartVal?.message).toBe(
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );

    const afterEndVal = catchSyncError(() => query(col, orderBy('a'), endAt(1), orderBy('b')));
    expect(afterEndVal?.code).toBe('invalid-argument');
    expect(afterEndVal?.message).toBe(
      'Invalid query. You must not call endAt() or endBefore() before calling orderBy().',
    );

    const afterStartSnap = catchSyncError(() => query(col, startAfter(snapA), orderBy('a')));
    expect(afterStartSnap?.code).toBe('invalid-argument');
    expect(afterStartSnap?.message).toBe(
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );

    const afterEndSnap = catchSyncError(() => query(col, endBefore(snapA), orderBy('a')));
    expect(afterEndSnap?.code).toBe('invalid-argument');
    expect(afterEndSnap?.message).toBe(
      'Invalid query. You must not call endAt() or endBefore() before calling orderBy().',
    );

    const chainedStart = query(col, orderBy('a'), startAt(1));
    const chainedErr = catchSyncError(() => query(chainedStart, orderBy('b')));
    expect(chainedErr?.code).toBe('invalid-argument');
    expect(chainedErr?.message).toBe(
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );

    const chainedSnap = query(col, startAfter(snapA));
    const chainedSnapErr = catchSyncError(() => query(chainedSnap, orderBy('a')));
    expect(chainedSnapErr?.code).toBe('invalid-argument');
    expect(chainedSnapErr?.message).toBe(
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );

    // Replacing a cursor or adding where() after a cursor remains allowed.
    expect(catchSyncError(() => query(col, orderBy('a'), startAt(1), startAfter(2)))).toBeNull();
    expect(catchSyncError(() => query(col, orderBy('a'), startAt(1), where('b', '>', 0)))).toBeNull();
  });
});

describe('FL-14: limitToLast() without explicit orderBy throws unimplemented synchronously', () => {
  it('throws synchronously from getDocs() and onSnapshot() without explicit orderBy()', async () => {
    const db = await seed({ 'c/a': { a: 1 }, 'c/b': { a: 2 } });
    const col = collection(db, 'c');

    // Construction succeeds; execution fails synchronously.
    const noOrder = query(col, limitToLast(1));
    const ineqOnly = query(col, where('a', '>', 0), limitToLast(1));
    const limitThenLast = query(col, limit(2), limitToLast(1));
    const expectedMsg = 'limitToLast() queries require specifying at least one orderBy() clause';

    for (const q of [noOrder, ineqOnly, limitThenLast]) {
      const readErr = catchSyncError(() => getDocs(q));
      expect(readErr?.code).toBe('unimplemented');
      expect(readErr?.message).toBe(expectedMsg);

      let errorCallbackCalled = false;
      const listenErr = catchSyncError(() =>
        onSnapshot(q, () => {}, () => {
          errorCallbackCalled = true;
        }),
      );
      expect(listenErr?.code).toBe('unimplemented');
      expect(listenErr?.message).toBe(expectedMsg);
      expect(errorCallbackCalled).toBe(false);
    }

    // Overriding limitToLast with limit() restores valid execution.
    const overridden = query(col, limitToLast(1), limit(1));
    expect((await getDocs(overridden)).docs.map((d) => d.id)).toEqual(['a']);
  });
});

describe('FP-7: query listener delivers removed docs holding Bytes, GeoPoint, VectorValue, Timestamp, and DocumentReference', () => {
  it('delivers removed changes with finalized modular value classes across default, includeMetadataChanges, and converted listeners', async () => {
    const db = await seed({});
    const payload = {
      active: true,
      raw: Bytes.fromUint8Array(new Uint8Array([7, 8, 9])),
      loc: new GeoPoint(37.7749, -122.4194),
      vec: vector([1, 2, 3]),
      createdAt: Timestamp.fromMillis(1_700_000_000_000),
      target: doc(db, 'refs/r1'),
    };
    await setDoc(doc(db, 'fp7/d1'), payload);

    interface TaggedModel {
      readonly tagged: boolean;
      readonly raw: unknown;
      readonly loc: unknown;
      readonly vec: unknown;
      readonly createdAt: unknown;
      readonly target: unknown;
    }
    const converter: FirestoreDataConverter<TaggedModel> = {
      toFirestore: (model) => ({ active: true, raw: model.raw, loc: model.loc, vec: model.vec }),
      fromFirestore: (snap) => ({
        tagged: true,
        raw: snap.data().raw,
        loc: snap.data().loc,
        vec: snap.data().vec,
        createdAt: snap.data().createdAt,
        target: snap.data().target,
      }),
    };

    const defaultRemoved: Array<Record<string, unknown>> = [];
    const metaRemoved: Array<Record<string, unknown>> = [];
    const convMetaRemoved: Array<TaggedModel> = [];

    const q = query(collection(db, 'fp7'), where('active', '==', true));
    const qConv = query(collection(db, 'fp7').withConverter(converter), where('active', '==', true));

    const u1 = onSnapshot(q, (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type === 'removed') defaultRemoved.push(change.doc.data());
      }
    });
    const u2 = onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
      for (const change of snap.docChanges({ includeMetadataChanges: true })) {
        if (change.type === 'removed') metaRemoved.push(change.doc.data());
      }
    });
    const u3 = onSnapshot(qConv, { includeMetadataChanges: true }, (snap) => {
      for (const change of snap.docChanges({ includeMetadataChanges: true })) {
        if (change.type === 'removed') convMetaRemoved.push(change.doc.data());
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    await updateDoc(doc(db, 'fp7/d1'), { active: false });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Also test deletion removal after re-entering.
    await updateDoc(doc(db, 'fp7/d1'), { active: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await deleteDoc(doc(db, 'fp7/d1'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    u1();
    u2();
    u3();

    expect(defaultRemoved).toHaveLength(2);
    expect(metaRemoved).toHaveLength(2);
    expect(convMetaRemoved).toHaveLength(2);

    for (const removed of [...defaultRemoved, ...metaRemoved]) {
      expect(removed.raw).toBeInstanceOf(Bytes);
      expect(removed.loc).toBeInstanceOf(GeoPoint);
      expect(removed.createdAt).toBeInstanceOf(Timestamp);
      expect((removed.vec as { toArray?: () => number[] })?.toArray?.()).toEqual([1, 2, 3]);
      expect((removed.target as { path?: string; type?: string })?.path).toBe('refs/r1');
      expect((removed.target as { path?: string; type?: string })?.type).toBe('document');
    }
    for (const removed of convMetaRemoved) {
      expect(removed.tagged).toBe(true);
      expect(removed.raw).toBeInstanceOf(Bytes);
      expect(removed.loc).toBeInstanceOf(GeoPoint);
      expect(removed.createdAt).toBeInstanceOf(Timestamp);
      expect((removed.vec as { toArray?: () => number[] })?.toArray?.()).toEqual([1, 2, 3]);
    }
  });
});
