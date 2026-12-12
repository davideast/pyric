/**
 * Served SharedWorker and Node-hosted regressions for #1367 (FW-4, FW-5, FW-10):
 * - FW-4: nested deleteField() under merge:true and mergeFields across setDoc, writeBatch, runTransaction.
 * - FW-5: synchronous mergeFields validation (invalid types, invalid dot paths,
 *   backticks vs FieldPath wire round-trip, missing masked fields on batch/tx/offline,
 *   and merge:true short-circuit).
 * - FW-10: pending serverTimestamp() reads on non-merge setDoc, multi-op writeBatch,
 *   and consecutive/chained offline writes.
 */
import { describe, expect, it } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import { Timestamp } from 'pyric/firestore';
import { hostedFirestoreContext } from './oracle-captures/hosted-firestore-support.ts';
import { restoreSharedWorker, servedFirestoreContext } from './oracle-captures/support.ts';

restoreSharedWorker();

function expectSyncInvalidArg(fn: () => unknown, pattern?: RegExp): void {
  let caught: unknown;
  try {
    const out = fn();
    if (out !== null && typeof out === 'object' && 'catch' in out && typeof (out as Promise<unknown>).catch === 'function') {
      (out as Promise<unknown>).catch(() => undefined);
    }
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FirebaseError);
  expect((caught as FirebaseError).code).toBe('invalid-argument');
  if (pattern !== undefined) {
    expect((caught as FirebaseError).message).toMatch(pattern);
  }
}

const PLANES = [
  ['served SharedWorker', () => servedFirestoreContext()],
  ['served Node host', () => hostedFirestoreContext()],
] as const;

