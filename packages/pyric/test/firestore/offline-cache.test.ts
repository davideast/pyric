/**
 * Regression suite for #1369 (in-page plane):
 * - FW-11: `ignoreUndefinedProperties` across setDoc/merge/addDoc/updateDoc/batch/tx
 * - FW-16: offline `getDoc`/`getDocs`/`getDocFromServer`/`getDocsFromServer`/`getDocFromCache`/`getDocsFromCache`
 * - FW-18: `clearIndexedDbPersistence`, `terminate`, and ref/query construction after `terminate`
 * - RT-8: RTDB `goOffline()` / `goOnline()` queueing and two-client isolation
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { deleteApp, getApps, initializeApp, FirebaseError } from 'pyric/app';
import { resetAppRegistryForTests } from 'pyric/app/internal';
import {
  addDoc,
  clearIndexedDbPersistence,
  collection,
  collectionGroup,
  deleteDoc,
  disableNetwork,
  doc,
  enableNetwork,
  getAggregateFromServer,
  getCountFromServer,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  getFirestore,
  initializeFirestore,
  limit,
  onSnapshot,
  onSnapshotsInSync,
  orderBy,
  query,
  queryEqual,
  refEqual,
  runTransaction,
  setDoc,
  snapshotEqual,
  terminate,
  updateDoc,
  waitForPendingWrites,
  where,
  writeBatch,
  count,
} from 'pyric/firestore';
import {
  get as rtdbGet,
  getDatabase,
  goOffline,
  goOnline,
  onChildAdded,
  onValue,
  push as rtdbPush,
  ref as rtdbRef,
  remove as rtdbRemove,
  runTransaction as rtdbRunTransaction,
  sandbox as rtdbSandbox,
  set as rtdbSet,
  update as rtdbUpdate,
} from 'pyric/database';
import { initializeSandbox } from 'pyric/sandbox';
import { setRules } from 'pyric/sandbox/firestore';

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

beforeEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)));
  await resetAppRegistryForTests();
});

afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)));
  await resetAppRegistryForTests();
});

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function caughtCode(fn: () => unknown): Promise<{ threw: boolean; sync: boolean; code: string | null; message?: string }> {
  try {
    const res = fn();
    if (res !== null && typeof res === 'object' && 'then' in res && typeof (res as Promise<unknown>).then === 'function') {
      try {
        await (res as Promise<unknown>);
        return { threw: false, sync: false, code: null };
      } catch (err) {
        const code = err instanceof FirebaseError ? err.code : ((err as { code?: string })?.code ?? null);
        return { threw: true, sync: false, code, message: (err as Error)?.message };
      }
    }
    return { threw: false, sync: false, code: null };
  } catch (err) {
    const code = err instanceof FirebaseError ? err.code : ((err as { code?: string })?.code ?? null);
    return { threw: true, sync: true, code, message: (err as Error)?.message };
  }
}

describe('#1369 in-page FW-11: ignoreUndefinedProperties', () => {
  it('strips undefined across setDoc, merge, addDoc, updateDoc, writeBatch, runTransaction, and offline writes', async () => {
    const app = initializeApp({ projectId: 'demo-1369-fw11' }, 'app-1369-fw11');
    const db = initializeFirestore(app, { ignoreUndefinedProperties: true });

    const r1 = doc(db, 'u/1');
    await setDoc(r1, { a: 1, b: undefined, nested: { x: undefined, y: 2 }, emptyNested: { x: undefined } });
    expect((await getDoc(r1)).data()).toEqual({ a: 1, nested: { y: 2 }, emptyNested: {} });

    const r2 = doc(db, 'u/2');
    await setDoc(r2, { a: 1, nested: { keep: true } });
    await setDoc(r2, { nested: { x: undefined }, top: undefined }, { merge: true });
    expect((await getDoc(r2)).data()).toEqual({ a: 1, nested: { keep: true } });

    const r3 = doc(db, 'u/3');
    await setDoc(r3, { arr: [1, undefined, 2] });
    expect((await getDoc(r3)).data()).toEqual({ arr: [1, null, 2] });

    const r4 = doc(db, 'u/4');
    await setDoc(r4, { a: 1 });
    await updateDoc(r4, { a: undefined });
    await updateDoc(r4, 'a', undefined);
    await updateDoc(r4, { b: 2, c: undefined });
    expect((await getDoc(r4)).data()).toEqual({ a: 1, b: 2 });

    const added = await addDoc(collection(db, 'u'), { ok: true, drop: undefined });
    expect((await getDoc(added)).data()).toEqual({ ok: true });

    const r5 = doc(db, 'u/5');
    const batch = writeBatch(db);
    batch.set(r5, { k: 'v', u: undefined, m: { x: undefined } });
    await batch.commit();
    expect((await getDoc(r5)).data()).toEqual({ k: 'v', m: {} });

    const r6 = doc(db, 'u/6');
    await runTransaction(db, async (tx) => {
      tx.set(r6, { txOk: true, ignored: undefined });
    });
    expect((await getDoc(r6)).data()).toEqual({ txOk: true });

    // Offline staged write with ignoreUndefinedProperties
    await disableNetwork(db);
    const r7 = doc(db, 'u/7');
    const pending = setDoc(r7, { offline: true, u: undefined });
    expect((await getDoc(r7)).data()).toEqual({ offline: true });
    await enableNetwork(db);
    await pending;
    expect((await getDoc(r7)).data()).toEqual({ offline: true });

    await terminate(db);
  });
});

describe('#1369 in-page FW-16: offline cache misses, server reads, and isolated cache queries', () => {
  it('rejects cold offline getDoc and offline getDocFromServer/getDocsFromServer with unavailable', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    try {
      const seeder = getFirestore(sandbox.withAuth({ uid: 'seeder' }));
      await setDoc(doc(seeder, 'items/serverOnly'), { v: 'server', tag: 'a' });
      await setDoc(doc(seeder, 'other/o1'), { v: 'otherServer' });

      const db = getFirestore(sandbox.withAuth({ uid: 'client1' }));
      await disableNetwork(db);

      // Cold doc: offline getDoc, getDocFromServer, and getDocFromCache all reject unavailable
      // without leaking the server doc or poisoning the local cache.
      const coldGet = await caughtCode(() => getDoc(doc(db, 'items/serverOnly')));
      expect(coldGet).toMatchObject({ threw: true, code: 'unavailable' });

      const coldFromServer = await caughtCode(() => getDocFromServer(doc(db, 'items/serverOnly')));
      expect(coldFromServer).toMatchObject({ threw: true, code: 'unavailable' });

      const coldFromCache = await caughtCode(() => getDocFromCache(doc(db, 'items/serverOnly')));
      expect(coldFromCache).toMatchObject({ threw: true, code: 'unavailable' });

      // Cold collection: offline getDocs and getDocsFromCache return empty; getDocsFromServer rejects unavailable.
      const coldDocs = await getDocs(collection(db, 'items'));
      expect(coldDocs.size).toBe(0);
      expect(coldDocs.empty).toBe(true);
      expect(coldDocs.metadata.fromCache).toBe(true);
      expect(coldDocs.metadata.hasPendingWrites).toBe(false);

      const coldDocsFromServer = await caughtCode(() => getDocsFromServer(collection(db, 'items')));
      expect(coldDocsFromServer).toMatchObject({ threw: true, code: 'unavailable' });

      const coldDocsFromCache = await getDocsFromCache(collection(db, 'items'));
      expect(coldDocsFromCache.size).toBe(0);
      expect(coldDocsFromCache.metadata.fromCache).toBe(true);

      // Stage offline writes on items/warm1 and items/warm2
      const p1 = setDoc(doc(db, 'items/warm1'), { v: 'local1', tag: 'x', n: 1 });
      const p2 = setDoc(doc(db, 'items/warm2'), { v: 'local2', tag: 'y', n: 2 });

      // Warm doc: getDoc & getDocFromCache resolve locally; getDocFromServer STILL rejects unavailable!
      const warmSnap = await getDoc(doc(db, 'items/warm1'));
      expect(warmSnap.exists()).toBe(true);
      expect(warmSnap.data()).toEqual({ v: 'local1', tag: 'x', n: 1 });
      expect(warmSnap.metadata.fromCache).toBe(true);
      expect(warmSnap.metadata.hasPendingWrites).toBe(true);

      const warmFromServer = await caughtCode(() => getDocFromServer(doc(db, 'items/warm1')));
      expect(warmFromServer).toMatchObject({ threw: true, code: 'unavailable' });

      // Warm collection & filtered query: only local/cached docs are visible (never serverOnly!)
      const warmDocs = await getDocs(collection(db, 'items'));
      expect(warmDocs.docs.map((d) => d.id)).toEqual(['warm1', 'warm2']);
      expect(warmDocs.metadata.fromCache).toBe(true);
      expect(warmDocs.metadata.hasPendingWrites).toBe(true);

      const filteredOffline = await getDocs(
        query(collection(db, 'items'), where('tag', '==', 'x'), orderBy('n', 'asc'), limit(5)),
      );
      expect(filteredOffline.docs.map((d) => d.id)).toEqual(['warm1']);
      expect(filteredOffline.metadata.fromCache).toBe(true);

      const warmDocsFromServer = await caughtCode(() => getDocsFromServer(collection(db, 'items')));
      expect(warmDocsFromServer).toMatchObject({ threw: true, code: 'unavailable' });

      // Another cold collection MUST still return empty even though `items` has cached docs!
      const otherOffline = await getDocs(collection(db, 'other'));
      expect(otherOffline.size).toBe(0);
      expect(otherOffline.metadata.fromCache).toBe(true);

      const otherFromCache = await getDocsFromCache(collection(db, 'other'));
      expect(otherFromCache.size).toBe(0);
      expect(otherFromCache.metadata.fromCache).toBe(true);

      // Offline delete: getDoc rejects unavailable, getDocFromCache resolves exists() === false
      const pDel = deleteDoc(doc(db, 'items/warm1'));
      const deletedGet = await caughtCode(() => getDoc(doc(db, 'items/warm1')));
      expect(deletedGet).toMatchObject({ threw: true, code: 'unavailable' });

      const deletedFromCache = await getDocFromCache(doc(db, 'items/warm1'));
      expect(deletedFromCache.exists()).toBe(false);
      expect(deletedFromCache.metadata.fromCache).toBe(true);
      expect(deletedFromCache.metadata.hasPendingWrites).toBe(false);

      // Reconnect: writes flush and server docs become readable
      await enableNetwork(db);
      await Promise.all([p1, p2, pDel]);
      expect(await caughtCode(() => getDocFromCache(doc(db, 'items/warm1')))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });
      expect((await getDocFromServer(doc(db, 'items/serverOnly'))).data()).toEqual({ v: 'server', tag: 'a' });
      expect((await getDocsFromServer(collection(db, 'items'))).docs.map((d) => d.id)).toEqual(['serverOnly', 'warm2']);
    } finally {
      await sandbox.dispose();
    }
  });

  it('keeps online getDocFromCache and getDocsFromCache isolated from uncached server writes', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    try {
      const seeder = getFirestore(sandbox.withAuth({ uid: 'seeder' }));
      const db = getFirestore(sandbox.withAuth({ uid: 'reader' }));

      await setDoc(doc(seeder, 'books/b1'), { title: 'v1' });
      await setDoc(doc(seeder, 'books/b2'), { title: 'server-only' });
      await setDoc(doc(seeder, 'movies/m1'), { title: 'movie-server-only' });

      // Client warms only books/b1
      expect((await getDoc(doc(db, 'books/b1'))).data()).toEqual({ title: 'v1' });

      // Another client mutates books/b1 on server without reader fetching it again
      await setDoc(doc(seeder, 'books/b1'), { title: 'v2-from-other-client' });

      // Reader's getDocFromCache returns its cached copy (v1), not the uncached server write
      const cachedB1 = await getDocFromCache(doc(db, 'books/b1'));
      expect(cachedB1.data()).toEqual({ title: 'v1' });
      expect(cachedB1.metadata.fromCache).toBe(true);

      // Reader's getDocsFromCache on books returns only b1 (not uncached b2), and on movies returns empty
      const cachedBooks = await getDocsFromCache(collection(db, 'books'));
      expect(cachedBooks.docs.map((d) => d.id)).toEqual(['b1']);
      expect(cachedBooks.docs[0]?.data()).toEqual({ title: 'v1' });

      const cachedMovies = await getDocsFromCache(collection(db, 'movies'));
      expect(cachedMovies.size).toBe(0);
    } finally {
      await sandbox.dispose();
    }
  });
});

describe('#1369 in-page FW-18: clearIndexedDbPersistence and post-terminate reference construction', () => {
  it('allows doc/collection/collectionGroup/query/equality after terminate while rejecting operations', async () => {
    const sandbox = initializeSandbox();
    setRules(sandbox, OPEN_RULES);
    try {
      const db = getFirestore(sandbox.withAuth({ uid: 'alice' }));

      // Building refs does not start the instance; clearIndexedDbPersistence succeeds before start.
      const preRef = doc(db, 'notes/n1');
      const preColl = collection(db, 'notes');
      const preQuery = query(preColl, where('x', '==', 1));
      await expect(clearIndexedDbPersistence(db)).resolves.toBeUndefined();

      // Start the instance -> clearIndexedDbPersistence throws sync failed-precondition.
      await setDoc(preRef, { x: 1 });
      const preSnap = await getDoc(preRef);
      const runningClear = await caughtCode(() => clearIndexedDbPersistence(db));
      expect(runningClear).toMatchObject({ threw: true, sync: true, code: 'failed-precondition' });

      // Terminate -> ref/query constructors & equality helpers MUST succeed!
      await terminate(db);

      const postRef = doc(db, 'notes/n1');
      const postColl = collection(db, 'notes');
      const postGroup = collectionGroup(db, 'notes');
      const postQuery = query(postColl, where('x', '==', 1));
      const postConverter = {
        toFirestore: (v: { x: number }) => v,
        fromFirestore: (s: { data(): unknown }) => s.data() as { x: number },
      };
      const postConverted = postRef.withConverter(postConverter);
      const postCollConverted = postColl.withConverter(postConverter);
      const postQueryConverted = postQuery.withConverter(postConverter);
      const postSubcollParent = collection(db, 'notes/n1/sub').parent;

      expect(postRef.path).toBe('notes/n1');
      expect(postColl.path).toBe('notes');
      expect(postConverted.path).toBe('notes/n1');
      expect(postCollConverted.path).toBe('notes');
      expect(postQueryConverted.converter).toBe(postConverter);
      expect(postSubcollParent?.path).toBe('notes/n1');
      expect(refEqual(preRef, postRef)).toBe(true);
      expect(queryEqual(preQuery, postQuery)).toBe(true);
      expect(snapshotEqual(preSnap, preSnap)).toBe(true);

      // Operations on post-terminate refs and db must fail with failed-precondition.
      for (const op of [
        () => getDoc(postRef),
        () => getDocs(postQuery),
        () => getDocFromServer(postRef),
        () => getDocsFromServer(postGroup),
        () => getDocFromCache(postRef),
        () => getDocsFromCache(postColl),
        () => getCountFromServer(postColl),
        () => getAggregateFromServer(postColl, { n: count() }),
        () => setDoc(postRef, { x: 2 }),
        () => updateDoc(postRef, { x: 2 }),
        () => deleteDoc(postRef),
        () => addDoc(postColl, { x: 2 }),
        () => writeBatch(db),
        () => runTransaction(db, async () => 1),
        () => onSnapshot(postRef, () => {}),
        () => onSnapshotsInSync(db, () => {}),
        () => disableNetwork(db),
        () => enableNetwork(db),
        () => waitForPendingWrites(db),
      ]) {
        const res = await caughtCode(op);
        expect(res).toMatchObject({ threw: true, code: 'failed-precondition' });
      }

      // clearIndexedDbPersistence succeeds repeatedly after terminate (and terminate is idempotent).
      await expect(clearIndexedDbPersistence(db)).resolves.toBeUndefined();
      await expect(clearIndexedDbPersistence(db)).resolves.toBeUndefined();
      await expect(terminate(db)).resolves.toBeUndefined();
    } finally {
      await sandbox.dispose();
    }
  });

  it('permits clearIndexedDbPersistence after cold terminate and after deleteApp', async () => {
    const app1 = initializeApp({ projectId: 'demo-1369-coldterm' }, 'app-1369-coldterm');
    const db1 = getFirestore(app1);
    await terminate(db1);
    expect(doc(db1, 'notes/after-cold').path).toBe('notes/after-cold');
    await expect(clearIndexedDbPersistence(db1)).resolves.toBeUndefined();
    await deleteApp(app1);

    const app2 = initializeApp({ projectId: 'demo-1369-coldterm' }, 'app-1369-delapp');
    const db2 = getFirestore(app2);
    await setDoc(doc(db2, 'notes/a'), { ok: true });
    await deleteApp(app2);
    expect(doc(db2, 'notes/after-del').path).toBe('notes/after-del');
    await expect(clearIndexedDbPersistence(db2)).resolves.toBeUndefined();
  });
});

describe('#1369 in-page RT-8: RTDB goOffline queueing and two-client isolation', () => {
  it('holds writes, transactions, and cold get() while isolating listeners across two clients', async () => {
    const sandbox = initializeSandbox();
    try {
      const writer = getDatabase(sandbox.withAuth({ uid: 'writer' }));
      const observer = getDatabase(sandbox.withAuth({ uid: 'observer' }));
      rtdbSandbox.setDefaultPolicy(writer, 'allow');

      await rtdbSet(rtdbRef(observer, 'room/seeded'), { v: 0 });
      await rtdbSet(rtdbRef(observer, 'room/counter'), 10);

      const writerEvents: unknown[] = [];
      const childAddedKeys: string[] = [];
      const stopVal = onValue(rtdbRef(writer, 'room/remote'), (snap) => {
        writerEvents.push(snap.val());
      });
      const stopChild = onChildAdded(rtdbRef(writer, 'room/list'), (snap) => {
        if (snap.key !== null) childAddedKeys.push(snap.key);
      });
      await waitUntil(() => writerEvents.length > 0, 'initial writer onValue');
      writerEvents.length = 0;

      goOffline(writer);

      let setSettled = false;
      const pSet = rtdbSet(rtdbRef(writer, 'room/offline'), { v: 1 }).then(() => { setSettled = true; });
      let updSettled = false;
      const pUpd = rtdbUpdate(rtdbRef(writer, 'room/offline'), { extra: true }).then(() => { updSettled = true; });
      let remSettled = false;
      const pRem = rtdbRemove(rtdbRef(writer, 'room/toDelete')).then(() => { remSettled = true; });
      let pushSettled = false;
      const pushed = rtdbPush(rtdbRef(writer, 'room/list'), { n: 1 });
      const pPush = pushed.then(() => { pushSettled = true; });
      let txSettled = false;
      const pTx = rtdbRunTransaction(rtdbRef(writer, 'room/counter'), (cur) => ((cur as number | null) ?? 0) + 5)
        .then((res) => { txSettled = true; return res; });
      let coldGetSettled = false;
      const pColdGet = rtdbGet(rtdbRef(writer, 'room/seeded')).then((snap) => { coldGetSettled = true; return snap; });

      // Observer writes while writer is offline -> writer's listener must NOT see it yet
      await rtdbSet(rtdbRef(observer, 'room/remote'), { from: 'observer' });
      await new Promise((r) => setTimeout(r, 20));

      expect(setSettled).toBe(false);
      expect(updSettled).toBe(false);
      expect(remSettled).toBe(false);
      expect(pushSettled).toBe(false);
      expect(txSettled).toBe(false);
      expect(coldGetSettled).toBe(false);
      expect(writerEvents).toEqual([]);
      // Observer must NOT see writer's offline write
      expect((await rtdbGet(rtdbRef(observer, 'room/offline'))).val()).toBeNull();
      // Writer's local covering get() sees its own staged write
      expect((await rtdbGet(rtdbRef(writer, 'room/offline'))).val()).toEqual({ v: 1, extra: true });

      goOnline(writer);
      const [, , , , txRes, coldSnap] = await Promise.all([pSet, pUpd, pRem, pPush, pTx, pColdGet]);
      await waitUntil(
        () => writerEvents.length > 0 && childAddedKeys.includes(pushed.key!),
        'reconnected RTDB events',
      );

      expect(txRes.committed).toBe(true);
      expect(txRes.snapshot.val()).toBe(15);
      expect(coldSnap.val()).toEqual({ v: 0 });
      expect((await rtdbGet(rtdbRef(observer, 'room/offline'))).val()).toEqual({ v: 1, extra: true });
      expect(writerEvents.at(-1)).toEqual({ from: 'observer' });
      expect(childAddedKeys).toContain(pushed.key!);

      stopVal();
      stopChild();
    } finally {
      await sandbox.dispose();
    }
  });
});
