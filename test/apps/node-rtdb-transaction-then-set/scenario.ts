// RT-15, RT-16, and RP-4 (#1373): a process started with
// `node --import @pyric/cli/register` against the Node host runs RTDB
// `runTransaction` followed immediately by `set(100)` on warm and cold clients,
// plus cold abort-if-missing and synchronous NaN return validation.
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

function readJsonLine<T>(output: string, name: string): T {
  const match = output.match(new RegExp(`^${name} (.*)$`, 'm'));
  assert.ok(match, `no ${name} line in:\n${output}`);
  return JSON.parse(match[1]!) as T;
}

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server', () => app.devServer());

  const { output } = await app.step('run warm, cold, abort, and invalid transaction cases under register', () =>
    app.serverScript('tx-then-set.mjs', [], { env: { PYRIC_SANDBOX: `remote:${host.url}` } }));

  await app.step('warm client commits before set(100) and reads 100 (RP-4)', () => {
    const warm = readJsonLine<{
      firstListenerValue: number;
      args: unknown[];
      tx: { committed?: boolean; val?: unknown; error?: string };
      set: string;
      clientFinal: number;
      adminFinal: number;
    }>(output, 'warm');
    assert.equal(warm.firstListenerValue, 1);
    assert.deepEqual(warm.args, [1]);
    assert.deepEqual(warm.tx, { committed: true, val: 2 });
    assert.equal(warm.set, 'ok');
    assert.equal(warm.clientFinal, 100);
    assert.equal(warm.adminFinal, 100);
  });

  await app.step('cold client overtaken by set(100) rejects with codeless Error("set") (RT-15)', () => {
    const cold = readJsonLine<{
      args: unknown[];
      tx: { error?: string; code?: unknown };
      set: string;
      adminFinal: number;
    }>(output, 'cold');
    assert.deepEqual(cold.args, [null]);
    assert.deepEqual(cold.tx, { error: 'set', code: null });
    assert.equal(cold.set, 'ok');
    assert.equal(cold.adminFinal, 100);
  });

  await app.step('cold client abort-if-missing sees null first and preserves seeded value (RT-16)', () => {
    const abort = readJsonLine<{
      args: unknown[];
      tx: { committed?: boolean; val?: unknown };
      adminFinal: number;
    }>(output, 'abort');
    assert.deepEqual(abort.args, [null]);
    assert.deepEqual(abort.tx, { committed: false, val: null });
    assert.equal(abort.adminFinal, 1);
  });

  await app.step('transaction returning NaN throws synchronously and leaves stored data unchanged', () => {
    const invalid = readJsonLine<{
      threw: boolean;
      message: string | null;
      adminFinal: number;
    }>(output, 'invalid');
    assert.equal(invalid.threw, true);
    assert.equal(invalid.message, "transaction failed: Data returned contains NaN in property 'invalid.n'");
    assert.equal(invalid.adminFinal, 10);
  });
});
