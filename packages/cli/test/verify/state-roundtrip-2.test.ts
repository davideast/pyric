import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import {
  apply,
  applyFullState,
  captureFullState,
  createMemoryBackend,
  fork,
  getClock,
  initializeSandbox,
  replay,
  toOperationRecord,
} from 'pyric/sandbox';
import {
  decodeSnapshotMap,
  encodeSnapshotMap,
} from 'pyric/sandbox/internal';
import { encodeDocValue } from 'pyric/firestore/internal/value-codec';
import {
  arrayUnion,
  Bytes,
  deleteField,
  doc,
  type DocumentReference,
  GeoPoint,
  getDoc,
  getFirestore as getFirestoreRaw,
  TARGET_SYMBOL,
  increment,
  refEqual,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  VectorValue,
  writeBatch,
} from 'pyric/firestore';
import { firestoreRules } from 'pyric/rules';
import { seedDocuments, setRules, snapshotDocuments } from 'pyric/sandbox/firestore';
import {
  getBytes,
  getStorageSandbox,
  ref as storageRef,
  uploadString,
} from 'pyric/storage';
import {
  buildVerifyFixture,
  deriveRulesTestCases,
  fixtureVerifiableServices,
  parseVerifyFixture,
  useHostedRulesTester,
  verifyFixture,
} from '../../src/verify/index.js';
import { SimulateFirestoreRulesHandler, buildApiTestCase } from 'pyric/rules/internal';

let nextStorageSeq = 1;
function uniqueStorageDb(prefix: string): string {
  return `state-roundtrip-${prefix}:${nextStorageSeq++}`;
}

function collectOwnSymbolsDeep(value: unknown, seen = new WeakSet<object>()): symbol[] {
  if (value === null || typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);
  const found = [...Object.getOwnPropertySymbols(value)];
  if (Array.isArray(value)) {
    for (const item of value) {
      found.push(...collectOwnSymbolsDeep(item, seen));
    }
    return found;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    for (const key of Object.keys(value)) {
      found.push(...collectOwnSymbolsDeep((value as Record<string, unknown>)[key], seen));
    }
  }
  return found;
}

const getFirestore: typeof getFirestoreRaw = ((...args: unknown[]) => {
  const db = (getFirestoreRaw as (...a: unknown[]) => ReturnType<typeof getFirestoreRaw>)(...args);
  (db[TARGET_SYMBOL] as { allowReservedKeys?: boolean }).allowReservedKeys = true;
  return db;
}) as typeof getFirestoreRaw;

