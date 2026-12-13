/**
 * Served SharedWorker and Node-hosted parity for #1382 same-path atomic
 * collapse, plus uncommitted delete-then-merge projection in verifyFixture.
 */
import { describe, expect, it } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { seedDocuments, setRules } from 'pyric/sandbox/firestore';
import { doc as ipDoc, getFirestore as ipGetFirestore, writeBatch as ipWriteBatch } from 'pyric/firestore';
import {
  buildVerifyFixture,
  deriveRulesTestCases,
  parseVerifyFixture,
  verifyFixture,
} from '../../../src/verify/index.js';
import {
  createServedRulesReplaySession,
  type ServedPlaneKind,
} from './oracle-captures/firestore-rules-and-query-proof-support.ts';
import { restoreSharedWorker } from './oracle-captures/support.ts';

restoreSharedWorker();

const RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /deleteOnly/{id} {
      allow read: if true;
      allow create, update: if false;
      allow delete: if request.auth != null;
    }
    match /noDelete/{id} {
      allow read: if true;
      allow create, update: if request.auth != null;
      allow delete: if false;
    }
    match /updateOnly/{id} {
      allow read: if true;
      allow create, delete: if false;
      allow update: if request.auth != null
        && resource.data.owner == request.auth.uid
        && request.resource.data.owner == request.auth.uid
        && !('stale' in request.resource.data);
    }
  }
}`;

for (const plane of ['SharedWorker', 'Node host'] as const satisfies readonly ServedPlaneKind[]) {
  describe(`#1382 atomic same-path collapse (served ${plane})`, () => {
    it('collapses set-then-delete and delete-then-set for batchCommit and txnCommit', async () => {
      const session = await createServedRulesReplaySession(plane, RULES, {
        'deleteOnly/ex': { v: 1 },
        'noDelete/ex': { v: 1 },
        'updateOnly/b': { owner: 'u1', stale: true },
        'updateOnly/tx': { owner: 'u1', stale: true },
      });
      try {
        const db = await session.openClient({ uid: 'u1' });
        const w = session.worker;

        const allowDel = w.writeBatch(db);
        allowDel.set(w.doc(db, 'deleteOnly/new'), { v: 2 });
        allowDel.delete(w.doc(db, 'deleteOnly/new'));
        allowDel.set(w.doc(db, 'deleteOnly/ex'), { v: 2 });
        allowDel.delete(w.doc(db, 'deleteOnly/ex'));
        await allowDel.commit();
        expect((await w.getDoc(w.doc(db, 'deleteOnly/ex'))).exists()).toBe(false);

        const denyDel = w.writeBatch(db);
        denyDel.set(w.doc(db, 'noDelete/new'), { v: 1 });
        denyDel.delete(w.doc(db, 'noDelete/new'));
        await expect(denyDel.commit()).rejects.toMatchObject({ code: 'permission-denied' });

        await expect(w.runTransaction(db, async (tx) => {
          const ref = w.doc(db, 'noDelete/ex');
          await tx.get(ref);
          tx.set(ref, { v: 9 });
          tx.delete(ref);
        })).rejects.toMatchObject({ code: 'permission-denied' });
        expect((await w.getDoc(w.doc(db, 'noDelete/ex'))).data()).toEqual({ v: 1 });

        const reborn = w.writeBatch(db);
        reborn.delete(w.doc(db, 'updateOnly/b'));
        reborn.set(w.doc(db, 'updateOnly/b'), { owner: 'u1', fresh: 1 }, { merge: true });
        await reborn.commit();
        expect((await w.getDoc(w.doc(db, 'updateOnly/b'))).data()).toEqual({ owner: 'u1', fresh: 1 });

        await w.runTransaction(db, async (tx) => {
          const ref = w.doc(db, 'updateOnly/tx');
          await tx.get(ref);
          tx.delete(ref);
          tx.set(ref, { owner: 'u1', fresh: 2 });
        });
        expect((await w.getDoc(w.doc(db, 'updateOnly/tx'))).data()).toEqual({ owner: 'u1', fresh: 2 });

        const badOrder = w.writeBatch(db);
        badOrder.delete(w.doc(db, 'noDelete/ex'));
        badOrder.update(w.doc(db, 'noDelete/ex'), { v: 2 });
        await expect(badOrder.commit()).rejects.toMatchObject({ code: 'invalid-argument' });
      } finally {
        await session.cleanup();
      }
    });
  });
}

describe('#1382 verifyFixture uncommitted projection for collapsed delete-then-merge', () => {
  it('reconstructs null intra-batch prior after delete op even when collapsed method is update', async () => {
    const sb = initializeSandbox({ projectId: 'a11-verify' });
    try {
      setRules(sb, RULES);
      seedDocuments(sb, { 'updateOnly/x': { owner: 'u1', stale: true } });
      const db = ipGetFirestore(sb.withAuth({ uid: 'u1', token: {} }));

      const batch = ipWriteBatch(db);
      batch.delete(ipDoc(db, 'updateOnly/x'));
      batch.set(ipDoc(db, 'updateOnly/x'), { owner: 'u1', fresh: true }, { merge: true });
      batch.delete(ipDoc(db, 'noDelete/blocker'));
      await expect(batch.commit()).rejects.toMatchObject({ code: 'permission-denied' });

      const fixture = parseVerifyFixture(
        JSON.parse(JSON.stringify(buildVerifyFixture({ sandbox: sb, firestoreRules: RULES }))),
      );
      const derived = deriveRulesTestCases(fixture);
      const updateCases = derived.testCases.filter((tc) => tc.path === 'updateOnly/x');
      expect(updateCases).toHaveLength(2);
      for (const tc of updateCases) {
        expect(tc.method).toBe('update');
        expect(tc.expectation).toBe('ALLOW');
        expect(tc.data).toEqual({ owner: 'u1', fresh: true });
      }

      const verified = await verifyFixture(fixture, { rules: { firestore: RULES } });
      expect(verified.services.firestore?.divergences).toEqual([]);
      expect(verified.ok).toBe(true);
    } finally {
      await sb.dispose();
    }
  });
});