for (const [planeName, createContext] of PLANES) {
  describe(`#1367 served merge masks, nested deleteField, and pending serverTimestamp (${planeName})`, () => {
    it('FW-4 & FW-5: validates mergeFields, preserves FieldPath dots/backticks over the wire, and aligns nested deleteField', async () => {
      const ctx = await createContext();
      try {
        const fs = ctx.fs;
        const db = (await ctx.newClient('fw45')).db;
        const base = `${ctx.base}/fw45`;

        const ref = fs.doc(db, `${base}/d1`);
        await fs.setDoc(ref, { a: { b: 1, c: 2 }, 'dot.key': 'old', '`tick`': 'old-tick', keep: 'stay' });

        // FW-4: nested deleteField under merge: true across setDoc, batch, transaction
        await fs.setDoc(ref, { a: { b: fs.deleteField() } }, { merge: true });
        expect((await fs.getDoc(ref)).data()).toEqual({
          a: { c: 2 },
          'dot.key': 'old',
          '`tick`': 'old-tick',
          keep: 'stay',
        });

        const batchRef = fs.doc(db, `${base}/batch`);
        await fs.setDoc(batchRef, { a: { b: 1, c: 2 } });
        const b = fs.writeBatch(db);
        b.set(batchRef, { a: { b: fs.deleteField() } }, { merge: true });
        await b.commit();
        expect((await fs.getDoc(batchRef)).data()).toEqual({ a: { c: 2 } });

        const txRef = fs.doc(db, `${base}/tx`);
        await fs.setDoc(txRef, { a: { b: 1, c: 2 } });
        await fs.runTransaction(db, async (tx) => {
          tx.set(txRef, { a: { b: fs.deleteField(), c: 9 } }, { mergeFields: ['a.b'] });
        });
        expect((await fs.getDoc(txRef)).data()).toEqual({ a: { c: 2 } });

        // FW-5: invalid mergeFields entries throw synchronously
        expectSyncInvalidArg(
          () => fs.setDoc(ref, { '123': 1 }, { mergeFields: [123 as unknown as string] }),
          /Field path arguments must be of type string or/,
        );
        expectSyncInvalidArg(
          () => fs.setDoc(ref, { 'a~b': 1 }, { mergeFields: ['a~b'] }),
          /Invalid field path \(a~b\)/,
        );
        expectSyncInvalidArg(
          () => fs.setDoc(ref, { a: { b: 1 } }, { mergeFields: ['a..b'] }),
          /Invalid field path \(a\.\.b\)/,
        );
        expectSyncInvalidArg(
          () => fs.writeBatch(db).set(ref, { keep: 'x' }, { mergeFields: ['missing'] }),
          /Field 'missing' is specified in your field mask/,
        );

        // Plain backtick string does NOT match literal 'dot.key'
        expectSyncInvalidArg(
          () => fs.setDoc(ref, { 'dot.key': 'wrong' }, { mergeFields: ['`dot.key`'] }),
          /missing from your input data/,
        );

        // FieldPath with literal dot and literal backtick round-trip cleanly over the wire
        await fs.setDoc(
          ref,
          { 'dot.key': 'new-dot', '`tick`': 'new-tick', keep: 'ignored' },
          { mergeFields: [new fs.FieldPath('dot.key'), new fs.FieldPath('`tick`')] },
        );
        expect((await fs.getDoc(ref)).data()).toEqual({
          a: { c: 2 },
          'dot.key': 'new-dot',
          '`tick`': 'new-tick',
          keep: 'stay',
        });

        // merge: true short-circuits invalid mergeFields
        await fs.setDoc(
          ref,
          { keep: 'updated' },
          { merge: true, mergeFields: [123 as unknown as string] } as never,
        );
        expect((await fs.getDoc(ref)).data()).toEqual({
          a: { c: 2 },
          'dot.key': 'new-dot',
          '`tick`': 'new-tick',
          keep: 'updated',
        });

        // Offline setDoc refuses missing mergeFields synchronously without deleting cached field
        await fs.disableNetwork(db);
        expectSyncInvalidArg(
          () => fs.setDoc(ref, { keep: 'offline' }, { mergeFields: ['missing'] }),
          /Field 'missing' is specified in your field mask/,
        );
        expect((await fs.getDocFromCache(ref)).data()?.keep).toBe('updated');
        await fs.enableNetwork(db);
      } finally {
        if ('dispose' in ctx && typeof ctx.dispose === 'function') ctx.dispose();
      }
    });

    it('FW-10: pending serverTimestamp preserves previous on non-merge setDoc, multi-op batch, and consecutive offline writes', async () => {
      const ctx = await createContext();
      try {
        const fs = ctx.fs;
        const db = (await ctx.newClient('fw10')).db;
        const base = `${ctx.base}/fw10`;

        // 1. Online non-merge setDoc over existing doc preserves previous in pending echo
        const ref = fs.doc(db, `${base}/non-merge`);
        await fs.setDoc(ref, { ts: 'old-val', extra: 1 });
        const events: Array<{ pending: boolean; none: unknown; estimate: boolean; previous: unknown }> = [];
        const unsub = fs.onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
          events.push({
            pending: snap.metadata.hasPendingWrites,
            none: (snap.data() as { ts?: unknown } | undefined)?.ts,
            estimate: (snap.data({ serverTimestamps: 'estimate' }) as { ts?: unknown } | undefined)?.ts instanceof Timestamp,
            previous: (snap.data({ serverTimestamps: 'previous' }) as { ts?: unknown } | undefined)?.ts,
          });
        });
        await ctx.wait();
        await fs.setDoc(ref, { ts: fs.serverTimestamp() });
        await ctx.wait();
        unsub();

        const pendingEcho = events.find((e) => e.pending);
        expect(pendingEcho).toEqual({
          pending: true,
          none: null,
          estimate: true,
          previous: 'old-val',
        });

        // 2. Offline consecutive writes keep pending ts and unwrap chained serverTimestamp
        const offRef = fs.doc(db, `${base}/offline-chain`);
        await fs.setDoc(offRef, { ts: 'v0', n: 1 });
        await fs.disableNetwork(db);

        const w1 = fs.updateDoc(offRef, { ts: fs.serverTimestamp() });
        const w2 = fs.updateDoc(offRef, { n: 2 });
        const snap1 = await fs.getDocFromCache(offRef);
        expect(snap1.data()).toEqual({ ts: null, n: 2 });
        expect((snap1.data({ serverTimestamps: 'estimate' }) as { ts?: unknown })?.ts).toBeInstanceOf(Timestamp);
        expect(snap1.data({ serverTimestamps: 'previous' })).toEqual({ ts: 'v0', n: 2 });

        const w3 = fs.updateDoc(offRef, { ts: fs.serverTimestamp() });
        const snap2 = await fs.getDocFromCache(offRef);
        expect(snap2.data()).toEqual({ ts: null, n: 2 });
        expect(snap2.data({ serverTimestamps: 'previous' })).toEqual({ ts: 'v0', n: 2 });

        const w4 = fs.updateDoc(offRef, { ts: 'final' });
        const snap3 = await fs.getDocFromCache(offRef);
        expect(snap3.data()).toEqual({ ts: 'final', n: 2 });
        expect(snap3.data({ serverTimestamps: 'previous' })).toEqual({ ts: 'final', n: 2 });

        // 3. Offline multi-op batch on same doc tracks untouched/overwritten and enclosing set unwrap.
        const mbRef = fs.doc(db, `${base}/mb`);
        const mb = fs.writeBatch(db);
        mb.set(mbRef, { outer: { ts: fs.serverTimestamp() }, gone: fs.serverTimestamp() });
        mb.update(mbRef, { gone: 'overwritten' });
        mb.set(mbRef, { outer: fs.serverTimestamp() }, { mergeFields: ['outer'] });
        const mbPromise = mb.commit();
        const mbSnap = await fs.getDocFromCache(mbRef);
        expect(mbSnap.data()).toEqual({ outer: null, gone: 'overwritten' });
        expect((mbSnap.data({ serverTimestamps: 'estimate' }) as { outer?: unknown })?.outer).toBeInstanceOf(Timestamp);
        expect(mbSnap.data({ serverTimestamps: 'previous' })).toEqual({ outer: { ts: null }, gone: 'overwritten' });

        await fs.enableNetwork(db);
        await Promise.all([w1, w2, w3, w4, mbPromise]);
      } finally {
        if ('dispose' in ctx && typeof ctx.dispose === 'function') ctx.dispose();
      }
    });
  });
}
