import { describe, expect, it } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import { Timestamp } from 'pyric/firestore';
import { setRules as setFirestoreRules } from 'pyric/sandbox/firestore';
import { FieldValue as AdminFieldValue } from 'pyric/sandbox/admin-compat';
import * as client from '../../../src/serve/worker/index.js';
import {
  disableNetwork,
  enableNetwork,
} from '../../../src/serve/worker/client/firestore-network.js';
import { readDocumentAs, readQueryAs } from '../../../src/serve/worker/client/firestore-reads.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';
import { makeHostCtx, type FakePort } from './integration-support.js';
import { hostedFirestoreContext } from './oracle-captures/hosted-firestore-support.ts';
import { restoreSharedWorker } from './oracle-captures/support.ts';

restoreSharedWorker();

const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}`;

function jsonPortPair(): { a: FakePort; b: FakePort } {
  const a: FakePort = { onmessage: null, postMessage() {}, start() {}, close() {}, addEventListener() {} };
  const b: FakePort = { onmessage: null, postMessage() {}, start() {}, close() {}, addEventListener() {} };
  a.postMessage = (msg) => {
    const wire = JSON.parse(JSON.stringify(msg));
    setTimeout(() => b.onmessage?.({ data: wire }), 0);
  };
  b.postMessage = (msg) => {
    const wire = JSON.parse(JSON.stringify(msg));
    setTimeout(() => a.onmessage?.({ data: wire }), 0);
  };
  return { a, b };
}

function connectJsonWorkerClient(ctx: HostCtx, url: string) {
  const { a: clientPort, b: hostPort } = jsonPortPair();
  const hostPortLike: PortLike = {
    postMessage: (message: OutboundMessage) => hostPort.postMessage(message),
  };
  hostPort.onmessage = (event) => {
    void handleMessage(ctx, hostPortLike, event.data as InboundMessage);
  };
  (globalThis as { SharedWorker?: unknown }).SharedWorker = class {
    port = clientPort;
    constructor(_url: unknown, _opts: unknown) {}
  };
  return client.getFirestore(url);
}

const SENTINEL_LOOKALIKE_PAYLOAD = {
  typeTs: { __type: 'serverTimestamp' },
  typeTsExtra: { __type: 'serverTimestamp', extra: 'keep' },
  typeInc: { __type: 'increment', value: 5 },
  typeDel: { __type: 'deleteField' },
  typeUnion: { __type: 'arrayUnion', values: ['a'] },
  typeRemove: { __type: 'arrayRemove', values: ['b'] },
  sentinelTs: { __sentinel: 'serverTimestamp' },
  sentinelTsExtra: { __sentinel: 'serverTimestamp', extra: 'keep' },
  sentinelInc: { __sentinel: 'increment', n: 5 },
  sentinelIncBare: { __sentinel: 'increment' },
  sentinelDel: { __sentinel: 'deleteField' },
  sentinelMax: { __sentinel: 'maximum', n: 9 },
  sentinelMaxBad: { __sentinel: 'maximum', n: 'not-a-number' },
  sentinelMin: { __sentinel: 'minimum', n: 1 },
  sentinelUnion: { __sentinel: 'arrayUnion', values: ['a'] },
  sentinelRemove: { __sentinel: 'arrayRemove', values: ['b'] },
  sentinelVector: { __sentinel: 'vector', values: [1, 2] },
  sentinelCustom: { __sentinel: 'unknown-tag' },
  nested: {
    innerSentinel: { __sentinel: 'increment', n: 3 },
    innerType: { __type: 'deleteField' },
  },
  arr: [
    { __sentinel: 'maximum', n: 4 },
    { __sentinel: 'increment', n: 2 },
    { __type: 'serverTimestamp' },
  ],
};

async function runServedNonFiniteAndSentinelSuite(db: client.ClientDb, prefix: string): Promise<void> {
  // 1. Non-finite values and -0 round-trip, == NaN matches only NaN, increment(NaN) stores NaN.
  const numColl = client.collection(db, `${prefix}_nums`);
  await client.setDoc(client.doc(numColl, 'nan'), { v: Number.NaN });
  await client.setDoc(client.doc(numColl, 'inf'), { v: Number.POSITIVE_INFINITY });
  await client.setDoc(client.doc(numColl, 'ninf'), { v: Number.NEGATIVE_INFINITY });
  await client.setDoc(client.doc(numColl, 'neg0'), { v: -0 });
  await client.setDoc(client.doc(numColl, 'nul'), { v: null });
  await client.setDoc(client.doc(numColl, 'incNan'), { v: client.increment(Number.NaN) });
  await client.setDoc(client.doc(numColl, 'arrNums'), {
    v: client.arrayUnion(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0),
  });

  const nanSnap = await readDocumentAs(client.doc(numColl, 'nan'), 'getDocFromServer');
  const infSnap = await readDocumentAs(client.doc(numColl, 'inf'), 'getDocFromServer');
  const ninfSnap = await readDocumentAs(client.doc(numColl, 'ninf'), 'getDocFromServer');
  const neg0Snap = await readDocumentAs(client.doc(numColl, 'neg0'), 'getDocFromServer');
  const incNanSnap = await readDocumentAs(client.doc(numColl, 'incNan'), 'getDocFromServer');
  const arrNumsSnap = await readDocumentAs(client.doc(numColl, 'arrNums'), 'getDocFromServer');

  expect(Number.isNaN(nanSnap.data()?.v)).toBe(true);
  expect(infSnap.data()?.v).toBe(Number.POSITIVE_INFINITY);
  expect(ninfSnap.data()?.v).toBe(Number.NEGATIVE_INFINITY);
  expect(Object.is(neg0Snap.data()?.v, -0)).toBe(true);
  expect(Number.isNaN(incNanSnap.data()?.v)).toBe(true);

  const arrVals = arrNumsSnap.data()?.v as unknown[];
  expect(arrVals).toHaveLength(4);
  expect(Number.isNaN(arrVals[0])).toBe(true);
  expect(arrVals[1]).toBe(Number.POSITIVE_INFINITY);
  expect(arrVals[2]).toBe(Number.NEGATIVE_INFINITY);
  expect(Object.is(arrVals[3], -0)).toBe(true);

  const eqNaN = await readQueryAs(
    client.query(numColl, client.where('v', '==', Number.NaN)),
    'getDocsFromServer',
  );
  expect(eqNaN.docs.map((d) => d.id).sort()).toEqual(['incNan', 'nan']);

  // 2. Plain user maps with __sentinel / __type keys stay maps (top-level, nested, arrays, writes, queries).
  const lookalikeColl = client.collection(db, `${prefix}_lookalikes`);
  const setRef = client.doc(lookalikeColl, 'set');
  await client.setDoc(setRef, SENTINEL_LOOKALIKE_PAYLOAD);
  expect((await readDocumentAs(setRef, 'getDocFromServer')).data()).toEqual(SENTINEL_LOOKALIKE_PAYLOAD);

  // Top-level document containing __sentinel key itself.
  const topRef = client.doc(lookalikeColl, 'top-level');
  await client.setDoc(topRef, { __sentinel: 'increment', n: 5 });
  expect((await readDocumentAs(topRef, 'getDocFromServer')).data()).toEqual({
    __sentinel: 'increment',
    n: 5,
  });

  // updateDoc (object and field-value forms) preserves lookalikes while resolving genuine sentinels.
  await client.updateDoc(setRef, {
    updatedInc: { __sentinel: 'increment' },
    updatedDel: { __sentinel: 'deleteField' },
    mixed: { __sentinel: 'not-a-sentinel', realAt: client.serverTimestamp() },
    tags: client.arrayUnion({ __sentinel: 'increment', n: 1 }, { __type: 'serverTimestamp' }),
  });
  const afterUpdate = (await readDocumentAs(setRef, 'getDocFromServer')).data() as Record<string, unknown>;
  expect(afterUpdate.updatedInc).toEqual({ __sentinel: 'increment' });
  expect(afterUpdate.updatedDel).toEqual({ __sentinel: 'deleteField' });
  const mixed = afterUpdate.mixed as Record<string, unknown>;
  expect(mixed.__sentinel).toBe('not-a-sentinel');
  expect(mixed.realAt).toBeInstanceOf(Timestamp);
  expect(afterUpdate.tags).toEqual([
    { __sentinel: 'increment', n: 1 },
    { __type: 'serverTimestamp' },
  ]);

  // Query equality matches stored __sentinel user maps.
  const eqSentinelMap = await readQueryAs(
    client.query(lookalikeColl, client.where('sentinelInc', '==', { __sentinel: 'increment', n: 5 })),
    'getDocsFromServer',
  );
  expect(eqSentinelMap.docs.map((d) => d.id)).toEqual(['set']);

  // addDoc, writeBatch, and runTransaction preserve lookalikes.
  const addedRef = await client.addDoc(lookalikeColl, { m: { __sentinel: 'increment', n: 4 } });
  expect((await readDocumentAs(addedRef, 'getDocFromServer')).data()).toEqual({
    m: { __sentinel: 'increment', n: 4 },
  });

  const batchRef = client.doc(lookalikeColl, 'batch');
  const batch = client.writeBatch(db);
  batch.set(batchRef, { m: { __sentinel: 'serverTimestamp' }, t: { __type: 'deleteField' } });
  await batch.commit();
  expect((await readDocumentAs(batchRef, 'getDocFromServer')).data()).toEqual({
    m: { __sentinel: 'serverTimestamp' },
    t: { __type: 'deleteField' },
  });

  const txRef = client.doc(lookalikeColl, 'tx');
  await client.runTransaction(db, async (tx) => {
    tx.set(txRef, { m: { __sentinel: 'deleteField' }, c: client.increment(2) });
  });
  expect((await readDocumentAs(txRef, 'getDocFromServer')).data()).toEqual({
    m: { __sentinel: 'deleteField' },
    c: 2,
  });

  // Undefined inside a plain __sentinel-shaped map is still rejected in updateDoc (not bypassed as a sentinel).
  expect(() =>
    client.updateDoc(setRef, {
      bad: { __sentinel: 'serverTimestamp', extra: undefined },
    }),
  ).toThrow(FirebaseError);

  // Genuine sentinels nested inside arrayUnion/arrayRemove are rejected synchronously on served/hosted planes.
  let nestedSentinelErr: unknown;
  try {
    client.updateDoc(setRef, { tags: client.arrayUnion(client.serverTimestamp()) });
  } catch (err) {
    nestedSentinelErr = err;
  }
  expect(nestedSentinelErr).toBeInstanceOf(FirebaseError);
  expect((nestedSentinelErr as FirebaseError).code).toBe('invalid-argument');

  // Offline projection preserves __sentinel maps through disableNetwork -> getDoc -> enableNetwork.
  const offlineRef = client.doc(lookalikeColl, 'offline');
  await disableNetwork(db);
  const pendingSet = client.setDoc(offlineRef, {
    __sentinel: 'increment',
    n: 5,
    child: { __sentinel: 'deleteField' },
    realInc: client.increment(3),
  });
  expect((await client.getDoc(offlineRef)).data()).toEqual({
    __sentinel: 'increment',
    n: 5,
    child: { __sentinel: 'deleteField' },
    realInc: 3,
  });
  await enableNetwork(db);
  await pendingSet;
  expect((await readDocumentAs(offlineRef, 'getDocFromServer')).data()).toEqual({
    __sentinel: 'increment',
    n: 5,
    child: { __sentinel: 'deleteField' },
    realInc: 3,
  });
}

describe('Firestore served non-finite values and sentinel-shaped user maps (#1360)', () => {
  it('preserves non-finite numbers and __sentinel/__type user maps over the SharedWorker JSON bridge', async () => {
    const host = await makeHostCtx();
    setFirestoreRules(host.sandbox, OPEN_RULES);
    try {
      const db = connectJsonWorkerClient(host, 'worker://non-finite-and-sentinels');
      await runServedNonFiniteAndSentinelSuite(db, 'sw');
    } finally {
      host.sandbox.dispose();
    }
  });

  it('preserves non-finite numbers and __sentinel/__type user maps over the Node host loopback WebSocket and remote admin', async () => {
    const ctx = await hostedFirestoreContext();
    await runServedNonFiniteAndSentinelSuite(ctx.db as unknown as client.ClientDb, 'hosted');

    // Remote admin arm over loopback WebSocket must also distinguish plain maps from sentinels.
    const remoteAdmin = await ctx.openRemoteAdminFirestore();
    const adminRef = remoteAdmin.doc('hosted/admin-lookalikes');
    await adminRef.set({
      fakeSentinel: { __sentinel: 'increment', n: 5 },
      fakeDel: { __sentinel: 'deleteField' },
      fakeTs: { __type: 'serverTimestamp' },
      fakeTsMarker: { __type: 'timestamp', seconds: 1, nanos: 0 },
      realInc: AdminFieldValue.increment(5),
      nanVal: Number.NaN,
      negZero: -0,
    });
    const adminSnap = await adminRef.get();
    const adminData = adminSnap.data() as Record<string, unknown>;
    expect(adminData.fakeSentinel).toEqual({ __sentinel: 'increment', n: 5 });
    expect(adminData.fakeDel).toEqual({ __sentinel: 'deleteField' });
    expect(adminData.fakeTs).toEqual({ __type: 'serverTimestamp' });
    expect(adminData.fakeTsMarker).toEqual({ __type: 'timestamp', seconds: 1, nanos: 0 });
    expect(adminData.realInc).toBe(5);
    expect(Number.isNaN(adminData.nanVal)).toBe(true);
    expect(Object.is(adminData.negZero, -0)).toBe(true);
  });
});
