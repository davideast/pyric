/**
 * Regression suite for #1369 across served SharedWorker and Node-hosted WebSocket planes:
 * - FW-11: `ignoreUndefinedProperties` through served `initializeFirestore`
 * - FW-16: offline cold `getDoc` / `getDocs` / `getDocFromServer` / `getDocsFromServer` / `getDocsFromCache`
 * - FW-18: `clearIndexedDbPersistence`, `terminate`, and post-terminate ref/query construction
 * - FP-9: two-client offline write isolation + listener suspension/resumption
 * - RT-8: RTDB `goOffline()` / `goOnline()` queueing and two-client isolation
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { deleteApp, getApps, initializeApp, FirebaseError } from 'pyric/app';
import { resetAppRegistryForTests } from 'pyric/app/internal';
import { setRules } from 'pyric/sandbox/firestore';
import * as client from '../../../src/serve/worker/index.js';
import { readDocumentAs, readQueryAs } from '../../../src/serve/worker/client/firestore-reads.js';
import { withDatabaseId } from '../../../src/serve/worker/client/firestore-database.js';
import { hostedFirestoreContext } from './oracle-captures/hosted-firestore-support.ts';
import {
  hostedRtdbContext,
  loadServedFirestoreSurface,
  restoreSharedWorker,
  servedFirestoreContext,
  servedRtdbContext,
  type ServedRtdbAdminContext,
} from './oracle-captures/support.ts';
import { connectClientToHost, makeHostCtx, sleep, until } from './integration-support.ts';
import type { FirestoreScenarioContext } from '../../../../conformance/src/capture/sdk-scenarios/scenario-types.ts';

restoreSharedWorker();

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

async function caughtCode(fn: () => unknown): Promise<{ threw: boolean; sync: boolean; code: string | null }> {
  try {
    const res = fn();
    if (res !== null && typeof res === 'object' && 'then' in res && typeof (res as Promise<unknown>).then === 'function') {
      try {
        await (res as Promise<unknown>);
        return { threw: false, sync: false, code: null };
      } catch (err) {
        const code = err instanceof FirebaseError ? err.code : ((err as { code?: string })?.code ?? null);
        return { threw: true, sync: false, code };
      }
    }
    return { threw: false, sync: false, code: null };
  } catch (err) {
    const code = err instanceof FirebaseError ? err.code : ((err as { code?: string })?.code ?? null);
    return { threw: true, sync: true, code };
  }
}

const FIRESTORE_PLANES: ReadonlyArray<[string, () => Promise<FirestoreScenarioContext>]> = [
  ['SharedWorker client+host', () => servedFirestoreContext()],
  ['Node host loopback WebSocket', () => hostedFirestoreContext()],
];

for (const [planeName, openPlane] of FIRESTORE_PLANES) {
  describe(`#1369 served Firestore offline, cache, and terminate (${planeName})`, () => {
    it('FW-16 & FP-9: rejects offline cold getDoc and server reads, isolates offline queries and two clients', async () => {
      const ctx = await openPlane();
      try {
      const { fs } = ctx;
      const client1 = ctx.db;
      const client2 = (await ctx.newClient('second-page')).db;

      // Client 2 seeds documents that client 1 has never read.
      await fs.setDoc(fs.doc(client2, `${ctx.base}/items/serverOnly`), { v: 'server', tag: 'a', n: 10 });
      await fs.setDoc(fs.doc(client2, `${ctx.base}/other/o1`), { v: 'otherServer' });

      // Client 1 disables network.
      await fs.disableNetwork(client1);

      // Cold doc offline reads must reject unavailable and never leak serverOnly or poison cache.
      expect(await caughtCode(() => fs.getDoc(fs.doc(client1, `${ctx.base}/items/serverOnly`)))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });
      expect(await caughtCode(() => fs.getDocFromServer(fs.doc(client1, `${ctx.base}/items/serverOnly`)))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });
      expect(await caughtCode(() => fs.getDocFromCache(fs.doc(client1, `${ctx.base}/items/serverOnly`)))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });

      // Cold collection offline getDocs returns empty; getDocsFromServer rejects unavailable.
      const coldDocs = await fs.getDocs(fs.collection(client1, `${ctx.base}/items`));
      expect(coldDocs.size).toBe(0);
      expect(coldDocs.empty).toBe(true);
      expect(coldDocs.metadata.fromCache).toBe(true);
      expect(coldDocs.metadata.hasPendingWrites).toBe(false);

      expect(await caughtCode(() => fs.getDocsFromServer(fs.collection(client1, `${ctx.base}/items`)))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });

      // Stage offline writes on client 1; verify client 2 does NOT see them.
      const localEvents: Array<{ exists: boolean; fromCache: boolean; pending: boolean; v?: unknown }> = [];
      const stopLocal = fs.onSnapshot(
        fs.doc(client1, `${ctx.base}/items/local1`),
        { includeMetadataChanges: true },
        (snap) => {
          localEvents.push({
            exists: snap.exists(),
            fromCache: snap.metadata.fromCache,
            pending: snap.metadata.hasPendingWrites,
            v: snap.data()?.v,
          });
        },
      );
      await until(() => localEvents.length > 0, 'initial offline local snapshot');

      let w1Settled = false;
      const p1 = fs.setDoc(fs.doc(client1, `${ctx.base}/items/local1`), { v: 'from-c1', tag: 'x', n: 1 }).then(() => {
        w1Settled = true;
      });
      const p2 = fs.setDoc(fs.doc(client1, `${ctx.base}/items/local2`), { v: 'from-c1-b', tag: 'y', n: 2 });
      await until(() => localEvents.at(-1)?.exists === true, 'pending local1 snapshot');
      await sleep(25);

      expect(w1Settled).toBe(false);
      // Client 2 must NOT see client 1's offline write.
      expect((await fs.getDoc(fs.doc(client2, `${ctx.base}/items/local1`))).exists()).toBe(false);

      // Client 1's local snapshot & getDoc see pending local data; getDocFromServer rejects unavailable!
      expect(localEvents.at(-1)).toEqual({
        exists: true,
        fromCache: true,
        pending: true,
        v: 'from-c1',
      });
      const localSnap = await fs.getDoc(fs.doc(client1, `${ctx.base}/items/local1`));
      expect(localSnap.data()).toEqual({ v: 'from-c1', tag: 'x', n: 1 });
      expect(localSnap.metadata.fromCache).toBe(true);
      expect(localSnap.metadata.hasPendingWrites).toBe(true);

      expect(await caughtCode(() => fs.getDocFromServer(fs.doc(client1, `${ctx.base}/items/local1`)))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });

      // Offline getDocs & filtered getDocsFromCache see ONLY client 1's staged/cached docs (not serverOnly!).
      const offlineCol = await fs.getDocs(fs.collection(client1, `${ctx.base}/items`));
      expect(offlineCol.docs.map((d) => d.id)).toEqual(['local1', 'local2']);
      expect(offlineCol.metadata.fromCache).toBe(true);
      expect(offlineCol.metadata.hasPendingWrites).toBe(true);

      const filteredOffline = await fs.getDocs(
        fs.query(fs.collection(client1, `${ctx.base}/items`), fs.where('tag', '==', 'x'), fs.orderBy('n', 'asc')),
      );
      expect(filteredOffline.docs.map((d) => d.id)).toEqual(['local1']);

      const filteredCache = await fs.getDocsFromCache(
        fs.query(fs.collection(client1, `${ctx.base}/items`), fs.where('tag', '==', 'x'), fs.orderBy('n', 'asc')),
      );
      expect(filteredCache.docs.map((d) => d.id)).toEqual(['local1']);
      expect(filteredCache.metadata.fromCache).toBe(true);

      // Cold `other` collection remains empty while offline even though `items` is cached.
      expect((await fs.getDocs(fs.collection(client1, `${ctx.base}/other`))).size).toBe(0);
      expect((await fs.getDocsFromCache(fs.collection(client1, `${ctx.base}/other`))).size).toBe(0);
      expect(await caughtCode(() => fs.getDocsFromServer(fs.collection(client1, `${ctx.base}/items`)))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });

      // Offline delete on local1: getDoc rejects unavailable, getDocFromCache resolves exists() === false.
      const pDel = fs.deleteDoc(fs.doc(client1, `${ctx.base}/items/local1`));
      await sleep(15);
      expect(await caughtCode(() => fs.getDoc(fs.doc(client1, `${ctx.base}/items/local1`)))).toMatchObject({
        threw: true,
        code: 'unavailable',
      });
      const delCacheSnap = await fs.getDocFromCache(fs.doc(client1, `${ctx.base}/items/local1`));
      expect(delCacheSnap.exists()).toBe(false);
      expect(delCacheSnap.metadata.fromCache).toBe(true);
      expect(delCacheSnap.metadata.hasPendingWrites).toBe(false);

      // Reconnect client 1: writes flush and client 2 now sees local2 (and local1 deleted).
      await fs.enableNetwork(client1);
      await Promise.all([p1, p2, pDel]);
      stopLocal();

      expect((await fs.getDoc(fs.doc(client2, `${ctx.base}/items/local2`))).data()).toEqual({
        v: 'from-c1-b',
        tag: 'y',
        n: 2,
      });
      expect((await fs.getDoc(fs.doc(client2, `${ctx.base}/items/local1`))).exists()).toBe(false);
      expect((await fs.getDocFromServer(fs.doc(client1, `${ctx.base}/items/serverOnly`))).data()).toEqual({
        v: 'server',
        tag: 'a',
        n: 10,
      });
      } finally {
        (ctx as { dispose?: () => void }).dispose?.();
      }
    });

    it('FW-18: permits ref/query construction after terminate while rejecting operations and honoring clear preconditions', async () => {
      const ctx = await openPlane();
      try {
      const { fs } = ctx;
      const fsExt = fs as typeof fs & {
        terminate(db: unknown): Promise<void>;
        clearIndexedDbPersistence(db: unknown): Promise<void>;
      };
      const db1 = (await ctx.newClient('term-fw18')).db;
      const sibling = (await ctx.newClient('sibling-fw18')).db;

      // Building refs does not start the instance; clear succeeds before start.
      const preRef = fs.doc(db1, `${ctx.base}/term/d1`);
      const preColl = fs.collection(db1, `${ctx.base}/term`);
      await expect(fsExt.clearIndexedDbPersistence(db1)).resolves.toBeUndefined();

      await fs.setDoc(preRef, { v: 'before' });
      expect(await caughtCode(() => fsExt.clearIndexedDbPersistence(db1))).toMatchObject({
        threw: true,
        sync: true,
        code: 'failed-precondition',
      });

      await fsExt.terminate(db1);

      // Post-terminate constructors succeed!
      const postRef = fs.doc(db1, `${ctx.base}/term/d1`);
      const postColl = fs.collection(db1, `${ctx.base}/term`);
      const postGroup = fs.collectionGroup(db1, 'term');
      const postQuery = fs.query(postColl, fs.where('v', '==', 'before'));
      expect(postRef.path).toBe(`${ctx.base}/term/d1`);
      expect(postColl.path).toBe(`${ctx.base}/term`);
      expect(fs.refEqual(preRef, postRef)).toBe(true);

      // Operations on post-terminate refs fail with failed-precondition.
      for (const op of [
        () => fs.getDoc(postRef),
        () => fs.getDocs(postQuery),
        () => fs.getDocFromServer(postRef),
        () => fs.getDocsFromServer(postGroup),
        () => fs.getDocFromCache(postRef),
        () => fs.getDocsFromCache(postColl),
        () => fs.setDoc(postRef, { v: 'nope' }),
        () => fs.updateDoc(postRef, { v: 'nope' }),
        () => fs.deleteDoc(postRef),
        () => fs.addDoc(postColl, { v: 'nope' }),
        () => fs.writeBatch(db1),
        () => fs.runTransaction(db1, async () => 1),
        () => fs.onSnapshot(postRef, () => {}),
        () => fs.disableNetwork(db1),
        () => fs.enableNetwork(db1),
        () => fs.waitForPendingWrites(db1),
      ]) {
        expect(await caughtCode(op)).toMatchObject({ threw: true, code: 'failed-precondition' });
      }

      // clearIndexedDbPersistence succeeds after terminate; sibling remains unaffected.
      await expect(fsExt.clearIndexedDbPersistence(db1)).resolves.toBeUndefined();
      await fs.setDoc(fs.doc(sibling, `${ctx.base}/term/d1`), { v: 'sibling-ok' });
      expect((await fs.getDoc(fs.doc(sibling, `${ctx.base}/term/d1`))).data()).toEqual({ v: 'sibling-ok' });
      } finally {
        (ctx as { dispose?: () => void }).dispose?.();
      }
    });
  });
}

describe('#1369 served surface FW-11 & named-database cache isolation', () => {
  it('honors ignoreUndefinedProperties across served initializeFirestore writes', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    const surface = await loadServedFirestoreSurface(host);
    const app = initializeApp({ projectId: 'demo-served-fw11', apiKey: 'demo-key' }, 'served-fw11-app');
    try {
      const db = surface.initializeFirestore(app, { ignoreUndefinedProperties: true });
      const r1 = surface.doc(db, 'u/s1');
      await surface.setDoc(r1, { a: 1, drop: undefined, nested: { u: undefined, keep: 2 }, empty: { u: undefined } });
      expect((await surface.getDoc(r1)).data()).toEqual({ a: 1, nested: { keep: 2 }, empty: {} });

      await surface.updateDoc(r1, { a: undefined });
      await surface.updateDoc(r1, 'a', undefined);
      await surface.updateDoc(r1, { added: true, ignored: undefined });
      expect((await surface.getDoc(r1)).data()).toEqual({ a: 1, nested: { keep: 2 }, empty: {}, added: true });

      const added = await surface.addDoc(surface.collection(db, 'u'), { ok: 1, u: undefined });
      expect((await surface.getDoc(added)).data()).toEqual({ ok: 1 });

      const batch = surface.writeBatch(db);
      const r2 = surface.doc(db, 'u/s2');
      batch.set(r2, { b: 2, u: undefined });
      await batch.commit();
      expect((await surface.getDoc(r2)).data()).toEqual({ b: 2 });

      await surface.terminate(db);
      await expect(surface.disableNetwork(db)).rejects.toMatchObject({ code: 'failed-precondition' });
      const reopened = surface.getFirestore(app);
      await expect(surface.enableIndexedDbPersistence(reopened)).resolves.toBeUndefined();
      await deleteApp(app);
      await expect(surface.clearIndexedDbPersistence(reopened)).resolves.toBeUndefined();
    } finally {
      await deleteApp(app).catch(() => undefined);
      host.sandbox.dispose();
    }
  });

  it('scopes getDocFromCache and getDocsFromCache by databaseId on worker client', async () => {
    const host = await makeHostCtx();
    setRules(host.sandbox, OPEN_RULES);
    try {
      const { db: defaultDb } = connectClientToHost(host, `worker://cache-dbid-${Math.random()}`);
      const reportsDb = withDatabaseId(defaultDb, 'reports');
      await client.setRules(reportsDb, OPEN_RULES);

      await client.setDoc(client.doc(defaultDb, 'items/shared'), { db: 'default' });
      await client.setDoc(client.doc(reportsDb, 'items/shared'), { db: 'reports' });

      expect((await readDocumentAs(client.doc(defaultDb, 'items/shared'), 'getDocFromCache')).data()).toEqual({ db: 'default' });
      expect((await readDocumentAs(client.doc(reportsDb, 'items/shared'), 'getDocFromCache')).data()).toEqual({ db: 'reports' });

      await client.disableNetwork(defaultDb);
      const defDocs = await readQueryAs(client.collection(defaultDb, 'items'), 'getDocsFromCache');
      const repDocs = await readQueryAs(client.collection(reportsDb, 'items'), 'getDocsFromCache');
      expect(defDocs.docs.map((d) => d.data())).toEqual([{ db: 'default' }]);
      expect(repDocs.docs.map((d) => d.data())).toEqual([{ db: 'reports' }]);
    } finally {
      host.sandbox.dispose();
    }
  });
});

const RTDB_PLANES: ReadonlyArray<[string, () => Promise<ServedRtdbAdminContext>]> = [
  ['SharedWorker', () => servedRtdbContext()],
  ['Node host', () => hostedRtdbContext()],
];

for (const [planeName, openRtdb] of RTDB_PLANES) {
  describe(`#1369 served RTDB RT-8 (${planeName})`, () => {
    it('holds writes, transactions, and cold get() while isolating offline listeners across two clients', async () => {
      const ctx = await openRtdb();
      const observer = await ctx.newClient('rtdb-observer');
      const base = `rtdb_1369_${Math.random().toString(36).slice(2)}`;

      await ctx.rtdb.set(ctx.rtdb.ref(observer.db, `${base}/seeded`), { v: 99 });
      await ctx.rtdb.set(ctx.rtdb.ref(observer.db, `${base}/counter`), 10);

      const remoteSeen: unknown[] = [];
      const stopRemote = ctx.rtdb.onValue(ctx.rtdb.ref(ctx.db, `${base}/remote`), (snap) => {
        remoteSeen.push(snap.val());
      });
      await until(() => remoteSeen.length > 0, 'initial RTDB remote onValue');
      remoteSeen.length = 0;

      ctx.rtdb.goOffline(ctx.db);

      let setSettled = false;
      const pSet = ctx.rtdb.set(ctx.rtdb.ref(ctx.db, `${base}/offline`), { local: true }).then(() => {
        setSettled = true;
      });
      let txSettled = false;
      const pTx = ctx.rtdb.runTransaction(
        ctx.rtdb.ref(ctx.db, `${base}/counter`),
        (cur) => ((cur as number | null) ?? 0) + 7,
      ).then((res) => {
        txSettled = true;
        return res;
      });
      let getSettled = false;
      const pGet = ctx.rtdb.get(ctx.rtdb.ref(ctx.db, `${base}/seeded`)).then((snap) => {
        getSettled = true;
        return snap;
      });

      await ctx.rtdb.set(ctx.rtdb.ref(observer.db, `${base}/remote`), { from: 'observer' });
      await sleep(35);

      expect(setSettled).toBe(false);
      expect(txSettled).toBe(false);
      expect(getSettled).toBe(false);
      expect(remoteSeen).toEqual([]);
      expect((await ctx.rtdb.get(ctx.rtdb.ref(observer.db, `${base}/offline`))).val()).toBeNull();
      expect((await ctx.rtdb.get(ctx.rtdb.ref(ctx.db, `${base}/offline`))).val()).toEqual({ local: true });

      ctx.rtdb.goOnline(ctx.db);
      const [, txRes, coldSnap] = await Promise.all([pSet, pTx, pGet]);
      await until(() => remoteSeen.length > 0, 'reconnected RTDB remote event');

      expect(txRes.committed).toBe(true);
      expect(txRes.snapshot.val()).toBe(17);
      expect(coldSnap.val()).toEqual({ v: 99 });
      expect((await ctx.rtdb.get(ctx.rtdb.ref(observer.db, `${base}/offline`))).val()).toEqual({ local: true });
      expect(remoteSeen.at(-1)).toEqual({ from: 'observer' });

      stopRemote();
    });
  });
}
