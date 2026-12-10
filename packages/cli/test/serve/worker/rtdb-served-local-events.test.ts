/**
 * Two-sided pin for RP-2 (#1373, ADR-0019): local listener events before a
 * write returns on the served SharedWorker and Node host planes.
 *
 * Production's Web SDK and Pyric's in-page sandbox apply local writes (`set`,
 * `update`, `remove`, `push`) optimistically so active listeners fire
 * synchronously before the write call returns.
 *
 * On the served SharedWorker and Node host planes, clients do not run
 * latency-compensation fan-out across the bridge yet: `set`/`update`/`remove`
 * fire no local event before the write reaches the host and replies, while
 * `runTransaction` still runs its pass-0 callback synchronously for validation
 * and delivers listener updates on the host commit reply.
 */
import { describe, expect, it } from 'bun:test';
import * as ip from 'pyric/database';
import { initializeSandbox } from 'pyric/sandbox';
import {
  hostedRtdbContext,
  restoreSharedWorker,
  servedRtdbContext,
  type ServedRtdbAdminContext,
} from './oracle-captures/support.ts';

restoreSharedWorker();

const SERVED_PLANES: ReadonlyArray<[string, () => Promise<ServedRtdbAdminContext>]> = [
  ['served SharedWorker', () => servedRtdbContext()],
  ['served Node host', () => hostedRtdbContext()],
];

describe('rtdb-modular#served-local-events (RP-2)', () => {
  it('fires onValue synchronously before set(), update(), push(), and remove() return on the in-page sandbox', async () => {
    const sandbox = initializeSandbox();
    const db = ip.getDatabase(sandbox.withAuth({ uid: 'alice' }));
    ip.sandbox.setDefaultPolicy(db, 'allow');

    const targetRef = ip.ref(db, 'rp2/node');
    await ip.set(targetRef, { count: 1 });
    const seen: unknown[] = [];
    await new Promise<void>((resolve) => {
      ip.onValue(targetRef, (snap) => {
        seen.push(snap.val());
        if (seen.length === 1) resolve();
      });
    });
    expect(seen).toEqual([{ count: 1 }]);

    const setPromise = ip.set(targetRef, { count: 2 });
    expect(seen).toEqual([{ count: 1 }, { count: 2 }]);
    await setPromise;

    const updatePromise = ip.update(targetRef, { count: 3 });
    expect(seen).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }]);
    await updatePromise;

    const pushRef = ip.push(targetRef, 'item');
    const pushedValue = { count: 3, [pushRef.key!]: 'item' };
    expect(seen).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }, pushedValue]);
    await pushRef;

    const removePromise = ip.remove(targetRef);
    expect(seen).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }, pushedValue, null]);
    await removePromise;
  });

  for (const [planeName, createContext] of SERVED_PLANES) {
    it(`defers listener events until the host round trip while running pass-0 synchronously (${planeName})`, async () => {
      const ctx = await createContext();
      const client = await ctx.newClient('rp2-client');
      const setRef = ctx.rtdb.ref(client.db, `${ctx.base}/rp2/node`);
      await ctx.rtdb.set(setRef, { count: 1 });

      const setSeen: unknown[] = [];
      let resolveAfterRemove: (() => void) | null = null;
      const hostEventsDelivered = new Promise<void>((resolve) => {
        resolveAfterRemove = resolve;
      });
      await new Promise<void>((resolve) => {
        ctx.rtdb.onValue(setRef, (snap) => {
          const val = snap.val();
          setSeen.push(val);
          if (setSeen.length === 1) resolve();
          if (val === null) resolveAfterRemove?.();
        });
      });
      expect(setSeen).toEqual([{ count: 1 }]);

      const setPromise = ctx.rtdb.set(setRef, { count: 2 });
      const seenSyncAfterSet = [...setSeen];
      await setPromise;

      const updatePromise = ctx.rtdb.update(setRef, { count: 3 });
      const seenSyncAfterUpdate = [...setSeen];
      await updatePromise;

      const pushRef = ctx.rtdb.push(setRef, 'item');
      const pushedValue = { count: 3, [pushRef.key!]: 'item' };
      const seenSyncAfterPush = [...setSeen];
      await pushRef;

      const removePromise = ctx.rtdb.remove(setRef);
      const seenSyncAfterRemove = [...setSeen];
      await removePromise;
      await ctx.within(hostEventsDelivered, 5_000);

      expect(seenSyncAfterSet).toEqual([{ count: 1 }]);
      expect(seenSyncAfterUpdate).not.toContainEqual({ count: 3 });
      expect(seenSyncAfterPush).not.toContainEqual(pushedValue);
      expect(seenSyncAfterRemove).not.toContain(null);
      expect(setSeen).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }, pushedValue, null]);

      const txRef = ctx.rtdb.ref(client.db, `${ctx.base}/rp2/tx`);
      await ctx.rtdb.set(txRef, 1);

      const txSeen: unknown[] = [];
      let resolveTxAfterHost: (() => void) | null = null;
      const hostTxDelivered = new Promise<void>((resolve) => {
        resolveTxAfterHost = resolve;
      });
      await new Promise<void>((resolve) => {
        ctx.rtdb.onValue(txRef, (snap) => {
          const val = snap.val();
          txSeen.push(val);
          if (txSeen.length === 1) resolve();
          if (val === 2) resolveTxAfterHost?.();
        });
      });
      expect(txSeen).toEqual([1]);

      const callbackInputs: unknown[] = [];
      const txPromise = ctx.rtdb.runTransaction(
        txRef,
        (current) => {
          callbackInputs.push(current);
          return ((current as number | null) ?? 0) + 1;
        },
        { applyLocally: true },
      );
      const inputsSyncAfterTx = [...callbackInputs];
      const seenSyncAfterTx = [...txSeen];
      const result = await txPromise;
      await ctx.within(hostTxDelivered, 5_000);

      expect(inputsSyncAfterTx).toEqual([1]);
      expect(seenSyncAfterTx).toEqual([1]);
      expect(txSeen).toEqual([1, 2]);
      expect(result.committed).toBe(true);
      expect(result.snapshot.val()).toBe(2);
    });
  }
});
