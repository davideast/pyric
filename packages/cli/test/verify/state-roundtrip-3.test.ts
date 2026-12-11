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
  it('separates structural write-preparation errors from genuine Security Rules denials across operation records, deriveRulesTestCases, and verifyFixture', async () => {
    const STRICT_RULES = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/{id} {',
      '      allow read, create, delete: if request.auth != null;',
      "      allow update: if request.auth != null && request.resource.data.role == 'member';",
      '    }',
      '  }',
      '}',
    ].join('\n');

    const PERMISSIVE_RULES = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /{document=**} {',
      '      allow read, write: if true;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sbStructuralOnly = initializeSandbox();
    setRules(sbStructuralOnly, STRICT_RULES);
    seedDocuments(sbStructuralOnly, {
      'items/a': { role: 'member', count: 1 },
      'items/b': { role: 'member', count: 2 },
    });
    const dbStructural = getFirestore(sbStructuralOnly.withAuth({ uid: 'u1', token: {} }));

    const invalidBatch = writeBatch(dbStructural);
    invalidBatch.delete(doc(dbStructural, 'items', 'a'));
    invalidBatch.update(doc(dbStructural, 'items', 'a'), { role: 'member', count: 5 });
    await expect(invalidBatch.commit()).rejects.toMatchObject({ code: 'invalid-argument' });

    await expect(
      runTransaction(dbStructural, async (tx) => {
        tx.delete(doc(dbStructural, 'items', 'b'));
        tx.update(doc(dbStructural, 'items', 'b'), { role: 'member', count: 9 });
      }),
    ).rejects.toMatchObject({ code: 'invalid-argument' });

    const structuralRecords = sbStructuralOnly
      .history()
      .map(toOperationRecord)
      .filter((rec): rec is NonNullable<typeof rec> => rec !== null);
    expect(structuralRecords).toHaveLength(2);
    for (const rec of structuralRecords) {
      expect(rec.rules).toEqual({ kind: 'not-evaluated', reason: 'runtime-error' });
    }

    const structuralFixture = parseVerifyFixture(
      JSON.parse(
        JSON.stringify(
          buildVerifyFixture({
            sandbox: sbStructuralOnly,
            firestoreRules: STRICT_RULES,
          }),
        ),
      ),
    );
    expect(deriveRulesTestCases(structuralFixture).testCases).toEqual([]);

    const structuralUnderPermissive = await verifyFixture(structuralFixture, {
      rules: { firestore: PERMISSIVE_RULES },
    });
    expect(structuralUnderPermissive.services.firestore?.divergences).toEqual([]);
    expect(structuralUnderPermissive.ok).toBe(true);

    const dbMixed = getFirestore(sbStructuralOnly.withAuth({ uid: 'u1', token: {} }));
    await expect(
      updateDoc(doc(dbMixed, 'items', 'a'), { role: 'escalated-admin' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });

    const mixedFixture = parseVerifyFixture(
      JSON.parse(
        JSON.stringify(
          buildVerifyFixture({
            sandbox: sbStructuralOnly,
            firestoreRules: STRICT_RULES,
          }),
        ),
      ),
    );
    const mixedCases = deriveRulesTestCases(mixedFixture).testCases;
    expect(mixedCases).toHaveLength(1);
    expect(mixedCases[0]).toMatchObject({
      method: 'update',
      path: 'items/a',
      expectation: 'DENY',
    });

    const mixedPermissive = await verifyFixture(mixedFixture, {
      rules: { firestore: PERMISSIVE_RULES },
    });
    expect(mixedPermissive.ok).toBe(false);
    expect(mixedPermissive.services.firestore?.divergences).toHaveLength(1);
    expect(mixedPermissive.services.firestore?.divergences[0]).toMatchObject({
      kind: 'now-allowed',
      method: 'update',
      path: 'items/a',
    });
  });

  it('verifies Storage-only fixtures backed by seeded or empty Firestore stores for firestore.get() and firestore.exists() without requiring firestore.rules', async () => {
    const STORAGE_CROSS_SERVICE_RULES = [
      "rules_version = '2';",
      'service firebase.storage {',
      '  match /b/{bucket}/o {',
      '    match /orgs/{orgId}/{fileName} {',
      '      allow read, write: if request.auth != null',
      '        && firestore.exists(/databases/(default)/documents/orgs/$(orgId))',
      '        && firestore.get(/databases/(default)/documents/orgs/$(orgId)).data.owner == request.auth.uid;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const TIGHTENED_STORAGE_RULES = STORAGE_CROSS_SERVICE_RULES.replace(
      '.data.owner == request.auth.uid',
      ".data.owner == 'nobody'",
    );

    const sb = initializeSandbox();
    seedDocuments(sb, {
      'orgs/o1': { owner: 'u1' },
      'orgs/o2': { owner: 'u2' },
    });

    // Also trigger a non-rules Firestore write-prep runtime error to verify fixtureVerifiableServices delegates to rulesDispositionFor
    const dbPrepErr = getFirestore(sb.withAuth({ uid: 'u1', token: {} }));
    const prepErrBatch = writeBatch(dbPrepErr);
    prepErrBatch.delete(doc(dbPrepErr, 'orgs', 'o1'));
    prepErrBatch.update(doc(dbPrepErr, 'orgs', 'o1'), { owner: 'u1' });
    await expect(prepErrBatch.commit()).rejects.toMatchObject({ code: 'invalid-argument' });

    const dbName = uniqueStorageDb('cross-service');
    const storageU1 = getStorageSandbox(sb.withAuth({ uid: 'u1', token: {} }), {
      dbName,
      rules: STORAGE_CROSS_SERVICE_RULES,
    });

    await uploadString(storageRef(storageU1, 'orgs/o1/report.txt'), 'quarterly-summary');
    const downloaded = await getBytes(storageRef(storageU1, 'orgs/o1/report.txt'));
    expect(new TextDecoder().decode(downloaded)).toBe('quarterly-summary');
    await expect(
      uploadString(storageRef(storageU1, 'orgs/o2/forbidden.txt'), 'blocked'),
    ).rejects.toMatchObject({ code: 'storage/unauthorized' });

    const fixture = parseVerifyFixture(
      JSON.parse(
        JSON.stringify(
          buildVerifyFixture({
            sandbox: sb,
            storageRules: STORAGE_CROSS_SERVICE_RULES,
          }),
        ),
      ),
    );

    expect(fixtureVerifiableServices(fixture)).toEqual(['storage']);

    const sameVerify = await verifyFixture(fixture, {
      rules: { storage: STORAGE_CROSS_SERVICE_RULES },
    });
    expect(sameVerify.ok).toBe(true);
    expect(sameVerify.services.firestore).toBeUndefined();
    expect(sameVerify.services.storage?.divergences).toEqual([]);

    const tightenedVerify = await verifyFixture(fixture, {
      rules: { storage: TIGHTENED_STORAGE_RULES },
    });
    expect(tightenedVerify.ok).toBe(false);
    expect(tightenedVerify.services.storage?.divergences.some((d) => d.kind === 'now-denied')).toBe(
      true,
    );

    // Empty Firestore store ({}): !firestore.exists(...) on missing doc evaluates true rather than throwing unsupported
    const EMPTY_FS_STORAGE_RULES = [
      "rules_version = '2';",
      'service firebase.storage {',
      '  match /b/{bucket}/o {',
      '    match /items/{id} {',
      '      allow read, write: if request.auth != null',
      '        && !firestore.exists(/databases/(default)/documents/users/$(request.auth.uid));',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sbEmpty = initializeSandbox();
    const storageEmpty = getStorageSandbox(sbEmpty.withAuth({ uid: 'u1', token: {} }), {
      dbName: uniqueStorageDb('empty-fs'),
      rules: EMPTY_FS_STORAGE_RULES,
    });
    await uploadString(storageRef(storageEmpty, 'items/a.txt'), 'allowed-when-unblocked');

    const emptyFixture = parseVerifyFixture(
      JSON.parse(
        JSON.stringify(
          buildVerifyFixture({
            sandbox: sbEmpty,
            storageRules: EMPTY_FS_STORAGE_RULES,
          }),
        ),
      ),
    );
    expect(emptyFixture.services.firestore).toBeUndefined();
    const emptyVerify = await verifyFixture(emptyFixture, {
      rules: { storage: EMPTY_FS_STORAGE_RULES },
    });
    expect(emptyVerify.ok).toBe(true);
    expect(emptyVerify.services.storage?.divergences).toEqual([]);
  });

  it('distinguishes map.get() / resource.data.get() method calls, comments, and strings from document lookups and fails closed on unresolved 2+modules imports', async () => {
    const MAP_GET_NON_LOOKUP_RULES = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    // get(/databases/$(database)/documents/orgs/o1)',
      '    /* exists(/databases/$(database)/documents/orgs/o1) */',
      '    match /items/{id} {',
      '      allow create, update: if request.auth != null',
      "        && request.resource.data.get('kind', 'none') != 'get(/databases/(default)/documents/orgs/o1)'",
      "        && request.resource.data.meta.get('tier', 'free') == 'pro';",
      '      allow get: if request.auth != null',
      "        && resource.data.get('owner', '') == request.auth.uid;",
      '    }',
      '  }',
      '}',
    ].join('\n');

    const REAL_GET_AFTER_RULES = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/{id} {',
      '      allow get, create, update: if request.auth != null',
      '        && existsAfter(/databases/$(database)/documents/items/$(id));',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const UNRESOLVABLE_MODULAR_RULES = [
      "rules_version = '2+modules';",
      "import { canAccessOrg } from './org_helpers.rules';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/{id} {',
      '      allow get, create, update: if canAccessOrg(id);',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sb = initializeSandbox();
    setRules(sb, MAP_GET_NON_LOOKUP_RULES);
    const db = getFirestore(sb.withAuth({ uid: 'u1', token: {} }));
    await setDoc(doc(db, 'items', 'i1'), {
      owner: 'u1',
      kind: 'item',
      meta: { tier: 'pro' },
    });
    await getDoc(doc(db, 'items', 'i1'));

    const rawFixture = JSON.parse(
      JSON.stringify(
        buildVerifyFixture({
          sandbox: sb,
          firestoreRules: MAP_GET_NON_LOOKUP_RULES,
        }),
      ),
    );
    for (const ev of rawFixture.events) {
      delete ev.rulesEvidence;
      ev.rulesEvidenceExpired = true;
    }
    const fixture = parseVerifyFixture(rawFixture);

    const nonLookupDerived = deriveRulesTestCases(fixture);
    expect(nonLookupDerived.ok).toBe(true);
    expect(nonLookupDerived.unsupportedEvents).toEqual([]);
    expect(nonLookupDerived.testCases).toHaveLength(2);

    const lookupFixture = parseVerifyFixture({
      ...rawFixture,
      services: {
        ...rawFixture.services,
        firestore: {
          ...rawFixture.services.firestore,
          rules: { format: 'firestore.rules', source: REAL_GET_AFTER_RULES },
        },
      },
    });
    const lookupDerived = deriveRulesTestCases(lookupFixture);
    expect(lookupDerived.ok).toBe(false);
    expect(lookupDerived.testCases).toEqual([]);
    expect(lookupDerived.unsupportedEvents).toHaveLength(2);

    // Unresolvable 2+modules relative imports (and malformed module headers with top-level import) fail closed
    for (const modularSource of [
      UNRESOLVABLE_MODULAR_RULES,
      "import { canAccessOrg } from './org_helpers.rules';\nservice cloud.firestore { broken",
    ]) {
      const unresolvedModularFixture = parseVerifyFixture({
        ...rawFixture,
        services: {
          ...rawFixture.services,
          firestore: {
            ...rawFixture.services.firestore,
            rules: { format: 'firestore.rules', source: modularSource },
          },
        },
      });
      const unresolvedModularDerived = deriveRulesTestCases(unresolvedModularFixture);
      expect(unresolvedModularDerived.ok).toBe(false);
      expect(unresolvedModularDerived.testCases).toEqual([]);
      expect(unresolvedModularDerived.unsupportedEvents).toHaveLength(2);
    }

    const verified = await verifyFixture(fixture, {
      rules: { firestore: MAP_GET_NON_LOOKUP_RULES },
    });
    expect(verified.ok).toBe(true);
    expect(verified.services.firestore?.divergences).toEqual([]);
  });
});
