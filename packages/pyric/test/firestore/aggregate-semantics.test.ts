import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { getIndexes, setIndexes, setRules, type IndexesConfig } from 'pyric/sandbox/firestore';
import {
  FieldPath,
  Timestamp,
  average,
  collection,
  collectionGroup,
  count,
  doc,
  endAt,
  endBefore,
  getAggregateFromServer,
  getCountFromServer,
  getDoc,
  getDocs,
  getDocsFromCache,
  getFirestore,
  limit,
  onSnapshot,
  or,
  orderBy,
  query,
  setDoc,
  startAfter,
  startAt,
  sum,
  where,
  type DocumentData,
  type FirestoreDataConverter,
} from 'pyric/firestore';
import { resetMissingIndexWarnings } from 'pyric/firestore/internal';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if request.auth != null; }
  }
}`;

const EMPTY_INDEXES: IndexesConfig = { indexes: [], fieldOverrides: [] };

const disposers: Array<() => void> = [];

function setup(indexes?: IndexesConfig | null) {
  const sandbox = initializeSandbox();
  disposers.push(() => sandbox.dispose());
  setRules(sandbox, OPEN_RULES);
  if (indexes !== undefined) setIndexes(sandbox, indexes);
  const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));
  return { sandbox, db };
}

afterEach(() => {
  while (disposers.length > 0) disposers.pop()!();
  resetMissingIndexWarnings();
});

describe('FL-7: snapshot cursors on nested orderBy and implicit inequality fields', () => {
  it('supports startAfter/startAt/endBefore/endAt with dotted and implicit nested orders plus __name__ tie-break', async () => {
    const { db } = setup();
    await setDoc(doc(db, 'items/a'), { meta: { score: 1 } });
    await setDoc(doc(db, 'items/b'), { meta: { score: 2 } });
    await setDoc(doc(db, 'items/c'), { meta: { score: 2 } });
    await setDoc(doc(db, 'items/d'), { meta: { score: 3 } });

    const bSnap = await getDoc(doc(db, 'items/b'));
    const cSnap = await getDoc(doc(db, 'items/c'));
    const base = query(collection(db, 'items'), orderBy('meta.score', 'asc'));

    expect((await getDocs(query(base, startAfter(bSnap)))).docs.map((d) => d.id)).toEqual(['c', 'd']);
    expect((await getDocs(query(base, startAt(bSnap)))).docs.map((d) => d.id)).toEqual(['b', 'c', 'd']);
    expect((await getDocs(query(base, endBefore(cSnap)))).docs.map((d) => d.id)).toEqual(['a', 'b']);
    expect((await getDocs(query(base, endAt(cSnap)))).docs.map((d) => d.id)).toEqual(['a', 'b', 'c']);

    const implicit = query(collection(db, 'items'), where('meta.score', '>=', 1), startAfter(bSnap));
    expect((await getDocs(implicit)).docs.map((d) => d.id)).toEqual(['c', 'd']);
  });

  it('resolves literal-dot FieldPath orderBys and converted snapshots, and rejects missing/non-map intermediates', async () => {
    const { db } = setup();
    await setDoc(doc(db, 'dots/a'), { 'meta.score': 1 });
    await setDoc(doc(db, 'dots/b'), { 'meta.score': 2 });
    const dotA = await getDoc(doc(db, 'dots/a'));
    const dotQuery = query(collection(db, 'dots'), orderBy(new FieldPath('meta.score')), startAfter(dotA));
    expect((await getDocs(dotQuery)).docs.map((d) => d.id)).toEqual(['b']);

    const converter: FirestoreDataConverter<{ wrapped: number }, DocumentData> = {
      toFirestore: (model) => ({ meta: { score: model.wrapped } }),
      fromFirestore: (snap) => ({ wrapped: (snap.data().meta as { score: number }).score }),
    };
    const typedCol = collection(db, 'typed').withConverter(converter);
    await setDoc(doc(typedCol, 'a'), { wrapped: 10 });
    await setDoc(doc(typedCol, 'b'), { wrapped: 20 });
    const typedA = await getDoc(doc(typedCol, 'a'));
    expect((await getDocs(query(typedCol, orderBy('meta.score'), startAfter(typedA)))).docs.map((d) => d.data().wrapped)).toEqual([20]);

    await setDoc(doc(db, 'bad/missing'), { meta: {} });
    await setDoc(doc(db, 'bad/ts'), { meta: Timestamp.fromMillis(1_000) });
    const missingSnap = await getDoc(doc(db, 'bad/missing'));
    const tsSnap = await getDoc(doc(db, 'bad/ts'));
    for (const bad of [
      () => query(collection(db, 'bad'), orderBy('meta.score'), startAfter(missingSnap)),
      () => query(collection(db, 'bad'), orderBy('meta.seconds'), startAfter(tsSnap)),
    ]) {
      let caught: { code?: string } | undefined;
      try { bad(); } catch (error) { caught = error as { code?: string }; }
      expect(caught?.code).toBe('invalid-argument');
    }
  });
});

describe('FL-27 and FL-28: aggregate field scoping and non-finite propagation', () => {
  it('excludes sparse rows from count/sum/average, handles non-numeric present values, and ignores Timestamp internals', async () => {
    const { db } = setup();
    await setDoc(doc(db, 'sparse/a'), { x: 1, y: 10 });
    await setDoc(doc(db, 'sparse/b'), { x: 2 });
    await setDoc(doc(db, 'sparse/c'), { y: 20 });
    await setDoc(doc(db, 'sparse/d'), { x: 3, y: null });
    await setDoc(doc(db, 'sparse/e'), { x: 4, y: 'oops' });

    const withSum = await getAggregateFromServer(collection(db, 'sparse'), { n: count(), sy: sum('y'), ay: average('y') });
    expect(withSum.data()).toEqual({ n: 4, sy: 30, ay: 15 });

    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const multi = await getAggregateFromServer(collection(db, 'sparse'), {
        n: count(), sx: sum('x'), sy: sum('y'), ay: average('y'),
      });
      // b (no y) and c (no x) are filtered out; d and e have y present but non-numeric.
      expect(multi.data()).toEqual({ n: 3, sx: 8, sy: 10, ay: 10 });
    } finally {
      warn.mockRestore();
    }

    await setDoc(doc(db, 'nulls/a'), { y: null });
    const nullAvg = await getAggregateFromServer(collection(db, 'nulls'), { n: count(), sy: sum('y'), ay: average('y') });
    expect(nullAvg.data()).toEqual({ n: 1, sy: 0, ay: null });

    await setDoc(doc(db, 'ts/a'), { when: Timestamp.fromMillis(5_000) });
    await setDoc(doc(db, 'ts/b'), { when: { seconds: 7 } });
    const tsAgg = await getAggregateFromServer(collection(db, 'ts'), { n: count(), s: sum('when.seconds') });
    expect(tsAgg.data()).toEqual({ n: 1, s: 7 });
  });

  it('applies aggregate-field existence before limit', async () => {
    const { db } = setup();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await setDoc(doc(db, 'limited/a'), { rank: 1 });
      await setDoc(doc(db, 'limited/b'), { rank: 2, y: 9 });
      await setDoc(doc(db, 'limited/c'), { rank: 3, y: 100 });
      const snap = await getAggregateFromServer(
        query(collection(db, 'limited'), orderBy('rank'), limit(1)),
        { n: count(), sy: sum('y') },
      );
      expect(snap.data()).toEqual({ n: 1, sy: 9 });
    } finally {
      warn.mockRestore();
    }
  });

  it('propagates NaN, Infinity, -Infinity, and Inf + -Inf = NaN in sum and average', async () => {
    const { db } = setup();
    await setDoc(doc(db, 'nan/a'), { v: 1 });
    await setDoc(doc(db, 'nan/b'), { v: NaN });
    const nanSnap = await getAggregateFromServer(collection(db, 'nan'), { s: sum('v'), a: average('v'), n: count() });
    expect(nanSnap.data().n).toBe(2);
    expect(Number.isNaN(nanSnap.data().s)).toBe(true);
    expect(Number.isNaN(nanSnap.data().a)).toBe(true);

    await setDoc(doc(db, 'pos/a'), { v: Infinity });
    await setDoc(doc(db, 'pos/b'), { v: 3 });
    expect((await getAggregateFromServer(collection(db, 'pos'), { s: sum('v'), a: average('v') })).data()).toEqual({ s: Infinity, a: Infinity });

    await setDoc(doc(db, 'neg/a'), { v: -Infinity });
    expect((await getAggregateFromServer(collection(db, 'neg'), { s: sum('v'), a: average('v') })).data()).toEqual({ s: -Infinity, a: -Infinity });

    await setDoc(doc(db, 'mixed/a'), { v: Infinity });
    await setDoc(doc(db, 'mixed/b'), { v: -Infinity });
    const mixed = await getAggregateFromServer(collection(db, 'mixed'), { s: sum('v'), a: average('v') });
    expect(Number.isNaN(mixed.data().s)).toBe(true);
    expect(Number.isNaN(mixed.data().a)).toBe(true);
  });
});

describe('FL-30: missing-index enforcement vs warn-once fallback', () => {
  async function expectRequiresIndex(work: () => Promise<unknown>): Promise<void> {
    let caught: { code?: string; message?: string } | undefined;
    try {
      await work();
    } catch (error) {
      caught = error as { code?: string; message?: string };
    }
    expect(caught?.code).toBe('failed-precondition');
    expect(caught?.message).toMatch(/requires an index/i);
  }

  it('rejects unindexed composite, OR, multi-agg, collection-group, and exempted shapes when indexes are configured', async () => {
    const { sandbox, db } = setup(EMPTY_INDEXES);
    await setDoc(doc(db, 'projects/p1'), { status: 'open', score: 10, x: 1, y: 2 });
    await setDoc(doc(db, 'parents/a/nested/n1'), { status: 'open' });

    const composite = query(collection(db, 'projects'), where('status', '==', 'open'), orderBy('score'));
    await expectRequiresIndex(() => getDocs(composite));
    await expectRequiresIndex(() => getCountFromServer(composite));

    const orMissing = query(collection(db, 'projects'), or(where('status', '==', 'open'), where('score', '>', 5)));
    await expectRequiresIndex(() => getDocs(orMissing));

    await expectRequiresIndex(() => getAggregateFromServer(collection(db, 'projects'), { sx: sum('x'), sy: sum('y') }));
    await expectRequiresIndex(() => getDocs(query(collectionGroup(db, 'nested'), where('status', '==', 'open'))));

    // Bare unfiltered collection-group scan and count-only need no extra index.
    expect((await getDocs(collectionGroup(db, 'nested'))).size).toBe(1);

    let snapshotError: { code?: string; message?: string } | undefined;
    const unsub = onSnapshot(
      composite,
      () => {},
      (error) => { snapshotError = error as { code?: string; message?: string }; },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    unsub();
    expect(snapshotError?.code).toBe('failed-precondition');
    expect(snapshotError?.message).toMatch(/requires an index/i);
    const errored = sandbox.history().find((event) => event.kind === 'listener_errored');
    expect(errored).toMatchObject({ kind: 'listener_errored', error: { code: 'failed-precondition' } });

    // Exempted automatic single-field index also rejects.
    setIndexes(sandbox, {
      indexes: [],
      fieldOverrides: [{ collectionGroup: 'projects', fieldPath: 'status', indexes: [] }],
    });
    await expectRequiresIndex(() => getDocs(query(collection(db, 'projects'), where('status', '==', 'open'))));

    // Adding covering definitions makes operations succeed.
    setIndexes(sandbox, {
      indexes: [
        {
          collectionGroup: 'projects',
          queryScope: 'COLLECTION',
          fields: [{ fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'score', order: 'ASCENDING' }],
        },
        {
          collectionGroup: 'projects',
          queryScope: 'COLLECTION',
          fields: [{ fieldPath: 'x', order: 'ASCENDING' }, { fieldPath: 'y', order: 'ASCENDING' }],
        },
      ],
      fieldOverrides: [
        {
          collectionGroup: 'nested',
          fieldPath: 'status',
          indexes: [
            { queryScope: 'COLLECTION', order: 'ASCENDING' },
            { queryScope: 'COLLECTION_GROUP', order: 'ASCENDING' },
          ],
        },
      ],
    });
    expect(getIndexes(sandbox)?.indexes).toHaveLength(2);
    expect((await getDocs(composite)).size).toBe(1);
    expect((await getDocs(orMissing)).size).toBe(1);
    expect((await getAggregateFromServer(collection(db, 'projects'), { sx: sum('x'), sy: sum('y') })).data()).toEqual({ sx: 1, sy: 2 });
    expect((await getDocs(query(collectionGroup(db, 'nested'), where('status', '==', 'open')))).size).toBe(1);
  });

  it('warns once per shape when unconfigured or cleared, and permission-denied still wins', async () => {
    resetMissingIndexWarnings();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { sandbox, db } = setup(EMPTY_INDEXES);
      await setDoc(doc(db, 'projects/p1'), { status: 'open', score: 1 });
      setIndexes(sandbox, null);
      expect(getIndexes(sandbox)).toBeNull();

      const q = query(collection(db, 'projects'), where('status', '==', 'open'), orderBy('score'));
      expect((await getDocs(q)).size).toBe(1);
      expect((await getDocs(q)).size).toBe(1);
      const msgs = warn.mock.calls.map((args) => String(args[0])).filter((msg) => msg.includes('requires an index'));
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toContain('pyric firestore indexes generate');

      // Permission denied takes precedence in configured mode and avoids spurious warnings in unconfigured mode.
      setIndexes(sandbox, EMPTY_INDEXES);
      const anonDb = getFirestore(sandbox.withAuth(null));
      await expect(getDocs(query(collection(anonDb, 'projects'), where('status', '==', 'open'), orderBy('score')))).rejects.toMatchObject({
        code: 'permission-denied',
      });

      resetMissingIndexWarnings();
      warn.mockClear();
      setIndexes(sandbox, null);
      await expect(getDocs(query(collection(anonDb, 'projects'), where('status', '==', 'open'), orderBy('score')))).rejects.toMatchObject({
        code: 'permission-denied',
      });
      expect(warn.mock.calls.filter((args) => String(args[0]).includes('requires an index'))).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('scopes indexes per named database and does not enforce on getDocsFromCache', async () => {
    resetMissingIndexWarnings();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { sandbox, db } = setup();
      setRules(sandbox, OPEN_RULES, 'analytics');
      setIndexes(sandbox, EMPTY_INDEXES, 'analytics');
      expect(getIndexes(sandbox)).toBeNull();
      expect(getIndexes(sandbox, 'analytics')).toEqual(EMPTY_INDEXES);

      const analytics = getFirestore(sandbox.withAuth({ uid: 'alice' }), 'analytics');
      await setDoc(doc(db, 'events/e1'), { kind: 'click', at: 1 });
      await setDoc(doc(analytics, 'events/e1'), { kind: 'click', at: 1 });

      expect((await getDocs(query(collection(db, 'events'), where('kind', '==', 'click'), orderBy('at')))).size).toBe(1);
      await expectRequiresIndex(() => getDocs(query(collection(analytics, 'events'), where('kind', '==', 'click'), orderBy('at'))));

      // Warm the cache on the default db via a bare collection read, then enforce indexes:
      // getDocsFromCache runs locally against the overlay and needs no backend composite index.
      await getDocs(collection(db, 'events'));
      setIndexes(sandbox, EMPTY_INDEXES);
      const cached = await getDocsFromCache(query(collection(db, 'events'), where('kind', '==', 'click'), orderBy('at')));
      expect(cached.size).toBe(1);
      await expectRequiresIndex(() => getDocs(query(collection(db, 'events'), where('kind', '==', 'click'), orderBy('at'))));
    } finally {
      warn.mockRestore();
    }
  });
});
