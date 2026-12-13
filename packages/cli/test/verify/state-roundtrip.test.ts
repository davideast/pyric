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
  it('round-trips DocumentReference values with named databaseId and default database across codecs, persistence, getDoc readback, deriveRulesTestCases, replay, and verifyFixture', async () => {
    const NAMED_REF_RULES = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/{id} {',
      '      allow create, update: if request.auth != null',
      '        && request.resource.data.tenantRef is path',
      '        && request.resource.data.tenantRef == /databases/tenant-db/documents/orgs/o1',
      '        && request.resource.data.defaultRef is path',
      '        && request.resource.data.defaultRef == /databases/(default)/documents/users/$(request.auth.uid)',
      '        && request.resource.data.nested.analyticsRef == /databases/analytics-db/documents/docs/d1;',
      '      allow get: if request.auth != null',
      '        && resource.data.tenantRef == /databases/tenant-db/documents/orgs/o1',
      '        && resource.data.defaultRef == /databases/(default)/documents/users/$(request.auth.uid)',
      '        && resource.data.nested.analyticsRef == /databases/analytics-db/documents/docs/d1;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const TIGHTENED_NAMED_REF_RULES = NAMED_REF_RULES.replaceAll(
      '/databases/tenant-db/documents/orgs/o1',
      '/databases/other-db/documents/orgs/o1',
    );

    const persistKey = `named-ref-persist-${nextStorageSeq++}`;
    const sb = initializeSandbox();
    await sb.enablePersistence({
      key: persistKey,
      backend: 'indexedDB',
    });
    setRules(sb, NAMED_REF_RULES);
    const authed = sb.withAuth({ uid: 'u1', token: {} });
    const defaultDb = getFirestore(authed);
    const tenantDb = getFirestore(authed, 'tenant-db');
    const analyticsDb = getFirestore(authed, 'analytics-db');

    const tenantRef = doc(tenantDb, 'orgs', 'o1');
    const defaultRef = doc(defaultDb, 'users', 'u1');
    const analyticsRef = doc(analyticsDb, 'docs', 'd1');
    const altAnalyticsRef = doc(analyticsDb, 'docs', 'd1');

    // Single write + update + read + client getDoc() readback round-trip into setDoc()
    await setDoc(doc(defaultDb, 'items', 'single'), {
      tenantRef,
      defaultRef,
      nested: { analyticsRef },
    });
    await updateDoc(doc(defaultDb, 'items', 'single'), {
      'nested.analyticsRef': altAnalyticsRef,
    });
    const singleSnap = await getDoc(doc(defaultDb, 'items', 'single'));
    expect(singleSnap.exists()).toBe(true);
    await setDoc(doc(defaultDb, 'items', 'copiedFromReadback'), singleSnap.data()!);

    // Atomic batch write + Transaction write with named-DB references
    const batch = writeBatch(defaultDb);
    batch.set(doc(defaultDb, 'items', 'batched'), {
      tenantRef,
      defaultRef,
      nested: { analyticsRef },
    });
    await batch.commit();

    await runTransaction(defaultDb, async (tx) => {
      tx.set(doc(defaultDb, 'items', 'transacted'), {
        tenantRef,
        defaultRef,
        nested: { analyticsRef },
      });
    });

    await sb.flush();

    // 1. Persistence flush + restore onto a fresh sandbox preserves named databaseId
    const sbRestoredPersist = initializeSandbox();
    await sbRestoredPersist.enablePersistence({
      key: persistKey,
      backend: 'indexedDB',
    });
    setRules(sbRestoredPersist, NAMED_REF_RULES);
    const restoredPersistSnap = await getDoc(
      doc(getFirestore(sbRestoredPersist.withAuth({ uid: 'u1', token: {} })), 'items', 'single'),
    );
    expect(restoredPersistSnap.exists()).toBe(true);
    sbRestoredPersist.dispose();

    // 2. decodeSnapshotMap ('sdk' mode) forwards databaseId to ReferenceDecoder.create
    const encodedMap = JSON.parse(
      JSON.stringify(
        encodeSnapshotMap({
          tenantRef,
          defaultRef,
          nested: { analyticsRef },
        }),
      ),
    );
    const decodedRefs: Array<{ path: string; databaseId?: string }> = [];
    decodeSnapshotMap(encodedMap, {
      create: (path, databaseId) => {
        decodedRefs.push({ path, databaseId });
        return { path, databaseId };
      },
    });
    expect(decodedRefs).toEqual([
      { path: 'orgs/o1', databaseId: 'tenant-db' },
      { path: 'users/u1', databaseId: undefined },
      { path: 'docs/d1', databaseId: 'analytics-db' },
    ]);

    // 3. JSON-serialized replay() preserves named databaseId without state drift
    const wireHistory = JSON.parse(JSON.stringify(sb.history()));
    const replayed = replay(wireHistory, NAMED_REF_RULES, {}, snapshotDocuments(sb));
    expect(replayed.divergences).toEqual([]);

    // 4. captureFullState -> JSON -> applyFullState preserves named databaseId for subsequent reads
    const capturedFull = JSON.parse(JSON.stringify(await captureFullState(sb)));
    const restoredFull = initializeSandbox();
    await applyFullState(restoredFull, capturedFull);
    const restoredSnap = await getDoc(
      doc(getFirestore(restoredFull.withAuth({ uid: 'u1', token: {} })), 'items', 'single'),
    );
    expect(restoredSnap.exists()).toBe(true);

    // 5. buildVerifyFixture -> JSON -> parseVerifyFixture -> deriveRulesTestCases + public simulate() + wire-values + verifyFixture
    const fixture = parseVerifyFixture(
      JSON.parse(
        JSON.stringify(
          buildVerifyFixture({
            sandbox: sb,
            firestoreRules: NAMED_REF_RULES,
          }),
        ),
      ),
    );
    const derived = deriveRulesTestCases(fixture);
    expect(derived.testCases.length).toBeGreaterThanOrEqual(5);

    const publicSim = firestoreRules(NAMED_REF_RULES).simulate(derived.testCases);
    expect(publicSim.failed).toBe(0);
    expect(publicSim.passed).toBe(derived.testCases.length);

    const firstWriteCase = derived.testCases.find((tc) => tc.path === 'items/single' && tc.data !== undefined)!;
    const wireCase = buildApiTestCase(firstWriteCase);
    const wireDoc = wireCase.request.resource!.data;
    expect(wireDoc.tenantRef).toBe('/databases/tenant-db/documents/orgs/o1');
    expect(wireDoc.defaultRef).toBe('/databases/(default)/documents/users/u1');
    expect((wireDoc.nested as Record<string, unknown>).analyticsRef).toBe(
      '/databases/analytics-db/documents/docs/d1',
    );

    let hostedCasesCount = 0;
    const restoreHosted = useHostedRulesTester(() => async (_scope, rulesSource, cases) => {
      hostedCasesCount = cases.length;
      for (const tc of cases) {
        buildApiTestCase(tc);
      }
      return new SimulateFirestoreRulesHandler().simulate(rulesSource, cases);
    });
    try {
      const hostedVerify = await verifyFixture(fixture, {
        engines: ['rulesTestApi'],
        rules: { firestore: NAMED_REF_RULES },
        rulesTestApi: {
          scope: {
            projectId: 'demo-test',
            getAccessToken: async () => 'token',
          },
        },
      });
      expect(hostedVerify.ok).toBe(true);
      expect(hostedCasesCount).toBe(derived.testCases.length);
    } finally {
      restoreHosted();
    }

    const sameVerify = await verifyFixture(fixture, {
      rules: { firestore: NAMED_REF_RULES },
    });
    expect(sameVerify.services.firestore?.divergences).toEqual([]);
    expect(sameVerify.ok).toBe(true);

    const tightenedVerify = await verifyFixture(fixture, {
      rules: { firestore: TIGHTENED_NAMED_REF_RULES },
    });
    expect(tightenedVerify.ok).toBe(false);
    expect(tightenedVerify.services.firestore?.divergences.some((d) => d.kind === 'now-denied')).toBe(
      true,
    );
  });

  it('projects same-path multi-write atomic batches (including committed delete->set and constructor/__proto__ keys on create) sequentially across replay, branch apply, deriveRulesTestCases, and verifyFixture', async () => {
    const MULTI_WRITE_RULES = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/createUpdate {',
      '      allow create, update: if request.auth != null',
      '        && request.resource.data.owner == request.auth.uid',
      '        && request.resource.data.count == 3',
      "        && request.resource.data.tags == ['a', 'b']",
      "        && !('temp' in request.resource.data);",
      '    }',
      '    match /items/setMerge {',
      '      allow create, update: if request.auth != null',
      "        && request.resource.data.base == 'kept'",
      "        && request.resource.data.merged == 'added'",
      "        && request.resource.data.masked == 'picked'",
      "        && !('ignored' in request.resource.data);",
      '    }',
      '    match /items/setDelete {',
      '      allow create, update, delete: if request.auth != null;',
      '    }',
      '    match /items/deleteSet {',
      '      allow read: if request.auth != null;',
      '      allow write: if request.auth != null',
      '        && request.resource.data.ownerId == request.auth.uid',
      '        && request.resource.data.reborn == true',
      "        && !('legacy' in request.resource.data);",
      '    }',
      '    match /items/protoCreate {',
      '      allow create, update: if request.auth != null',
      "        && request.resource.data['constructor'] == 'widget';",
      '    }',
      '    match /items/gate {',
      '      allow create, update: if request.resource.data.allowGate == true;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const TIGHTENED_COUNT_RULES = MULTI_WRITE_RULES.replace(
      'request.resource.data.count == 3',
      'request.resource.data.count == 99',
    );

    const sb = initializeSandbox();
    getClock(sb).set(1_735_100_000_000);
    setRules(sb, MULTI_WRITE_RULES);
    sb.admin.setDocument('items/deleteSet', { ownerId: 'u1', legacy: 'old' });
    const baseState = await captureFullState(sb);
    const postSeedHistoryIndex = sb.history().length;

    const db = getFirestore(sb.withAuth({ uid: 'u1', token: {} }));

    // 1. Committed multi-write batch exercising create->update, set->merge->mergeFields, set->delete, delete->set (under allow write: request.resource.data.ownerId == uid), and batched create with constructor/__proto__ keys
    const committedBatch = writeBatch(db);
    committedBatch.set(doc(db, 'items', 'createUpdate'), {
      owner: 'u1',
      count: 1,
      tags: ['a'],
      temp: 'drop-me',
    });
    committedBatch.update(doc(db, 'items', 'createUpdate'), {
      count: increment(2),
      tags: arrayUnion('b'),
      temp: deleteField(),
    });

    committedBatch.set(doc(db, 'items', 'setMerge'), { base: 'kept' });
    committedBatch.set(doc(db, 'items', 'setMerge'), { merged: 'added' }, { merge: true });
    committedBatch.set(
      doc(db, 'items', 'setMerge'),
      { masked: 'picked', ignored: 'skipped' },
      { mergeFields: ['masked'] },
    );

    committedBatch.set(doc(db, 'items', 'setDelete'), { ephemeral: true });
    committedBatch.delete(doc(db, 'items', 'setDelete'));

    committedBatch.delete(doc(db, 'items', 'deleteSet'));
    committedBatch.set(doc(db, 'items', 'deleteSet'), { ownerId: 'u1', reborn: true });

    const protoPayload: Record<string, unknown> = { constructor: 'widget' };
    Object.defineProperty(protoPayload, '__proto__', {
      value: 'safe',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    committedBatch.set(doc(db, 'items', 'protoCreate'), protoPayload);

    committedBatch.set(doc(db, 'items', 'gate'), { allowGate: true });
    await committedBatch.commit();

    // Replay over JSON wire history + Branch apply()
    const fullWireHistory = JSON.parse(JSON.stringify(sb.history()));
    const replayCommitted = replay(fullWireHistory, MULTI_WRITE_RULES, {}, snapshotDocuments(sb));
    expect(replayCommitted.divergences).toEqual([]);

    const branchEvents = JSON.parse(JSON.stringify(sb.history().slice(postSeedHistoryIndex)));
    const branch = await fork(baseState);
    apply(branch, branchEvents);
    expect(snapshotDocuments(branch.sandbox)).toEqual(snapshotDocuments(sb));

    // 2. Rolled-back multi-write batch (gate denied) exercises uncommitted sequential projection in deriveRulesTestCases / verifyFixture
    const rolledBackBatch = writeBatch(db);
    rolledBackBatch.set(doc(db, 'items', 'createUpdate'), {
      owner: 'u1',
      count: 1,
      tags: ['a'],
      temp: 'drop-me',
    });
    rolledBackBatch.update(doc(db, 'items', 'createUpdate'), {
      count: increment(2),
      tags: arrayUnion('b'),
      temp: deleteField(),
    });
    rolledBackBatch.set(doc(db, 'items', 'gate'), { allowGate: false });
    await expect(rolledBackBatch.commit()).rejects.toThrow();

    const fixture = parseVerifyFixture(
      JSON.parse(
        JSON.stringify(
          buildVerifyFixture({
            sandbox: sb,
            firestoreRules: MULTI_WRITE_RULES,
          }),
        ),
      ),
    );
    const derived = deriveRulesTestCases(fixture);
    const deleteSetCases = derived.testCases.filter((tc) => tc.path === 'items/deleteSet');
    expect(deleteSetCases).toHaveLength(2);
    for (const tc of deleteSetCases) {
      // delete -> set on an existing doc collapses to a net update (no
      // standalone delete case with leaked request.resource data).
      expect(tc.method).toBe('update');
      expect(tc.resource).toEqual({ ownerId: 'u1', legacy: 'old' });
      expect(tc.data).toEqual({ ownerId: 'u1', reborn: true });
    }

    const sameVerify = await verifyFixture(fixture, {
      rules: { firestore: MULTI_WRITE_RULES },
    });
    expect(sameVerify.services.firestore?.divergences).toEqual([]);
    expect(sameVerify.ok).toBe(true);

    const tightenedVerify = await verifyFixture(fixture, {
      rules: { firestore: TIGHTENED_COUNT_RULES },
    });
    expect(tightenedVerify.ok).toBe(false);
    expect(tightenedVerify.services.firestore?.divergences.some((d) => d.kind === 'now-denied')).toBe(
      true,
    );
  });

});