describe('state-roundtrip standing coverage for replay and verifyFixture', () => {
  it('round-trips arbitrary user maps shaped like pyric/map/1.0 envelopes alongside real wrappers, float -0 / >=2^53, JSON/structuredClone boundaries, and zero public symbol leaks', async () => {
    const ENVELOPE_MAP_RULES = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/top {',
      '      allow create, update: if request.auth != null',
      "        && request.resource.data['type'] == 'pyric/map/1.0'",
      '        && request.resource.data.fields.count == 7',
      '        && request.resource.data.fields.ratio is float',
      '        && request.resource.data.fields.hugeIntFloat is float;',
      '      allow get: if request.auth != null',
      "        && resource.data['type'] == 'pyric/map/1.0'",
      '        && resource.data.fields.count == 7',
      '        && resource.data.fields.ratio is float',
      '        && resource.data.fields.hugeIntFloat is float;',
      '    }',
      '    match /items/seeded {',
      '      allow get: if request.auth != null',
      "        && resource.data['type'] == 'pyric/map/1.0'",
      "        && resource.data.fields.origin == 'seed'",
      '        && resource.data.fakeRef is map;',
      '    }',
      '    match /items/adminDoc {',
      '      allow get: if request.auth != null',
      "        && resource.data['type'] == 'pyric/map/1.0'",
      "        && resource.data.fields.origin == 'admin';",
      '    }',
      '    match /items/kitchen {',
      '      allow create, update: if request.auth != null',
      "        && request.resource.data.wrapped['type'] == 'pyric/map/1.0'",
      '        && request.resource.data.wrapped.fields.k == 1',
      '        && request.resource.data.wrapped.fields.ratio is float',
      "        && request.resource.data.wrapped.fields.inner['type'] == 'pyric/map/1.0'",
      "        && request.resource.data.wrapped.fields.inner.fields.deep == 'yes'",
      "        && request.resource.data.list[0]['type'] == 'pyric/map/1.0'",
      "        && request.resource.data.sentinelLookalike['__type'] == 'serverTimestamp'",
      "        && request.resource.data.tsLookalike['type'] == 'firestore/timestamp/1.0'",
      '        && request.resource.data.fakeTs is map',
      '        && request.resource.data.fakeRef is map',
      '        && request.resource.data.fakeMethod is map',
      '        && request.resource.data.fakeClone is map',
      '        && request.resource.data.fakeVector is map',
      '        && request.resource.data.realTs is timestamp',
      '        && request.resource.data.realBytes is bytes',
      '        && request.resource.data.realGeo is latlng',
      '        && request.resource.data.namedRef == /databases/tenant-db/documents/orgs/o9;',
      '      allow get: if request.auth != null',
      "        && resource.data.wrapped['type'] == 'pyric/map/1.0'",
      '        && resource.data.wrapped.fields.ratio is float',
      "        && resource.data.wrapped.fields.inner['type'] == 'pyric/map/1.0'",
      "        && resource.data.list[0]['type'] == 'pyric/map/1.0'",
      "        && resource.data.sentinelLookalike['__type'] == 'serverTimestamp'",
      "        && resource.data.tsLookalike['type'] == 'firestore/timestamp/1.0'",
      '        && resource.data.fakeTs is map',
      '        && resource.data.fakeRef is map',
      '        && resource.data.fakeMethod is map',
      '        && resource.data.fakeClone is map',
      '        && resource.data.fakeVector is map',
      '        && resource.data.realTs is timestamp',
      '        && resource.data.namedRef == /databases/tenant-db/documents/orgs/o9;',
      '    }',
      '    match /items/deniedDotted {',
      '      allow update: if request.auth != null',
      "        && request.resource.data['type'] == 'pyric/map/1.0'",
      '        && request.resource.data.fields.allowed == true;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sb = initializeSandbox();
    getClock(sb).set(1_735_000_000_000);
    setRules(sb, ENVELOPE_MAP_RULES);
    seedDocuments(sb, {
      'items/seeded': {
        type: 'pyric/map/1.0',
        fields: { origin: 'seed' },
        fakeRef: { id: 'o1', path: 'orgs/o1' },
      },
    });
    const baseBranchState = await captureFullState(sb);
    const postSeedIdx = sb.history().length;

    sb.admin.setDocument('items/adminDoc', {
      type: 'pyric/map/1.0',
      fields: { origin: 'admin' },
    });
    sb.admin.setDocument('items/deniedDotted', {
      fields: { allowed: false },
    });

    const authed = sb.withAuth({ uid: 'u1', token: {} });
    const db = getFirestore(authed);
    const tenantDb = getFirestore(authed, 'tenant-db');

    // Dedicated -0 and >=2^53 float typing check inside pyric/map/1.0 user map across setDoc, getDoc, structuredClone, captureFullState, and verifyFixture
    const negZeroSb = initializeSandbox();
    setRules(
      negZeroSb,
      [
        "rules_version = '2';",
        'service cloud.firestore {',
        '  match /databases/{database}/documents {',
        '    match /items/{id} {',
        '      allow create: if request.resource.data.wrapped.fields.v is float && request.resource.data.wrapped.fields.huge is float;',
        '      allow get: if resource.data.wrapped.fields.v is float && resource.data.wrapped.fields.huge is float;',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    );
    const negZeroDb = getFirestore(negZeroSb.withAuth({ uid: 'u1', token: {} }));
    await setDoc(doc(negZeroDb, 'items', 'neg0'), {
      wrapped: { type: 'pyric/map/1.0', fields: { v: -0, huge: 2 ** 53 } },
    });
    const negZeroSnap = await getDoc(doc(negZeroDb, 'items', 'neg0'));
    expect(negZeroSnap.exists()).toBe(true);
    expect(
      Object.is(
        ((negZeroSnap.data()?.wrapped as Record<string, unknown>).fields as Record<string, unknown>).v,
        -0,
      ),
    ).toBe(true);
    const negZeroFixture = parseVerifyFixture(
      JSON.parse(
        JSON.stringify(
          buildVerifyFixture({
            sandbox: negZeroSb,
            firestoreRules: [
              "rules_version = '2';",
              'service cloud.firestore {',
              '  match /databases/{database}/documents {',
              '    match /items/{id} {',
              '      allow create: if request.resource.data.wrapped.fields.v is float && request.resource.data.wrapped.fields.huge is float;',
              '      allow get: if resource.data.wrapped.fields.v is float && resource.data.wrapped.fields.huge is float;',
              '    }',
              '  }',
              '}',
            ].join('\n'),
          }),
        ),
      ),
    );
    const negZeroVerified = await verifyFixture(negZeroFixture, {
      rules: { firestore: negZeroFixture.services.firestore!.rules.source },
    });
    expect(negZeroVerified.ok).toBe(true);

    // Exact 2-key top-level pyric/map/1.0 user document with float and 2^53
    await setDoc(doc(db, 'items', 'top'), {
      type: 'pyric/map/1.0',
      fields: { count: 7, ratio: 1.5, hugeIntFloat: 2 ** 53 },
    });
    const topSnap = await getDoc(doc(db, 'items', 'top'));
    expect(topSnap.exists()).toBe(true);
    expect(topSnap.data()?.type).toBe('pyric/map/1.0');

    // Seeded and admin-written exact 2-key pyric/map/1.0 and { id, path } user map reads
    expect((await getDoc(doc(db, 'items', 'seeded'))).data()).toEqual({
      type: 'pyric/map/1.0',
      fields: { origin: 'seed' },
      fakeRef: { id: 'o1', path: 'orgs/o1' },
    });
    expect((await getDoc(doc(db, 'items', 'adminDoc'))).data()).toEqual({
      type: 'pyric/map/1.0',
      fields: { origin: 'admin' },
    });

    // Kitchen-sink document mixing all 6 colliding marker shapes and real SDK wrappers
    await setDoc(doc(db, 'items', 'kitchen'), {
      wrapped: {
        type: 'pyric/map/1.0',
        fields: {
          k: 1,
          ratio: 1.5,
          inner: { type: 'pyric/map/1.0', fields: { deep: 'yes' } },
        },
      },
      list: [{ type: 'pyric/map/1.0', fields: { idx: 0 } }],
      sentinelLookalike: { __type: 'serverTimestamp' },
      tsLookalike: { type: 'firestore/timestamp/1.0', seconds: 9, nanoseconds: 0 },
      fakeTs: { __type: 'timestamp', seconds: 9, nanos: 0 },
      fakeRef: { id: 'o1', path: 'orgs/o1', databaseId: 'analytics' },
      fakeMethod: { _methodName: 'serverTimestamp' },
      fakeClone: { typeName: 'timestamp', seconds: 100, nanos: 200 },
      fakeVector: { __type__: '__vector__', value: [3, 4] },
      realTs: new Timestamp(1_735_000_000, 500_000),
      realBytes: Bytes.fromUint8Array(new Uint8Array([4, 5, 6])),
      realGeo: new GeoPoint(37.5, -122.25),
      realVec: VectorValue.create([0.5, -0.25]),
      serverTs: serverTimestamp(),
      namedRef: doc(tenantDb, 'orgs', 'o9'),
    });
    const kitchenSnap = await getDoc(doc(db, 'items', 'kitchen'));
    expect(kitchenSnap.data()?.sentinelLookalike).toEqual({ __type: 'serverTimestamp' });
    expect(kitchenSnap.data()?.fakeRef).toEqual({
      id: 'o1',
      path: 'orgs/o1',
      databaseId: 'analytics',
    });
    expect(kitchenSnap.data()?.fakeMethod).toEqual({ _methodName: 'serverTimestamp' });
    expect(kitchenSnap.data()?.fakeClone).toEqual({
      typeName: 'timestamp',
      seconds: 100,
      nanos: 200,
    });
    expect(kitchenSnap.data()?.tsLookalike).toEqual({
      type: 'firestore/timestamp/1.0',
      seconds: 9,
      nanoseconds: 0,
    });

    // Denied single-segment update producing root colliding pyric/map/1.0 shape (exercises applyPathLeaf root stamping)
    await expect(
      updateDoc(doc(db, 'items', 'deniedDotted'), {
        type: 'pyric/map/1.0',
        'fields.allowed': false,
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });

    // 1. Public API cleanliness: unencoded AND symbol-free across snapshotDocuments, RequestEvent, WriteSandboxEvent, snapshot(), admin, and Worker admin.readState encodeDocValue
    expect(collectOwnSymbolsDeep(sb.history())).toEqual([]);
    expect(collectOwnSymbolsDeep(sb.snapshot())).toEqual([]);
    const snapDocs = snapshotDocuments(sb);
    expect(collectOwnSymbolsDeep(snapDocs)).toEqual([]);
    expect(snapDocs['items/top']).toEqual({
      type: 'pyric/map/1.0',
      fields: { count: 7, ratio: 1.5, hugeIntFloat: 2 ** 53 },
    });
    expect(snapDocs['items/kitchen']?.fakeRef).toEqual({
      id: 'o1',
      path: 'orgs/o1',
      databaseId: 'analytics',
    });
    expect(snapDocs['items/kitchen']?.sentinelLookalike).toEqual({ __type: 'serverTimestamp' });
    expect(snapDocs['items/kitchen']?.fakeMethod).toEqual({ _methodName: 'serverTimestamp' });
    expect(snapDocs['items/kitchen']?.fakeClone).toEqual({
      typeName: 'timestamp',
      seconds: 100,
      nanos: 200,
    });

    // Worker admin.readState path: encodeDocValue(snapshotDocuments(sb)) wraps once (never double-wraps)
    const encodedForWorker = JSON.parse(JSON.stringify(encodeDocValue(snapDocs))) as Record<
      string,
      Record<string, unknown>
    >;
    expect(encodedForWorker['items/kitchen']?.fakeRef).toEqual({
      type: 'pyric/map/1.0',
      fields: { id: 'o1', path: 'orgs/o1', databaseId: 'analytics' },
    });
    expect(encodedForWorker['items/kitchen']?.sentinelLookalike).toEqual({
      type: 'pyric/map/1.0',
      fields: { __type: 'serverTimestamp' },
    });

    // seedDocuments(sb2, snapshotDocuments(sb)) preserves all colliding maps as maps under live getDoc
    const reseededSb = initializeSandbox();
    setRules(reseededSb, ENVELOPE_MAP_RULES);
    seedDocuments(reseededSb, snapshotDocuments(sb));
    const reseededDb = getFirestore(reseededSb.withAuth({ uid: 'u1', token: {} }));
    const reseededKitchen = await getDoc(doc(reseededDb, 'items', 'kitchen'));
    expect(reseededKitchen.exists()).toBe(true);
    expect(reseededKitchen.data()?.fakeRef).toEqual({
      id: 'o1',
      path: 'orgs/o1',
      databaseId: 'analytics',
    });
    expect(reseededKitchen.data()?.sentinelLookalike).toEqual({ __type: 'serverTimestamp' });

    // RequestEvent & WriteSandboxEvent carry unencoded, symbol-free user maps (Studio Rules Debug inspector/rerun compatibility)
    const kitchenCreateReq = sb
      .history()
      .find(
        (e) =>
          e.kind === 'request' &&
          e.path === 'items/kitchen' &&
          (e.method === 'set' || e.method === 'create'),
      );
    expect(kitchenCreateReq?.kind === 'request' ? kitchenCreateReq.request?.resourceData?.fakeRef : undefined).toEqual({
      id: 'o1',
      path: 'orgs/o1',
      databaseId: 'analytics',
    });
    expect(
      kitchenCreateReq?.kind === 'request' ? kitchenCreateReq.resourceAfter?.data?.sentinelLookalike : undefined,
    ).toEqual({ __type: 'serverTimestamp' });
    const kitchenGetReq = sb
      .history()
      .find((e) => e.kind === 'request' && e.path === 'items/kitchen' && e.method === 'get');
    expect(
      kitchenGetReq?.kind === 'request' ? kitchenGetReq.resourceBefore?.data?.fakeRef : undefined,
    ).toEqual({ id: 'o1', path: 'orgs/o1', databaseId: 'analytics' });
    const kitchenWriteEv = sb
      .history()
      .find((e) => e.kind === 'write' && e.path === 'items/kitchen');
    expect(kitchenWriteEv?.kind === 'write' ? kitchenWriteEv.nextState?.fakeRef : undefined).toEqual({
      id: 'o1',
      path: 'orgs/o1',
      databaseId: 'analytics',
    });

    expect(collectOwnSymbolsDeep(sb.admin.getDocument('items/top'))).toEqual([]);
    expect(collectOwnSymbolsDeep(sb.admin.getDocument('items/kitchen'))).toEqual([]);
    expect(collectOwnSymbolsDeep(sb.admin.listDocuments('items'))).toEqual([]);

    // 2. snapshot() -> in-memory, structuredClone, AND JSON.parse(JSON.stringify(...)) -> loadSnapshot() pass live getDoc rules
    for (const clonedSnap of [
      sb.snapshot(),
      structuredClone(sb.snapshot()),
      JSON.parse(JSON.stringify(sb.snapshot())),
    ]) {
      const snapCopy = initializeSandbox();
      snapCopy.loadSnapshot(clonedSnap);
      const copyDb = getFirestore(snapCopy.withAuth({ uid: 'u1', token: {} }));
      const copyKitchen = await getDoc(doc(copyDb, 'items', 'kitchen'));
      expect(copyKitchen.exists()).toBe(true);
      expect(copyKitchen.data()?.sentinelLookalike).toEqual({ __type: 'serverTimestamp' });
      expect(copyKitchen.data()?.fakeTs).toEqual({ __type: 'timestamp', seconds: 9, nanos: 0 });
      expect(copyKitchen.data()?.fakeRef).toEqual({
        id: 'o1',
        path: 'orgs/o1',
        databaseId: 'analytics',
      });
      expect(copyKitchen.data()?.fakeMethod).toEqual({ _methodName: 'serverTimestamp' });
      expect(copyKitchen.data()?.fakeClone).toEqual({
        typeName: 'timestamp',
        seconds: 100,
        nanos: 200,
      });
      expect(copyKitchen.data()?.tsLookalike).toEqual({
        type: 'firestore/timestamp/1.0',
        seconds: 9,
        nanoseconds: 0,
      });
      expect((copyKitchen.data()?.wrapped as Record<string, unknown>).type).toBe('pyric/map/1.0');
      expect((copyKitchen.data()?.realTs as Timestamp).seconds).toBe(1_735_000_000);
      const copyTenantDb = getFirestore(snapCopy.withAuth({ uid: 'u1', token: {} }), 'tenant-db');
      expect(
        refEqual(copyKitchen.data()?.namedRef as DocumentReference, doc(copyTenantDb, 'orgs', 'o9')),
      ).toBe(true);
      expect(
        refEqual(copyKitchen.data()?.namedRef as DocumentReference, doc(copyDb, 'orgs', 'o9')),
      ).toBe(false);
      const copyTop = await getDoc(doc(copyDb, 'items', 'top'));
      expect(copyTop.data()?.type).toBe('pyric/map/1.0');
    }

    // 2b. captureFullState -> JSON -> applyFullState AND enablePersistence flush/restore preserve all 6 colliding shapes under live getDoc
    const fullStateJson = JSON.parse(JSON.stringify(await captureFullState(sb)));
    const fullStateRestored = initializeSandbox();
    await applyFullState(fullStateRestored, fullStateJson);
    const fullStateDb = getFirestore(fullStateRestored.withAuth({ uid: 'u1', token: {} }));
    const fullStateKitchen = await getDoc(doc(fullStateDb, 'items', 'kitchen'));
    expect(fullStateKitchen.exists()).toBe(true);
    expect(fullStateKitchen.data()?.fakeRef).toEqual({
      id: 'o1',
      path: 'orgs/o1',
      databaseId: 'analytics',
    });

    const persistMem = createMemoryBackend();
    const persistSource = initializeSandbox();
    await persistSource.enablePersistence({ key: 'colliding-maps-persist', injectedBackend: persistMem });
    persistSource.loadSnapshot(sb.snapshot());
    await persistSource.flush();
    persistSource.dispose();

    const persistRestored = initializeSandbox();
    await persistRestored.enablePersistence({ key: 'colliding-maps-persist', injectedBackend: persistMem });
    setRules(persistRestored, ENVELOPE_MAP_RULES);
    const persistDb = getFirestore(persistRestored.withAuth({ uid: 'u1', token: {} }));
    const persistKitchen = await getDoc(doc(persistDb, 'items', 'kitchen'));
    expect(persistKitchen.exists()).toBe(true);
    expect(persistKitchen.data()?.fakeRef).toEqual({
      id: 'o1',
      path: 'orgs/o1',
      databaseId: 'analytics',
    });
    persistRestored.dispose();

    // 3. Canonical replay(history, rules, {}, sb.snapshot().firestore) returns divergences: [] across all colliding shapes
    const canonicalSb = initializeSandbox();
    setRules(canonicalSb, ENVELOPE_MAP_RULES);
    const canonicalAuthed = canonicalSb.withAuth({ uid: 'u1', token: {} });
    const canonicalDb = getFirestore(canonicalAuthed);
    const canonicalTenantDb = getFirestore(canonicalAuthed, 'tenant-db');
    await setDoc(doc(canonicalDb, 'items', 'top'), {
      type: 'pyric/map/1.0',
      fields: { count: 7, ratio: 1.5, hugeIntFloat: 2 ** 53 },
    });
    await setDoc(doc(canonicalDb, 'items', 'kitchen'), {
      wrapped: {
        type: 'pyric/map/1.0',
        fields: {
          k: 1,
          ratio: 1.5,
          inner: { type: 'pyric/map/1.0', fields: { deep: 'yes' } },
        },
      },
      list: [{ type: 'pyric/map/1.0', fields: { idx: 0 } }],
      sentinelLookalike: { __type: 'serverTimestamp' },
      tsLookalike: { type: 'firestore/timestamp/1.0', seconds: 9, nanoseconds: 0 },
      fakeTs: { __type: 'timestamp', seconds: 9, nanos: 0 },
      fakeRef: { id: 'o1', path: 'orgs/o1', databaseId: 'analytics' },
      fakeMethod: { _methodName: 'serverTimestamp' },
      fakeClone: { typeName: 'timestamp', seconds: 100, nanos: 200 },
      fakeVector: { __type__: '__vector__', value: [3, 4] },
      realTs: new Timestamp(1_735_000_000, 500_000),
      realBytes: Bytes.fromUint8Array(new Uint8Array([4, 5, 6])),
      realGeo: new GeoPoint(37.5, -122.25),
      realVec: VectorValue.create([0.5, -0.25]),
      serverTs: serverTimestamp(),
      namedRef: doc(canonicalTenantDb, 'orgs', 'o9'),
    });
    for (const candidateEvents of [
      canonicalSb.history(),
      structuredClone(canonicalSb.history()),
      JSON.parse(JSON.stringify(canonicalSb.history())),
    ]) {
      const canonicalRep = replay(
        candidateEvents,
        ENVELOPE_MAP_RULES,
        {},
        canonicalSb.snapshot().firestore,
      );
      expect(canonicalRep.divergences).toEqual([]);
      const repDb = getFirestore(canonicalRep.sandbox.withAuth({ uid: 'u1', token: {} }));
      setRules(canonicalRep.sandbox, ENVELOPE_MAP_RULES);
      const repKitchen = await getDoc(doc(repDb, 'items', 'kitchen'));
      expect(repKitchen.data()?.fakeRef).toEqual({
        id: 'o1',
        path: 'orgs/o1',
        databaseId: 'analytics',
      });
      expect(repKitchen.data()?.fakeMethod).toEqual({ _methodName: 'serverTimestamp' });
      expect(repKitchen.data()?.fakeClone).toEqual({
        typeName: 'timestamp',
        seconds: 100,
        nanos: 200,
      });
    }

    const expectedReplayDocs = snapshotDocuments(sb);
    delete expectedReplayDocs['items/seeded'];
    const denyAllRules = ENVELOPE_MAP_RULES.replaceAll('request.auth != null', 'false');
    const deniedReplay = replay(
      JSON.parse(JSON.stringify(sb.history())),
      denyAllRules,
      {},
      expectedReplayDocs,
    );
    expect(deniedReplay.divergences.length).toBeGreaterThan(0);
    expect(collectOwnSymbolsDeep(deniedReplay.divergences)).toEqual([]);

    // Branch apply() over JSON-serialized events
    const wireBranchEvents = JSON.parse(JSON.stringify(sb.history().slice(postSeedIdx)));
    const branch = await fork(baseBranchState);
    apply(branch, wireBranchEvents);
    expect(snapshotDocuments(branch.sandbox)).toEqual(snapshotDocuments(sb));

    // 4. buildVerifyFixture -> JSON -> parseVerifyFixture -> verifyFixture round-trips losslessly across all 6 colliding shapes (0 state-drift)
    const rawFixture = buildVerifyFixture({
      sandbox: sb,
      firestoreRules: ENVELOPE_MAP_RULES,
    });
    const wireFixture = parseVerifyFixture(JSON.parse(JSON.stringify(rawFixture)));

    for (const candidate of [rawFixture, wireFixture]) {
      const verified = await verifyFixture(candidate, {
        rules: { firestore: ENVELOPE_MAP_RULES },
      });
      expect(verified.services.firestore?.divergences).toEqual([]);
      expect(verified.ok).toBe(true);
    }

    const loosenedDottedRules = ENVELOPE_MAP_RULES.replace(
      'request.resource.data.fields.allowed == true',
      'request.resource.data.fields.allowed == false',
    );
    const loosenedVerify = await verifyFixture(wireFixture, {
      rules: { firestore: loosenedDottedRules },
    });
    expect(loosenedVerify.ok).toBe(false);
    expect(loosenedVerify.services.firestore?.divergences).toContainEqual(
      expect.objectContaining({
        kind: 'now-allowed',
        path: 'items/deniedDotted',
        method: 'update',
      }),
    );
  });

});
