// RP-1 and RP-6 (#1362): a process started with `node --import
// @pyric/cli/register` against the Node host makes RTDB writes the SDK
// refuses. Production's SDK throws each one synchronously and stores nothing.
// The hosted transport is JSON, where NaN becomes null, so before the fix
// `set(ref, NaN)` resolved and deleted the value firebase-admin then read.
// #1121: firebase-admin in the same process refuses the same writes with its
// own text, and reads integer keys back as an array.
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

interface Attempt { threw: boolean; message: string | null; before: unknown; stored: unknown }

function attempt(output: string, name: string): Attempt {
  const match = output.match(new RegExp(`^${name.replaceAll('.', '\\.')} (.*)$`, 'm'));
  assert.ok(match, `no ${name} line in:\n${output}`);
  return JSON.parse(match[1]) as Attempt;
}

const PRIORITY_RULE = 'must be a valid Firebase priority (a string, finite number, server value, or null).';
const KEYS_RULE = 'Keys must be non-empty strings and can\'t contain ".", "#", "$", "/", "[", or "]"';
const DEEP32_CHAIN = (root: string) => [root, ...Array.from({ length: 32 }, (_, i) => `k${31 - i}`)].join('.');

/** What each write must throw, and the value firebase-admin reads before and after it. */
const EXPECTED: Record<string, { message: string; seeded: unknown; priority?: number }> = {
  'set.nan': { message: "set failed: value argument contains NaN in property 'a'", seeded: 1 },
  'update.nan': { message: "update failed: values argument contains NaN in property 'b.k'", seeded: { j: 1, k: 5 } },
  'setPriority.nan': { message: `setPriority failed: priority argument is NaN, but ${PRIORITY_RULE}`, seeded: 5, priority: 3 },
  'set.undefined': { message: "set failed: value argument contains undefined in property 'd.k'", seeded: { k: 5 } },
  'update.array': {
    message: 'update failed: values argument  must be an object containing the children to replace.',
    seeded: { j: 1, k: 5 },
  },
  'admin.set.nan': { message: "set failed: value argument contains NaN in property 'e.a'", seeded: { k: 5 } },
  'onDisconnect.update.badKey': {
    message: `OnDisconnect.update failed: values argument contains an invalid key (a.b) in path /a.b. ${KEYS_RULE}`,
    seeded: { keep: true },
  },
  'onDisconnect.update.overlap': {
    message: 'OnDisconnect.update failed: values argument contains a path /x that is ancestor of another path /x/y',
    seeded: { keep: true },
  },
  'set.deep32': {
    message: `set failed: value argument path specified exceeds the maximum depth that can be written (32) or object contains a cycle in property '${DEEP32_CHAIN('g')}'`,
    seeded: { keep: true },
  },
  'set.longPath769': {
    message: 'set failed: value argument has a key path longer than 768 bytes (769).',
    seeded: { keep: true },
  },
  'push.longChildPath': {
    message: 'set failed: value argument has a key path longer than 768 bytes (789).',
    seeded: { keep: true },
  },
  'admin.set.deep32': {
    message: `set failed: value argument path specified exceeds the maximum depth that can be written (32) or object contains a cycle in property '${DEEP32_CHAIN('h')}'`,
    seeded: { keep: true },
  },
};

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server', () => app.devServer());

  const { output } = await app.step('a registered process makes RTDB writes the SDK refuses', () =>
    app.serverScript('writes.mjs', [], { env: { PYRIC_SANDBOX: `remote:${host.url}` } }));

  await app.step('each write throws at the call and firebase-admin reads the seeded value', () => {
    for (const [name, expected] of Object.entries(EXPECTED)) {
      const result = attempt(output, name);
      assert.equal(result.threw, true, `${name} must throw at the call:\n${output}`);
      assert.equal(result.message, expected.message, `${name}:\n${output}`);
      const seed = { value: expected.seeded, priority: expected.priority ?? null };
      assert.deepEqual(result.before, seed, `${name} seed:\n${output}`);
      assert.deepEqual(result.stored, result.before, `${name} changed stored data:\n${output}`);
    }
    const afterDisconnect = output.match(/^afterDisconnect\.f (.*)$/m);
    assert.ok(afterDisconnect, `no afterDisconnect.f line in:\n${output}`);
    assert.deepEqual(JSON.parse(afterDisconnect[1]), { value: { keep: true }, priority: null });
  });

  await app.step('firebase-admin reads integer keys back as an array and exports them by key', () => {
    const match = output.match(/^admin\.integerKeys (.*)$/m);
    assert.ok(match, `no admin.integerKeys line in:\n${output}`);
    const ticks = JSON.parse(match[1]) as { val: unknown; isArray: boolean; exportVal: unknown };
    assert.equal(ticks.isArray, true, `val() must be an array:\n${output}`);
    assert.deepEqual(ticks.val, ['a', 'b', 'c']);
    assert.deepEqual(ticks.exportVal, { 0: 'a', 1: 'b', 2: 'c' });
  });
});
