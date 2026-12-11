/**
 * Issue #1365 regression suite: Firestore listener metadata, `docChanges()`,
 * write-per-snapshot ordering, offline cache metadata, read-revoking local
 * echoes, terminal error callbacks, and async `onSnapshotsInSync`.
 *
 * Covers FL-18 (docChanges half), FL-20, FL-21, FL-22, FL-23, FL-24, FL-25,
 * FL-26, FW-17, FW-20, FP-6, FP-8, FP-16, and #1355.
 */
import { describe, expect, it } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import {
  collection,
  deleteDoc,
  disableNetwork,
  doc,
  enableNetwork,
  getDocs,
  getDocsFromCache,
  getFirestore,
  onSnapshot,
  onSnapshotsInSync,
  orderBy,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentChange,
  type QueryDocumentSnapshot,
} from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/firestore';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if true;
    }
  }
}`;

const DENY_ALL_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if false;
    }
  }
}`;

const OWNER_READ_OPEN_WRITE_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /docs/{id} {
      allow read: if request.auth != null && resource.data.owner == request.auth.uid;
      allow write: if request.auth != null;
    }
  }
}`;

const flush = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

function applyDocChanges(
  initialIds: readonly string[],
  changes: readonly DocumentChange<QueryDocumentSnapshot>[],
): string[] {
  const arr = [...initialIds];
  for (const change of changes) {
    if (change.type === 'removed') {
      expect(change.newIndex).toBe(-1);
      expect(arr[change.oldIndex]).toBe(change.doc.id);
      arr.splice(change.oldIndex, 1);
    } else if (change.type === 'added') {
      expect(change.oldIndex).toBe(-1);
      arr.splice(change.newIndex, 0, change.doc.id);
    } else if (change.type === 'modified') {
      expect(arr[change.oldIndex]).toBe(change.doc.id);
      arr.splice(change.oldIndex, 1);
      arr.splice(change.newIndex, 0, change.doc.id);
    }
  }
  return arr;
}

describe('#1365: Firestore listener metadata, docChanges and local echoes', () => {
  it('FL-18: docChanges({ includeMetadataChanges: true }) throws FirebaseError(invalid-argument) when metadata changes were not requested', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));
    await setDoc(doc(db, 'items/a'), { v: 1 });

    let caught: unknown;
    const unsub = onSnapshot(collection(db, 'items'), (snap) => {
      try {
        snap.docChanges({ includeMetadataChanges: true });
      } catch (err) {
        caught = err;
      }
    });
    await flush();
    unsub();

    expect(caught).toBeInstanceOf(FirebaseError);
    expect((caught as FirebaseError).code).toBe('invalid-argument');
    expect((caught as FirebaseError).message).toContain('includeMetadataChanges');
  });

  it('FL-22: computes sequential removal indices and orders changes removed -> added -> modified', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));

    await setDoc(doc(db, 'items/a'), { rank: 1 });
    await setDoc(doc(db, 'items/b'), { rank: 2 });
    await setDoc(doc(db, 'items/c'), { rank: 3 });

    const snapshots: Array<{ ids: string[]; changes: DocumentChange<QueryDocumentSnapshot>[] }> = [];
    const q = query(collection(db, 'items'), orderBy('rank'));
    const unsub = onSnapshot(q, (snap) => {
      snapshots.push({
        ids: snap.docs.map((d) => d.id),
        changes: snap.docChanges(),
      });
    });
    await flush();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.ids).toEqual(['a', 'b', 'c']);

    // Remove both a (index 0) and b (index 1 -> index 0 after removing a) in one batch.
    const batch1 = writeBatch(db);
    batch1.delete(doc(db, 'items/a'));
    batch1.delete(doc(db, 'items/b'));
    await batch1.commit();
    await flush();

    expect(snapshots).toHaveLength(2);
    const removalChanges = snapshots[1]!.changes;
    expect(removalChanges.map((c) => [c.type, c.doc.id, c.oldIndex, c.newIndex])).toEqual([
      ['removed', 'a', 0, -1],
      ['removed', 'b', 0, -1],
    ]);
    expect(applyDocChanges(snapshots[0]!.ids, removalChanges)).toEqual(snapshots[1]!.ids);

    // Seed [c(3), d(4), e(5)], then in one batch: remove d, modify c to rank 10 (moves to end), add f(2).
    await setDoc(doc(db, 'items/d'), { rank: 4 });
    await setDoc(doc(db, 'items/e'), { rank: 5 });
    await flush();
    const prevIds = snapshots.at(-1)!.ids;
    expect(prevIds).toEqual(['c', 'd', 'e']);

    const batch2 = writeBatch(db);
    batch2.delete(doc(db, 'items/d'));
    batch2.set(doc(db, 'items/c'), { rank: 10 });
    batch2.set(doc(db, 'items/f'), { rank: 2 });
    await batch2.commit();
    await flush();

    const mixedSnap = snapshots.at(-1)!;
    expect(mixedSnap.ids).toEqual(['f', 'e', 'c']);
    // Must be ordered removed -> added -> modified, and replay sequentially from prevIds to mixedSnap.ids.
    expect(mixedSnap.changes.map((c) => c.type)).toEqual(['removed', 'added', 'modified']);
    expect(applyDocChanges(prevIds, mixedSnap.changes)).toEqual(mixedSnap.ids);
    unsub();
  });

  it('FL-23: delivers one snapshot per write in call order without coalescing same-tick writes', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));
    const ref = doc(db, 'items/counter');
    await setDoc(ref, { v: 0 });

    const docDefaultValues: Array<{ v: number; pending: boolean }> = [];
    const docMetaValues: Array<{ v: number; pending: boolean }> = [];
    const queryValues: number[][] = [];

    const unsubDoc = onSnapshot(ref, (snap) => {
      docDefaultValues.push({ v: (snap.data() as { v: number }).v, pending: snap.metadata.hasPendingWrites });
    });
    const unsubDocMeta = onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
      docMetaValues.push({ v: (snap.data() as { v: number }).v, pending: snap.metadata.hasPendingWrites });
    });
    const unsubQuery = onSnapshot(collection(db, 'items'), (snap) => {
      queryValues.push(snap.docs.map((d) => (d.data() as { v: number }).v));
    });
    await flush();

    docDefaultValues.length = 0;
    docMetaValues.length = 0;
    queryValues.length = 0;

    // Two writes in the same tick without awaiting between them.
    const w1 = setDoc(ref, { v: 1 });
    const w2 = setDoc(ref, { v: 2 });
    await Promise.all([w1, w2]);
    await flush();

    expect(docDefaultValues).toEqual([
      { v: 1, pending: true },
      { v: 2, pending: true },
    ]);
    expect(queryValues).toEqual([[1], [2]]);
    // Metadata listener must see both echoes in order and never roll back to stale { v: 1, pending: false }.
    expect(docMetaValues[0]).toEqual({ v: 1, pending: true });
    expect(docMetaValues[1]).toEqual({ v: 2, pending: true });
    expect(docMetaValues.at(-1)).toEqual({ v: 2, pending: false });
    expect(docMetaValues.some((e) => e.v === 1 && e.pending === false)).toBe(false);

    unsubDoc();
    unsubDocMeta();
    unsubQuery();
  });

  it('FL-24: scopes query hasPendingWrites to docs in the query across getDocs, getDocsFromCache, and onSnapshot', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));

    await setDoc(doc(db, 'items/a'), { active: true });
    await setDoc(doc(db, 'other/x'), { v: 1 });

    // 1. Offline pending write on an unrelated collection must not mark getDocs('items') pending.
    await disableNetwork(db);
    const pendingOther = setDoc(doc(db, 'other/x'), { v: 2 });
    const itemsSnap = await getDocs(collection(db, 'items'));
    expect(itemsSnap.metadata.hasPendingWrites).toBe(false);
    const cachedItemsSnap = await getDocsFromCache(collection(db, 'items'));
    expect(cachedItemsSnap.metadata.hasPendingWrites).toBe(false);

    await enableNetwork(db);
    await pendingOther;

    // 2. Filtered onSnapshot with includeMetadataChanges: writing a non-matching doc must not fire pending.
    const activeEvents: Array<{ size: number; pending: boolean }> = [];
    const activeQ = query(collection(db, 'items'), where('active', '==', true));
    const unsub = onSnapshot(activeQ, { includeMetadataChanges: true }, (snap) => {
      activeEvents.push({ size: snap.size, pending: snap.metadata.hasPendingWrites });
    });
    await flush();
    activeEvents.length = 0;

    await setDoc(doc(db, 'items/b'), { active: false });
    await flush();
    expect(activeEvents).toEqual([]);

    // 3. Deleting the only matching doc leaves no mutated doc in the query -> hasPendingWrites is false.
    await deleteDoc(doc(db, 'items/a'));
    await flush();
    expect(activeEvents.length).toBeGreaterThanOrEqual(1);
    expect(activeEvents[0]).toEqual({ size: 0, pending: false });
    unsub();
  });

  it('FL-25: a filtered query listener attached while offline reports fromCache: true', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox);
    await setDoc(doc(db, 'items/a'), { tag: 'x' });
    await setDoc(doc(db, 'items/b'), { tag: 'y' });

    await disableNetwork(db);

    const events: Array<{ ids: string[]; fromCache: boolean }> = [];
    const unsub = onSnapshot(query(collection(db, 'items'), where('tag', '==', 'x')), (snap) => {
      events.push({ ids: snap.docs.map((d) => d.id), fromCache: snap.metadata.fromCache });
    });
    await flush();

    expect(events).toEqual([{ ids: ['a'], fromCache: true }]);
    unsub();
    await enableNetwork(db);
  });

  it('FL-26: local write that revokes the listener read delivers local echo before permission-denied, while remote revocation does not leak data', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OWNER_READ_OPEN_WRITE_RULES);
    const aliceDb = getFirestore(sandbox.withAuth({ uid: 'alice' }));
    const bobDb = getFirestore(sandbox.withAuth({ uid: 'bob' }));

    // Case A: local write by alice revokes alice's own read -> local echo first, then permission-denied.
    const localRef = doc(aliceDb, 'docs/local-revoke');
    await setDoc(localRef, { owner: 'alice', v: 1 });
    const localLog: Array<{ kind: string; owner?: string; pending?: boolean; code?: string }> = [];
    const unsubLocal = onSnapshot(
      localRef,
      (snap) => {
        const d = snap.data() as { owner: string } | undefined;
        localLog.push({ kind: 'snap', owner: d?.owner, pending: snap.metadata.hasPendingWrites });
      },
      (err) => {
        localLog.push({ kind: 'error', code: (err as FirebaseError).code });
      },
    );
    await flush();
    expect(localLog).toEqual([{ kind: 'snap', owner: 'alice', pending: false }]);

    await updateDoc(localRef, { owner: 'bob' });
    await flush();
    expect(localLog).toEqual([
      { kind: 'snap', owner: 'alice', pending: false },
      { kind: 'snap', owner: 'bob', pending: true },
      { kind: 'error', code: 'permission-denied' },
    ]);
    unsubLocal();

    // Case B: remote write by bob revokes alice's read -> NO echo of bob's data, direct permission-denied.
    const remoteRef = doc(aliceDb, 'docs/remote-revoke');
    await setDoc(remoteRef, { owner: 'alice', v: 1 });
    const remoteLog: Array<{ kind: string; owner?: string; code?: string }> = [];
    const unsubRemote = onSnapshot(
      remoteRef,
      (snap) => {
        const d = snap.data() as { owner: string } | undefined;
        remoteLog.push({ kind: 'snap', owner: d?.owner });
      },
      (err) => {
        remoteLog.push({ kind: 'error', code: (err as FirebaseError).code });
      },
    );
    await flush();
    expect(remoteLog).toEqual([{ kind: 'snap', owner: 'alice' }]);

    await updateDoc(doc(bobDb, 'docs/remote-revoke'), { owner: 'bob' });
    await flush();
    expect(remoteLog).toEqual([
      { kind: 'snap', owner: 'alice' },
      { kind: 'error', code: 'permission-denied' },
    ]);
    unsubRemote();
  });

  it('FW-20: offline pending write fires once (not twice) even with includeMetadataChanges in the same tick', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));
    const ref = doc(db, 'offline/once');

    await disableNetwork(db);

    const events: Array<{ exists: boolean; v?: number; pending: boolean; fromCache: boolean }> = [];
    const unsub = onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
      events.push({
        exists: snap.exists(),
        v: (snap.data() as { v?: number } | undefined)?.v,
        pending: snap.metadata.hasPendingWrites,
        fromCache: snap.metadata.fromCache,
      });
    });
    const writePromise = setDoc(ref, { v: 7 });
    await flush();

    // Must not fire the identical { exists: true, v: 7, pending: true, fromCache: true } event twice.
    const pendingFires = events.filter((e) => e.exists && e.v === 7 && e.pending && e.fromCache);
    expect(pendingFires).toHaveLength(1);

    await enableNetwork(db);
    await writePromise;
    await flush();
    unsub();
  });

  it('FP-6: listener stops permanently after its error callback and does not revive on rules reload', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, DENY_ALL_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));
    const ref = doc(db, 'items/secret');

    const snaps: unknown[] = [];
    const errors: string[] = [];
    const unsub = onSnapshot(
      ref,
      (snap) => snaps.push(snap.data()),
      (err) => errors.push((err as FirebaseError).code),
    );
    await flush();
    expect(snaps).toEqual([]);
    expect(errors).toEqual(['permission-denied']);

    // Deploying permissive rules and writing must NOT revive the errored listener.
    setRules(sandbox, OPEN_RULES);
    await setDoc(ref, { v: 1 });
    await flush();
    expect(snaps).toEqual([]);
    expect(errors).toEqual(['permission-denied']);
    unsub();
  });

  it('FP-8: one-shot getDocs and getDocsFromCache expose docChanges() with added entries', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));

    const coldCacheSnap = await getDocsFromCache(collection(db, 'empty'));
    expect(typeof coldCacheSnap.docChanges).toBe('function');
    expect(coldCacheSnap.docChanges()).toEqual([]);
    expect(coldCacheSnap.docChanges({ includeMetadataChanges: true })).toEqual([]);

    await setDoc(doc(db, 'items/a'), { v: 1 });
    await setDoc(doc(db, 'items/b'), { v: 2 });

    const snap = await getDocs(collection(db, 'items'));
    expect(typeof snap.docChanges).toBe('function');
    expect(snap.docChanges().map((c) => [c.type, c.doc.id, c.oldIndex, c.newIndex])).toEqual([
      ['added', 'a', -1, 0],
      ['added', 'b', -1, 1],
    ]);
    expect(snap.docChanges({ includeMetadataChanges: true }).map((c) => c.doc.id)).toEqual(['a', 'b']);
  });

  it('FP-16: onSnapshotsInSync invokes its callback asynchronously and honors immediate unsubscribe', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));

    const calls: string[] = [];
    const unsub = onSnapshotsInSync(db, () => calls.push('sync'));
    // Must NOT have fired synchronously during registration.
    expect(calls).toEqual([]);
    await flush();
    expect(calls).toEqual(['sync']);
    unsub();

    // Immediate unsubscribe before microtask drain suppresses the initial fire.
    let cancelledCalls = 0;
    const unsubImmediate = onSnapshotsInSync(db, () => {
      cancelledCalls += 1;
    });
    unsubImmediate();
    await flush();
    expect(cancelledCalls).toBe(0);
  });
});
