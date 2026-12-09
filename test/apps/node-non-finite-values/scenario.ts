// FP-1, FP-2, FW-3 (#1360): a process started with `node --import
// @pyric/cli/register` against the Node host writes NaN, Infinity, -Infinity,
// -0, increment(NaN), and plain user maps shaped like `__sentinel` and
// `__type` sentinels through both `firebase/firestore` and
// `firebase-admin/firestore`, and reads them back from the host.
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

function readLine<T>(output: string, prefix: string): T {
  const match = output.match(new RegExp(`^${prefix.replaceAll('.', '\\.')} (.*)$`, 'm'));
  assert.ok(match, `missing ${prefix} line in:\n${output}`);
  return JSON.parse(match[1]) as T;
}

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server', () => app.devServer());

  const { output } = await app.step(
    'a registered process writes non-finite values and sentinel-shaped maps through client and admin SDKs',
    () => app.serverScript('writes.mjs', [], { env: { PYRIC_SANDBOX: `remote:${host.url}` } }),
  );

  await app.step('non-finite floats, -0, where == NaN, and increment(NaN) round-trip through the host', () => {
    const nums = readLine<{ read: Record<string, unknown>; eqNaN: string[] }>(output, 'client.nums');
    assert.deepEqual(nums.read, {
      nan: 'NaN',
      inf: 'Infinity',
      ninf: '-Infinity',
      neg0: '-0',
      nul: null,
      incNan: 'NaN',
    });
    assert.deepEqual(nums.eqNaN, ['incNan', 'nan']);
  });

  await app.step('client SDK stores __sentinel and __type user maps unchanged while applying real sentinels', () => {
    const data = readLine<Record<string, unknown>>(output, 'client.lookalikes');
    assert.deepEqual(data, {
      fakeInc: { __sentinel: 'increment', n: 5 },
      fakeIncBare: { __sentinel: 'increment' },
      fakeDel: { __sentinel: 'deleteField' },
      fakeTs: { __type: 'serverTimestamp' },
      fakeMax: { __sentinel: 'maximum', n: 'text' },
      realInc: 3,
    });
  });

  await app.step('admin SDK remote writes preserve sentinel-shaped maps, special floats, and FieldValue identity', () => {
    const data = readLine<Record<string, unknown>>(output, 'admin.lookalikes');
    assert.deepEqual(data, {
      fakeInc: { __sentinel: 'increment', n: 5 },
      fakeDel: { __sentinel: 'deleteField' },
      fakeTs: { __type: 'serverTimestamp' },
      fakeTsMarker: { __type: 'timestamp', seconds: 1, nanos: 0 },
      realInc: 4,
      nanVal: 'NaN',
      negZero: '-0',
      tsInstanceOf: true,
      tsIsEqual: true,
      webTsIsEqual: true,
    });
  });
});
