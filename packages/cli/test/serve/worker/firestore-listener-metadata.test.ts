/**
 * Served SharedWorker and Node-hosted regressions for #1365:
 * FL-18 (docChanges FirebaseError), FL-22 (sequential removal indices &
 * removed -> added -> modified order), FL-23 (no coalescing of same-tick writes),
 * FW-20 (offline pending write fires once), and FP-16 (async onSnapshotsInSync).
 */
import { describe, expect, it } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import { onSnapshotsInSync as workerOnSnapshotsInSync } from '../../../src/serve/worker/client/firestore-reads.js';
import type { ClientDb } from '../../../src/serve/worker/client/handles.js';
import { hostedFirestoreContext } from './oracle-captures/hosted-firestore-support.ts';
import { restoreSharedWorker, servedFirestoreContext } from './oracle-captures/support.ts';

restoreSharedWorker();

const PLANES = [
  ['served SharedWorker', () => servedFirestoreContext()],
  ['served Node host', () => hostedFirestoreContext()],
] as const;

for (const [planeName, createContext] of PLANES) {
  describe(`#1365 served listener metadata parity (${planeName})`, () => {
    it('FL-18 & FL-22: throws FirebaseError(invalid-argument) on unrequested metadata docChanges and tracks sequential removal/order indices', async () => {
      const ctx = await createContext();
      try {
        const fs = ctx.fs;
        const db = (await ctx.newClient('fl22')).db;
        const col = `${ctx.base}/fl22`;

        await fs.setDoc(fs.doc(db, `${col}/a`), { rank: 1 });
        await fs.setDoc(fs.doc(db, `${col}/b`), { rank: 2 });
        await fs.setDoc(fs.doc(db, `${col}/c`), { rank: 3 });

        let caught: unknown;
        const snapshots: Array<{
          ids: string[];
          changes: Array<{ type: string; id: string; oldIndex: number; newIndex: number }>;
        }> = [];
        const q = fs.query(fs.collection(db, col), fs.orderBy('rank'));
        const unsub = fs.onSnapshot(q, (snap) => {
          if (caught === undefined) {
            try {
              snap.docChanges({ includeMetadataChanges: true });
            } catch (err) {
              caught = err;
            }
          }
          snapshots.push({
            ids: snap.docs.map((d) => d.id),
            changes: snap.docChanges().map((c) => ({
              type: c.type,
              id: c.doc.id,
              oldIndex: c.oldIndex,
              newIndex: c.newIndex,
            })),
          });
        });
        await ctx.wait();
        expect(caught).toBeInstanceOf(FirebaseError);
        expect((caught as FirebaseError).code).toBe('invalid-argument');
        expect(snapshots[0]!.ids).toEqual(['a', 'b', 'c']);

        // Remove a and b in one batch -> sequential removal indices [0, 0].
        const batch = fs.writeBatch(db);
        batch.delete(fs.doc(db, `${col}/a`));
        batch.delete(fs.doc(db, `${col}/b`));
        await batch.commit();
        await ctx.wait();

        const afterRemove = snapshots.at(-1)!;
        expect(afterRemove.ids).toEqual(['c']);
        expect(afterRemove.changes).toEqual([
          { type: 'removed', id: 'a', oldIndex: 0, newIndex: -1 },
          { type: 'removed', id: 'b', oldIndex: 0, newIndex: -1 },
        ]);

        // Seed [c(3), d(4), e(5)], then remove d, modify c -> 10, add f -> 2 in one batch.
        await fs.setDoc(fs.doc(db, `${col}/d`), { rank: 4 });
        await fs.setDoc(fs.doc(db, `${col}/e`), { rank: 5 });
        await ctx.wait();

        const batch2 = fs.writeBatch(db);
        batch2.delete(fs.doc(db, `${col}/d`));
        batch2.set(fs.doc(db, `${col}/c`), { rank: 10 });
        batch2.set(fs.doc(db, `${col}/f`), { rank: 2 });
        await batch2.commit();
        await ctx.wait();

        const mixed = snapshots.at(-1)!;
        expect(mixed.ids).toEqual(['f', 'e', 'c']);
        expect(mixed.changes.map((c) => c.type)).toEqual(['removed', 'added', 'modified']);
        unsub();
      } finally {
        if ('dispose' in ctx && typeof ctx.dispose === 'function') ctx.dispose();
      }
    });

    it('FW-20 & FP-16: offline pending write fires once and onSnapshotsInSync fires asynchronously', async () => {
      const ctx = await createContext();
      try {
        const fs = ctx.fs;
        const db = (await ctx.newClient('fw20')).db;
        const ref = fs.doc(db, `${ctx.base}/fw20/d1`);

        // FP-16: async onSnapshotsInSync + immediate unsubscribe suppression
        const syncCalls: string[] = [];
        const stopImmediate = workerOnSnapshotsInSync(db as unknown as ClientDb, () => syncCalls.push('cancelled'));
        expect(syncCalls).toEqual([]);
        stopImmediate();
        const stopSync = workerOnSnapshotsInSync(db as unknown as ClientDb, () => syncCalls.push('sync'));
        expect(syncCalls).toEqual([]);
        await ctx.wait();
        expect(syncCalls).toEqual(['sync']);
        stopSync();

        // FW-20: offline pending write with includeMetadataChanges in same tick fires once
        await fs.disableNetwork(db);
        const events: Array<{ exists: boolean; v?: number; pending: boolean; fromCache: boolean }> = [];
        const unsub = fs.onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
          events.push({
            exists: snap.exists(),
            v: (snap.data() as { v?: number } | undefined)?.v,
            pending: snap.metadata.hasPendingWrites,
            fromCache: snap.metadata.fromCache,
          });
        });
        const pendingWrite = fs.setDoc(ref, { v: 7 });
        await ctx.wait();

        const pendingFires = events.filter((e) => e.exists && e.v === 7 && e.pending && e.fromCache);
        expect(pendingFires).toHaveLength(1);

        await fs.enableNetwork(db);
        await pendingWrite;
        await ctx.wait();
        unsub();
      } finally {
        if ('dispose' in ctx && typeof ctx.dispose === 'function') ctx.dispose();
      }
    });
  });
}
