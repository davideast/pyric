import { describe, expect, it } from 'bun:test';
import * as ip from 'pyric/database';
import { initializeSandbox } from 'pyric/sandbox';
import { scenario as cold } from '../../../../conformance/src/capture/sdk-scenarios/rtdb/rtdb-modular-transaction-then-set.scenario.ts';
import { scenario as warm } from '../../../../conformance/src/capture/sdk-scenarios/rtdb/rtdb-modular-transaction-then-set-warm.scenario.ts';
import { expectReplay, obs, runInPage } from './capture-replay.ts';

const row = (id: string, assertion: () => unknown | Promise<unknown>) => it(`rtdb-modular#${id}`, assertion);

describe('SDK hunt captures: runTransaction then set', () => {
  row('transaction-then-set-cold', async () => {
    expectReplay({
      production: obs('rtdb-modular-transaction-then-set'),
      pyric: await runInPage(cold),
    });
    expectReplay({
      production: obs('rtdb-modular-transaction-then-set-warm'),
      pyric: await runInPage(warm),
    });
  });

  // RP-4 is a served-plane finding, replayed in
  // packages/cli/test/serve/worker/oracle-captures/rtdb-transaction-then-set.test.ts.
  // The sandbox side: a warm client's transaction commits once and the set lands on top.
  row('served-transaction-then-set', async () => {
    expectReplay({ production: obs('rtdb-modular-transaction-then-set-warm'), pyric: await runInPage(warm) });
  });

  // RP-2 is a served-plane divergence, pinned on both sides in
  // packages/cli/test/serve/worker/rtdb-served-local-events.test.ts.
  // The sandbox side: set, update, push, and remove notify active listeners
  // synchronously before returning, and runTransaction runs pass-0 synchronously.
  row('served-local-events', async () => {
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

    const setPromise = ip.set(targetRef, { count: 2 });
    expect(seen).toEqual([{ count: 1 }, { count: 2 }]);
    await setPromise;

    const updatePromise = ip.update(targetRef, { count: 3 });
    expect(seen).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }]);
    await updatePromise;

    const pushRef = ip.push(targetRef, 'item');
    expect(seen).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }, { count: 3, [pushRef.key!]: 'item' }]);
    await pushRef;

    const removePromise = ip.remove(targetRef);
    expect(seen).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }, { count: 3, [pushRef.key!]: 'item' }, null]);
    await removePromise;

    const txRef = ip.ref(db, 'rp2/tx');
    await ip.set(txRef, 1);
    const callbackInputs: unknown[] = [];
    const txPromise = ip.runTransaction(
      txRef,
      (current) => {
        callbackInputs.push(current);
        return ((current as number | null) ?? 0) + 1;
      },
      { applyLocally: true },
    );
    expect(callbackInputs).toEqual([1]);
    const result = await txPromise;
    expect(result.committed).toBe(true);
    expect(result.snapshot.val()).toBe(2);
  });
});
