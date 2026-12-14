/**
 * Regression coverage for #1339: Firestore `pyric verify` replay fidelity.
 *
 * Covers:
 * - FS2-RPL-2b: recording rules-evaluated `requestTime` on `RequestEvent.request`
 *   across single writes, batches, transactions, and reads; using it in
 *   `buildTestCase`; and emitting a once-per-run note for older recordings.
 * - FS2-COV-1b: mapping unprovable list queries to `kind: 'unsupported'` rather
 *   than folding them into `'DENY'`.
 * - FS2-SIM-10 (verify half): recording `writeMode` on write request events and
 *   emitting explicit `writeMode` unconditionally on derived write test cases.
 * - Worker bridge parity: `requestTime` and `writeMode` cross the worker event
 *   stream unchanged.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { initializeSandbox, type RequestEvent, type WriteSandboxEvent } from 'pyric/sandbox';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  increment,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'pyric/firestore';
import { seedDocuments, setRules } from 'pyric/sandbox/firestore';
import { buildApiTestCase, SimulateFirestoreRulesHandler } from 'pyric/rules/internal';
import * as workerClient from '../../src/serve/worker/client.js';
import { connectClient } from '../serve/worker/integration-support.js';
import { runVerify } from '../../src/cli/verify.js';
import { parseArgs } from '../../src/cli/parse-args.js';
import {
  buildVerifyFixture,
  deriveRulesTestCases,
  verifyFixture,
  type PyricVerifyFixture,
} from '../../src/verify/index.js';

const SERVER_TIME_RULES = [
  "rules_version = '2';",
  'service cloud.firestore {',
  '  match /databases/{database}/documents {',
  '    match /items/{id} {',
  '      allow read: if request.auth != null;',
  '      allow create, update: if request.auth != null',
  '        && request.resource.data.stampedAt == request.time;',
  '      allow delete: if request.auth != null;',
  '    }',
  '    match /audit/{id} {',
  '      allow create, update: if request.auth != null',
  '        && getAfter(/databases/$(database)/documents/items/b1).data.stampedAt == request.time;',
  '    }',
  '  }',
  '}',
].join('\n');

function isoFromWriteRequestTime(event: WriteSandboxEvent): string {
  const millis = event.requestTime.seconds * 1000 + Math.floor(event.requestTime.nanoseconds / 1e6);
  return new Date(millis).toISOString();
}

describe('pyric verify Firestore recorded request fidelity (#1339)', () => {
  it('records rules-evaluated requestTime across writes, batches, transactions, and reads, and verifies serverTimestamp() == request.time even when event.at drifts (FS2-RPL-2b)', async () => {
    const sb = initializeSandbox();
    setRules(sb, SERVER_TIME_RULES);
    const db = getFirestore(sb.withAuth({ uid: 'alice', token: {} }));

    // Single write with a non-trivial payload and serverTimestamp().
    const bulk: Record<string, string> = {};
    for (let i = 0; i < 400; i++) bulk[`k${i}`] = 'x'.repeat(200);
    await setDoc(doc(db, 'items', 'single'), { stampedAt: serverTimestamp(), bulk });

    // Batch write with serverTimestamp() + getAfter() == request.time.
    const batch = writeBatch(db);
    batch.set(doc(db, 'items', 'b1'), { stampedAt: serverTimestamp(), kind: 'batch' });
    batch.set(doc(db, 'audit', 'a1'), { ok: true });
    await batch.commit();

    // Transaction with tx.get() + tx.update() + serverTimestamp().
    await runTransaction(db, async (tx) => {
      await tx.get(doc(db, 'items', 'single'));
      tx.update(doc(db, 'items', 'single'), { stampedAt: serverTimestamp() });
    });

    // User getDoc, getDocs, and deleteDoc.
    await getDoc(doc(db, 'items', 'single'));
    await getDocs(collection(db, 'items'));
    const unsub = onSnapshot(doc(db, 'items', 'b1'), () => {});
    unsub();
    await deleteDoc(doc(db, 'items', 'b1'));

    const fixture = JSON.parse(
      JSON.stringify(buildVerifyFixture({ sandbox: sb, firestoreRules: SERVER_TIME_RULES })),
    ) as PyricVerifyFixture;

    const requestEvents = fixture.events.filter(
      (event): event is RequestEvent => event.kind === 'request',
    );
    expect(requestEvents.length).toBeGreaterThanOrEqual(7);
    for (const req of requestEvents) {
      expect(typeof req.request?.requestTime).toBe('string');
      expect(Number.isNaN(Date.parse(req.request!.requestTime!))).toBe(false);
    }

    // Every committed write's paired request event records the exact instant
    // that resolved serverTimestamp(), even when event.at advances afterwards.
    const singleWrite = fixture.events.find(
      (e): e is WriteSandboxEvent => e.kind === 'write' && e.path === 'items/single' && e.method === 'set',
    );
    const singleReq = requestEvents.find((e) => e.path === 'items/single' && e.method === 'set');
    expect(singleWrite).toBeDefined();
    expect(singleReq?.request?.requestTime).toBe(isoFromWriteRequestTime(singleWrite!));

    // Simulate wall-clock advance between serverTime pinning and event.at capture.
    const driftedFixture = JSON.parse(JSON.stringify(fixture)) as PyricVerifyFixture;
    for (const event of driftedFixture.events) {
      if (event.kind === 'request') {
        event.at += 25;
      }
    }

    const derived = deriveRulesTestCases(driftedFixture, { mockReads: 'omit' });
    const derivedSingle = derived.testCases.find(
      (tc) => tc.path === 'items/single' && tc.method === 'create',
    );
    expect(derivedSingle?.requestTime).toBe(singleReq?.request?.requestTime);
    expect(derived.warnings.some((w) => w.code === 'LEGACY_RECORDING')).toBe(false);

    const verified = await verifyFixture(driftedFixture, {
      rules: { firestore: SERVER_TIME_RULES },
    });
    expect(verified.services.firestore?.divergences).toEqual([]);
    expect(verified.ok).toBe(true);
    expect(verified.services.firestore?.notes).toBeUndefined();
  });

  it('falls back to event.at with a single once-per-run note on older recordings lacking requestTime/writeMode (FS2-RPL-2b)', async () => {
    const simpleRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /notes/{id} {',
      "      allow read, write: if request.auth != null && request.auth.uid == 'alice';",
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sb = initializeSandbox();
    setRules(sb, simpleRules);
    const db = getFirestore(sb.withAuth({ uid: 'alice', token: {} }));
    await setDoc(doc(db, 'notes', 'n1'), { body: 'first' });
    await updateDoc(doc(db, 'notes', 'n1'), { body: 'second' });
    await getDoc(doc(db, 'notes', 'n1'));

    const legacyFixture = JSON.parse(
      JSON.stringify(buildVerifyFixture({ sandbox: sb, firestoreRules: simpleRules })),
    ) as PyricVerifyFixture;

    // Strip the newly captured requestTime and writeMode fields to simulate a pre-#1339 recording.
    for (const event of legacyFixture.events) {
      if (event.kind === 'request' && event.request) {
        delete event.request.requestTime;
        delete event.request.writeMode;
      }
    }

    const derived = deriveRulesTestCases(legacyFixture);
    expect(derived.derived.length).toBeGreaterThanOrEqual(3);
    expect(derived.derived.every((item) => item.legacyFallback === true)).toBe(true);
    const legacyWarnings = derived.warnings.filter((w) => w.code === 'LEGACY_RECORDING');
    expect(legacyWarnings).toHaveLength(1);
    expect(legacyWarnings[0]?.message).toContain('older recording');

    const verified = await verifyFixture(legacyFixture, {
      rules: { firestore: simpleRules },
    });
    expect(verified.ok).toBe(true);
    expect(verified.services.firestore?.divergences).toEqual([]);
    expect(verified.services.firestore?.notes).toHaveLength(1);
    expect(verified.services.firestore?.notes?.[0]).toContain('older recording');
    expect(verified.services.firestore?.engines?.sandbox?.notes).toEqual(
      verified.services.firestore?.notes,
    );
  });

  it('maps unprovable list queries to kind: unsupported rather than folding them into DENY (FS2-COV-1b)', async () => {
    // 1. Captured DENY due to an unprovable range predicate: verify must surface
    //    `unsupported`, not silently match DENY == DENY.
    const rangeRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /scores/{id} {',
      '      allow list: if request.auth != null && resource.data.points > 10;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sbDenied = initializeSandbox();
    setRules(sbDenied, rangeRules);
    seedDocuments(sbDenied, { 'scores/s1': { points: 20 } });
    const dbDenied = getFirestore(sbDenied.withAuth({ uid: 'alice', token: {} }));
    await expect(
      getDocs(query(collection(dbDenied, 'scores'), where('points', '>', 10))),
    ).rejects.toThrow();

    const deniedListFixture = JSON.parse(
      JSON.stringify(buildVerifyFixture({ sandbox: sbDenied, firestoreRules: rangeRules })),
    ) as PyricVerifyFixture;
    const deniedVerify = await verifyFixture(deniedListFixture, {
      rules: { firestore: rangeRules },
    });
    expect(deniedVerify.ok).toBe(false);
    expect(deniedVerify.services.firestore?.divergences).toContainEqual(
      expect.objectContaining({
        service: 'firestore',
        kind: 'unsupported',
        method: 'list',
        path: 'scores',
      }),
    );

    // 2. Captured ALLOW list whose candidate rules become UNPROVABLE -> `unsupported`,
    //    while candidate rules that explicitly deny (`if false`) remain `now-denied`.
    const openListRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /posts/{id} {',
      "      allow read: if resource.data.visibility == 'public';",
      '    }',
      '  }',
      '}',
    ].join('\n');
    const tightenedUnprovable = openListRules.replace(
      "resource.data.visibility == 'public'",
      "resource.data.visibility == 'public' && resource.data.tenantId == 'acme'",
    );
    const explicitDeny = openListRules.replace(
      "resource.data.visibility == 'public'",
      'false',
    );

    const sbAllowed = initializeSandbox();
    setRules(sbAllowed, openListRules);
    seedDocuments(sbAllowed, { 'posts/p1': { visibility: 'public', tenantId: 'acme' } });
    const dbAllowed = getFirestore(sbAllowed.withAuth({ uid: 'alice', token: {} }));
    await getDocs(query(collection(dbAllowed, 'posts'), where('visibility', '==', 'public')));

    const allowedListFixture = JSON.parse(
      JSON.stringify(buildVerifyFixture({ sandbox: sbAllowed, firestoreRules: openListRules })),
    ) as PyricVerifyFixture;

    const unprovableVerify = await verifyFixture(allowedListFixture, {
      rules: { firestore: tightenedUnprovable },
    });
    expect(unprovableVerify.ok).toBe(false);
    const unsupportedDivs = (unprovableVerify.services.firestore?.divergences ?? []).filter(
      (d) => d.kind === 'unsupported' && d.method === 'list' && d.path === 'posts',
    );
    expect(unsupportedDivs.length).toBeGreaterThanOrEqual(1);
    expect(unsupportedDivs[0]?.reason).toContain('tenantId');

    const explicitDenyVerify = await verifyFixture(allowedListFixture, {
      rules: { firestore: explicitDeny },
    });
    expect(explicitDenyVerify.ok).toBe(false);
    expect(explicitDenyVerify.services.firestore?.divergences).toContainEqual(
      expect.objectContaining({
        service: 'firestore',
        kind: 'now-denied',
        method: 'list',
        path: 'posts',
      }),
    );
  });

  it('records writeMode on write request events and emits explicit writeMode unconditionally on all derived write cases (FS2-SIM-10)', async () => {
    const rules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/{id} {',
      '      allow create: if request.auth != null && request.resource.data.owner == request.auth.uid;',
      '      allow update: if request.auth != null',
      '        && resource.data.owner == request.auth.uid',
      '        && request.resource.data.owner == resource.data.owner',
      "        && !('forbidden' in request.resource.data);",
      '      allow delete: if request.auth != null && resource.data.owner == request.auth.uid;',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sb = initializeSandbox();
    setRules(sb, rules);
    const db = getFirestore(sb.withAuth({ uid: 'alice', token: {} }));

    // Allowed create, allowed update (with deleteField), allowed merge set, allowed replacing set, allowed delete.
    await setDoc(doc(db, 'items', 'i1'), { owner: 'alice', count: 1, temp: 'drop', meta: { a: 1 } });
    await updateDoc(doc(db, 'items', 'i1'), { temp: deleteField(), 'meta.b': 2, count: increment(2) });
    await setDoc(doc(db, 'items', 'i1'), { meta: { c: 3 } }, { merge: true });
    await setDoc(doc(db, 'items', 'i1'), { owner: 'alice', count: 10 });
    // Denied update + denied replacing set + denied merge set.
    await expect(updateDoc(doc(db, 'items', 'i1'), { forbidden: true })).rejects.toThrow();
    await expect(setDoc(doc(db, 'items', 'i1'), { count: 99 })).rejects.toThrow();
    await expect(setDoc(doc(db, 'items', 'i1'), { forbidden: true }, { merge: true })).rejects.toThrow();
    await deleteDoc(doc(db, 'items', 'i1'));

    const fixture = JSON.parse(
      JSON.stringify(buildVerifyFixture({ sandbox: sb, firestoreRules: rules })),
    ) as PyricVerifyFixture;

    const writeReqs = fixture.events.filter(
      (e): e is RequestEvent => e.kind === 'request' && e.method !== 'get' && e.method !== 'list',
    );
    expect(writeReqs.map((e) => e.request?.writeMode)).toEqual([
      { kind: 'create' },
      { kind: 'update' },
      { kind: 'set', merge: true },
      { kind: 'set', merge: false },
      { kind: 'update' },
      { kind: 'set', merge: false },
      { kind: 'set', merge: true },
      { kind: 'delete' },
    ]);

    const derived = deriveRulesTestCases(fixture);
    expect(derived.unsupportedEvents).toEqual([]);
    const writeCases = derived.testCases.filter(
      (tc) => tc.method === 'create' || tc.method === 'update' || tc.method === 'delete',
    );
    expect(writeCases).toHaveLength(8);
    for (const tc of writeCases) {
      expect(tc.writeMode).toBeDefined();
    }

    // Allowed update that deleted `temp` carries explicit writeMode `{ kind: 'set', merge: false }`
    // so both the local simulator and Rules Test API wire projection keep `temp` absent.
    const allowedUpdateCase = writeCases[1]!;
    expect(allowedUpdateCase.expectation).toBe('ALLOW');
    expect(allowedUpdateCase.method).toBe('update');
    expect(allowedUpdateCase.writeMode).toEqual({ kind: 'set', merge: false });
    const apiCase = buildApiTestCase(allowedUpdateCase);
    const apiResourceFields = (
      apiCase.request.resource as { data?: Record<string, unknown> } | undefined
    )?.data;
    expect(apiResourceFields).toBeDefined();
    expect(Object.hasOwn(apiResourceFields!, 'temp')).toBe(false);

    const sim = new SimulateFirestoreRulesHandler().simulate(rules, writeCases);
    expect(sim.success).toBe(true);
    if (sim.success) {
      expect(sim.data.failed).toBe(0);
    }
  });

  it('propagates requestTime and writeMode unchanged across the worker bridge event stream', async () => {
    const prevSW = (globalThis as { SharedWorker?: unknown }).SharedWorker;
    try {
      const { db } = await connectClient();
      const auth = workerClient.getAuth(db);
      await workerClient.createUserWithEmailAndPassword(auth, 'verify-bridge@example.com', 'pw123456');

      const itemRef = workerClient.doc(db, 'notes/w1');
      await workerClient.setDoc(itemRef, {
        uid: auth.currentUser!.uid,
        stampedAt: workerClient.serverTimestamp(),
      });
      await workerClient.updateDoc(itemRef, { label: 'updated' });

      const events = await workerClient.eventHistory(db);
      const writeReqs = events.filter(
        (e): e is RequestEvent =>
          e.kind === 'request' && e.path === 'notes/w1' && (e.method === 'set' || e.method === 'update'),
      );
      expect(writeReqs).toHaveLength(2);
      expect(typeof writeReqs[0]?.request?.requestTime).toBe('string');
      expect(writeReqs[0]?.request?.writeMode).toEqual({ kind: 'create' });
      expect(typeof writeReqs[1]?.request?.requestTime).toBe('string');
      expect(writeReqs[1]?.request?.writeMode).toEqual({ kind: 'update' });
    } finally {
      (globalThis as { SharedWorker?: unknown }).SharedWorker = prevSW;
    }
  });

  it('prints the legacy recording note once per CLI pyric verify run and omits it for fresh captures', async () => {
    const simpleRules = [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /notes/{id} {',
      "      allow read, write: if request.auth != null && request.auth.uid == 'alice';",
      '    }',
      '  }',
      '}',
    ].join('\n');

    const sb = initializeSandbox();
    setRules(sb, simpleRules);
    const db = getFirestore(sb.withAuth({ uid: 'alice', token: {} }));
    await setDoc(doc(db, 'notes', 'n1'), { body: 'a' });
    await updateDoc(doc(db, 'notes', 'n1'), { body: 'b' });

    const freshFixture = JSON.parse(
      JSON.stringify(buildVerifyFixture({ sandbox: sb, firestoreRules: simpleRules })),
    ) as PyricVerifyFixture;
    const legacyFixture = JSON.parse(JSON.stringify(freshFixture)) as PyricVerifyFixture;
    for (const event of legacyFixture.events) {
      if (event.kind === 'request' && event.request) {
        delete event.request.requestTime;
        delete event.request.writeMode;
      }
    }

    const dir = mkdtempSync(join(tmpdir(), 'pyric-verify-legacy-note-'));
    const prevCwd = process.cwd();
    try {
      writeFileSync(join(dir, 'firestore.rules'), simpleRules, 'utf8');
      writeFileSync(join(dir, 'fresh.json'), JSON.stringify(freshFixture), 'utf8');
      writeFileSync(join(dir, 'legacy.json'), JSON.stringify(legacyFixture), 'utf8');
      process.chdir(dir);

      const captureCli = async (args: string[]): Promise<{ code: number; out: string }> => {
        let out = '';
        const origOut = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: unknown) => {
          out += String(chunk);
          return true;
        }) as typeof process.stdout.write;
        try {
          const code = await runVerify(parseArgs(['verify', ...args]));
          return { code, out };
        } finally {
          process.stdout.write = origOut;
        }
      };

      const freshRes = await captureCli(['fresh.json', '--rules', 'firestore=firestore.rules']);
      expect(freshRes.code).toBe(0);
      expect(freshRes.out).not.toContain('older recording');

      const legacyRes = await captureCli(['legacy.json', '--rules', 'firestore=firestore.rules']);
      expect(legacyRes.code).toBe(0);
      const matches = legacyRes.out.match(/older recording/g) ?? [];
      expect(matches).toHaveLength(1);
    } finally {
      process.chdir(prevCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
