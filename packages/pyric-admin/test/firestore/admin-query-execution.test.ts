import { afterEach, describe, expect, it } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { setIndexes } from 'pyric/sandbox/firestore';
import { deleteApp, getApps, initializeApp } from '../../src/app/index.js';
import { AggregateField, getFirestore } from '../../src/firestore/index.js';

afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app).catch(() => undefined)));
});

describe('pyric-admin/firestore terminal query execution', () => {
  it('rejects negative offset at execution time and rejects limitToLast stream synchronously', async () => {
    const app = initializeApp({ sandbox: initializeSandbox() }, 'qe-exec-app');
    const db = getFirestore(app);
    const col = db.collection('items') as ReturnType<typeof db.collection> & {
      orderBy(f: string): typeof col;
      offset(n: number): typeof col;
      limitToLast(n: number): typeof col;
      stream(): unknown;
    };
    let negOffsetThrew = false;
    try {
      await col.orderBy('rank').offset(-1).get();
    } catch {
      negOffsetThrew = true;
    }
    expect(negOffsetThrew).toBe(true);
    expect(() => col.orderBy('rank').limitToLast(1).stream()).toThrow();
  });

  it('scopes offset aggregates to present fields and surfaces gRPC code 9 missing-index failures', async () => {
    const sandbox = initializeSandbox();
    setIndexes(sandbox, {
      indexes: [{
        collectionGroup: 'items',
        queryScope: 'COLLECTION',
        fields: [{ fieldPath: 'rank', order: 'ASCENDING' }, { fieldPath: 'score', order: 'ASCENDING' }],
      }],
      fieldOverrides: [],
    });
    const app = initializeApp({ sandbox }, 'qe-agg-offset-app');
    const db = getFirestore(app);
    try {
      await db.collection('items').doc('a').set({ rank: 1, score: 5 });
      await db.collection('items').doc('b').set({ rank: 2 });
      await db.collection('items').doc('c').set({ rank: 3, score: 20 });

      const base = db.collection('items').orderBy('rank', 'asc') as unknown as {
        offset(n: number): { aggregate(spec: unknown): { get(): Promise<{ data(): Record<string, unknown> }> } };
      };
      const snap = await base.offset(1).aggregate({
        n: AggregateField.count(),
        total: AggregateField.sum('score'),
      }).get();
      expect(snap.data()).toEqual({ n: 1, total: 20 });

      let caught: { code?: unknown; message?: string } | undefined;
      try {
        await db.collection('items').where('rank', '==', 1).orderBy('other').get();
      } catch (error) {
        caught = error as { code?: unknown; message?: string };
      }
      expect(caught?.code).toBe(9);
      expect(caught?.message).toMatch(/FAILED_PRECONDITION.*requires an index/i);
    } finally {
      sandbox.dispose();
    }
  });
});
