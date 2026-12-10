/**
 * Served worker-plane parity for Firestore #1364 remaining findings:
 *   - FL-13: cursor before orderBy, orderBy after cursor, and too many cursor values throw at query()
 *   - FL-14: limitToLast() without explicit orderBy throws `unimplemented` synchronously from getDocs() and onSnapshot()
 *   - FP-7: query listeners deliver removed docs holding Bytes, GeoPoint, VectorValue, Timestamp, and DocumentReference
 */
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'bun:test';
import { Bytes, GeoPoint, Timestamp, vector, type FirestoreDataConverter } from 'pyric/firestore';
import { servedFirestoreContext, restoreSharedWorker } from '../oracle-captures/support.ts';

restoreSharedWorker();

function catchSyncError(fn: () => unknown): { code?: string; message?: string } | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error as { code?: string; message?: string };
  }
}

describe('served Firestore #1364 — FL-13, FL-14, FP-7', () => {
  it('FL-13: rejects cursor before orderBy, orderBy after cursor, and too many cursor values synchronously at query()', async () => {
    const { fs, db } = await servedFirestoreContext();
    const col = fs.collection(db, 'items');
    await fs.setDoc(fs.doc(col, 'a'), { a: 1, b: 2 });
    const snapA = await fs.getDoc(fs.doc(col, 'a'));

    for (const [name, constraint] of [
      ['startAt', fs.startAt(1)],
      ['startAfter', fs.startAfter(1)],
      ['endAt', fs.endAt(1)],
      ['endBefore', fs.endBefore(1)],
    ] as const) {
      const noOrderErr = catchSyncError(() => fs.query(col, constraint));
      expect(noOrderErr?.code).toBe('invalid-argument');
      expect(noOrderErr?.message).toContain(`Too many arguments provided to ${name}()`);

      const beforeOrderErr = catchSyncError(() => fs.query(col, constraint, fs.orderBy('a')));
      expect(beforeOrderErr?.code).toBe('invalid-argument');
      expect(beforeOrderErr?.message).toContain(`Too many arguments provided to ${name}()`);

      const ineqErr = catchSyncError(() => fs.query(col, fs.where('a', '>', 0), constraint));
      expect(ineqErr?.code).toBe('invalid-argument');
      expect(ineqErr?.message).toContain(`Too many arguments provided to ${name}()`);
    }

    const tooManyErr = catchSyncError(() => fs.query(col, fs.orderBy('a'), fs.startAt(1, 2)));
    expect(tooManyErr?.code).toBe('invalid-argument');
    expect(tooManyErr?.message).toContain('Too many arguments provided to startAt()');

    const emptyCursorErr = catchSyncError(() => fs.query(col, fs.startAt()));
    expect(emptyCursorErr?.code).toBe('invalid-argument');

    const afterStartVal = catchSyncError(() => fs.query(col, fs.orderBy('a'), fs.startAt(1), fs.orderBy('b')));
    expect(afterStartVal?.code).toBe('invalid-argument');
    expect(afterStartVal?.message).toBe(
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );

    const afterEndVal = catchSyncError(() => fs.query(col, fs.orderBy('a'), fs.endAt(1), fs.orderBy('b')));
    expect(afterEndVal?.code).toBe('invalid-argument');
    expect(afterEndVal?.message).toBe(
      'Invalid query. You must not call endAt() or endBefore() before calling orderBy().',
    );

    const afterStartSnap = catchSyncError(() => fs.query(col, fs.startAfter(snapA), fs.orderBy('a')));
    expect(afterStartSnap?.code).toBe('invalid-argument');
    expect(afterStartSnap?.message).toBe(
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );

    const afterEndSnap = catchSyncError(() => fs.query(col, fs.endBefore(snapA), fs.orderBy('a')));
    expect(afterEndSnap?.code).toBe('invalid-argument');
    expect(afterEndSnap?.message).toBe(
      'Invalid query. You must not call endAt() or endBefore() before calling orderBy().',
    );

    const chainedSnap = fs.query(col, fs.startAfter(snapA));
    const chainedSnapErr = catchSyncError(() => fs.query(chainedSnap, fs.orderBy('a')));
    expect(chainedSnapErr?.code).toBe('invalid-argument');
    expect(chainedSnapErr?.message).toBe(
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );
  });

  it('FL-14: throws unimplemented synchronously from getDocs() and onSnapshot() for limitToLast() without explicit orderBy()', async () => {
    const { fs, db } = await servedFirestoreContext();
    const col = fs.collection(db, 'items');
    await fs.setDoc(fs.doc(col, 'a'), { a: 1 });
    await fs.setDoc(fs.doc(col, 'b'), { a: 2 });

    const expectedMsg = 'limitToLast() queries require specifying at least one orderBy() clause';
    const noOrder = fs.query(col, fs.limitToLast(1));
    const ineqOnly = fs.query(col, fs.where('a', '>', 0), fs.limitToLast(1));
    const limitThenLast = fs.query(col, fs.limit(2), fs.limitToLast(1));

    for (const q of [noOrder, ineqOnly, limitThenLast]) {
      const readErr = catchSyncError(() => fs.getDocs(q));
      expect(readErr?.code).toBe('unimplemented');
      expect(readErr?.message).toBe(expectedMsg);

      let errorCallbackCalled = false;
      const listenErr = catchSyncError(() =>
        fs.onSnapshot(q, () => {}, () => {
          errorCallbackCalled = true;
        }),
      );
      expect(listenErr?.code).toBe('unimplemented');
      expect(listenErr?.message).toBe(expectedMsg);
      expect(errorCallbackCalled).toBe(false);
    }

    const overridden = fs.query(col, fs.limitToLast(1), fs.limit(1));
    expect((await fs.getDocs(overridden)).docs.map((d) => d.id)).toEqual(['a']);
  });

  it('FP-7: delivers removed changes with finalized Bytes, GeoPoint, VectorValue, Timestamp, and DocumentReference across default and metadata listeners', async () => {
    const { fs, db } = await servedFirestoreContext();
    await fs.setDoc(fs.doc(db, 'fp7/d1'), {
      active: true,
      raw: Bytes.fromUint8Array(new Uint8Array([4, 5, 6])),
      loc: new GeoPoint(51.5072, -0.1276),
      vec: vector([1, 2]),
      createdAt: Timestamp.fromMillis(1_700_000_000_000),
      target: fs.doc(db, 'refs/r1'),
    });

    interface TaggedModel {
      readonly tagged: boolean;
      readonly raw: unknown;
      readonly loc: unknown;
      readonly vec: unknown;
    }
    const converter: FirestoreDataConverter<TaggedModel> = {
      toFirestore: (model) => ({ active: true, raw: model.raw, loc: model.loc, vec: model.vec }),
      fromFirestore: (snap) => ({
        tagged: true,
        raw: snap.data().raw,
        loc: snap.data().loc,
        vec: snap.data().vec,
      }),
    };

    const defaultRemoved: Array<Record<string, unknown>> = [];
    const metaRemoved: Array<Record<string, unknown>> = [];
    const convRemoved: Array<TaggedModel> = [];
    let sameRemovedInstance = false;

    const q = fs.query(fs.collection(db, 'fp7'), fs.where('active', '==', true));
    const qConv = fs.query(fs.collection(db, 'fp7').withConverter(converter), fs.where('active', '==', true));

    const u1 = fs.onSnapshot(q, (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type === 'removed') defaultRemoved.push(change.doc.data());
      }
    });
    const u2 = fs.onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
      const plain = snap.docChanges().find((c) => c.type === 'removed');
      const withMeta = snap.docChanges({ includeMetadataChanges: true }).find((c) => c.type === 'removed');
      if (withMeta) {
        metaRemoved.push(withMeta.doc.data());
        sameRemovedInstance = plain?.doc === withMeta.doc;
      }
    });
    const u3 = fs.onSnapshot(qConv, { includeMetadataChanges: true }, (snap) => {
      for (const change of snap.docChanges({ includeMetadataChanges: true })) {
        if (change.type === 'removed') convRemoved.push(change.doc.data());
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    await fs.updateDoc(fs.doc(db, 'fp7/d1'), { active: false });
    await new Promise((resolve) => setTimeout(resolve, 40));

    u1();
    u2();
    u3();

    expect(defaultRemoved).toHaveLength(1);
    expect(metaRemoved).toHaveLength(1);
    expect(convRemoved).toHaveLength(1);
    expect(sameRemovedInstance).toBe(true);

    for (const removed of [...defaultRemoved, ...metaRemoved]) {
      expect(removed.raw).toBeInstanceOf(Bytes);
      expect(removed.loc).toBeInstanceOf(GeoPoint);
      expect(removed.createdAt).toBeInstanceOf(Timestamp);
      expect((removed.vec as { toArray?: () => number[] })?.toArray?.()).toEqual([1, 2]);
      expect((removed.target as { path?: string })?.path).toBe('refs/r1');
    }
    expect(convRemoved[0]?.tagged).toBe(true);
    expect(convRemoved[0]?.raw).toBeInstanceOf(Bytes);
    expect(convRemoved[0]?.loc).toBeInstanceOf(GeoPoint);
  });
});
