import { describe, expect, it } from 'bun:test';
import { getClock, initializeSandbox } from 'pyric/sandbox';
import { seedDocuments, setRules } from 'pyric/sandbox/firestore';
import {
  Timestamp,
  deleteField,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  writeBatch,
} from 'pyric/firestore';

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
        && !('drop' in request.resource.data);
    }
    match /createOnly/{id} {
      allow read: if true;
      allow update, delete: if false;
      allow create: if request.auth != null
        && request.resource.data.owner == request.auth.uid
        && request.resource.data.ts == request.time;
    }
  }
}`;

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

describe('in-page modular writeBatch/runTransaction same-path collapse (#1382)', () => {
  it('routes set-then-delete to allow delete and delete-then-set/merge to net create/update', async () => {
    const sb = initializeSandbox({ projectId: 'a11-modular' });
    try {
      getClock(sb).set(Date.parse('2026-06-01T00:00:00Z'));
      setRules(sb, RULES);
      seedDocuments(sb, {
        'deleteOnly/ex': { v: 1 },
        'noDelete/ex': { v: 1 },
        'updateOnly/b': { owner: 'u1', drop: 'legacy', ts: 'old' },
        'updateOnly/tx': { owner: 'u1', drop: 'legacy' },
      });
      const db = getFirestore(sb.withAuth({ uid: 'u1', token: {} }));

      // Allow-delete deny-create/update: set+delete collapses to delete for new and existing.
      const allowDel = writeBatch(db);
      allowDel.set(doc(db, 'deleteOnly/new'), { v: 2, ts: serverTimestamp() });
      allowDel.delete(doc(db, 'deleteOnly/new'));
      allowDel.set(doc(db, 'deleteOnly/ex'), { v: 2 });
      allowDel.delete(doc(db, 'deleteOnly/ex'));
      await allowDel.commit();
      expect((await getDoc(doc(db, 'deleteOnly/new'))).exists()).toBe(false);
      expect((await getDoc(doc(db, 'deleteOnly/ex'))).exists()).toBe(false);

      // Deny-delete allow-create/update: set+delete and merge-with-deleteField+delete deny.
      const denyDel = writeBatch(db);
      denyDel.set(doc(db, 'noDelete/new'), { v: 1 });
      denyDel.delete(doc(db, 'noDelete/new'));
      await expectCode(denyDel.commit(), 'permission-denied');

      await expectCode(runTransaction(db, async (tx) => {
        const ref = doc(db, 'noDelete/ex');
        await tx.get(ref);
        tx.set(ref, { v: deleteField(), extra: 1 }, { merge: true });
        tx.delete(ref);
      }), 'permission-denied');
      expect((await getDoc(doc(db, 'noDelete/ex'))).data()).toEqual({ v: 1 });

      // delete-then-set on existing collapses to update, dropping stale fields.
      const rebornBatch = writeBatch(db);
      rebornBatch.delete(doc(db, 'updateOnly/b'));
      rebornBatch.set(doc(db, 'updateOnly/b'), { owner: 'u1', fresh: true }, { merge: true });
      await rebornBatch.commit();
      expect((await getDoc(doc(db, 'updateOnly/b'))).data()).toEqual({ owner: 'u1', fresh: true });

      // delete-then-set-then-merge(deleteField) in runTransaction.
      await runTransaction(db, async (tx) => {
        const ref = doc(db, 'updateOnly/tx');
        await tx.get(ref);
        tx.delete(ref);
        tx.set(ref, { owner: 'u1', drop: 'temp', ok: true });
        tx.set(ref, { drop: deleteField() }, { mergeFields: ['drop'] });
      });
      expect((await getDoc(doc(db, 'updateOnly/tx'))).data()).toEqual({ owner: 'u1', ok: true });

      // delete-then-set on missing collapses to create with serverTimestamp on request.resource.
      const createBatch = writeBatch(db);
      createBatch.delete(doc(db, 'createOnly/new'));
      createBatch.set(doc(db, 'createOnly/new'), { owner: 'u1', ts: serverTimestamp() });
      await createBatch.commit();
      const created = (await getDoc(doc(db, 'createOnly/new'))).data() as { owner: string; ts: Timestamp };
      expect(created.owner).toBe('u1');
      expect(created.ts).toBeInstanceOf(Timestamp);

      // update-then-set on missing reports not-found (collapsed update allowed; no create eval).
      const nfEnvRules = writeBatch(db);
      nfEnvRules.update(doc(db, 'noDelete/missing'), { v: 1 });
      nfEnvRules.set(doc(db, 'noDelete/missing'), { v: 2 });
      await expectCode(nfEnvRules.commit(), 'not-found');
    } finally {
      await sb.dispose();
    }
  });

  it('set with serverTimestamp then delete then set with serverTimestamp clears prior in pending previous view', async () => {
    const sb = initializeSandbox({ projectId: 'a11-pending' });
    try {
      setRules(sb, RULES);
      seedDocuments(sb, { 'updateOnly/p': { owner: 'u1', ts: 'seeded' } });
      const db = getFirestore(sb.withAuth({ uid: 'u1', token: {} }));
      const ref = doc(db, 'updateOnly/p');
      const seen: Array<{ pending: boolean; prev: unknown }> = [];
      const unsub = onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
        seen.push({
          pending: snap.metadata.hasPendingWrites,
          prev: (snap.data({ serverTimestamps: 'previous' }) as { ts?: unknown } | undefined)?.ts,
        });
      });
      await Promise.resolve();

      const batch = writeBatch(db);
      batch.set(ref, { owner: 'u1', ts: serverTimestamp() });
      batch.delete(ref);
      batch.set(ref, { owner: 'u1', ts: serverTimestamp() });
      await batch.commit();
      await Promise.resolve();
      unsub();

      const pending = seen.find((entry) => entry.pending);
      expect(pending).toEqual({ pending: true, prev: null });
    } finally {
      await sb.dispose();
    }
  });
});
