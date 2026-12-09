/**
 * Regression coverage for #1372 (RT-9, RT-10): RTDB client SDK write limits
 * (768-byte UTF-8 key paths, depth > 32 / cyclic objects, > 10 MB UTF-8 string
 * leaves), `update` value-before-path validation precedence, `push` parent and
 * minted-child validation, and `onDisconnect` synchronous validation.
 *
 * Every expected message is verified against `@firebase/database` (firebase
 * 13.4.0) offline validation (`core/util/validation.ts`).
 */
import { describe, expect, test } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import {
  get,
  getAdminDatabase,
  goOffline,
  goOnline,
  onDisconnect,
  push,
  ref,
  runTransaction,
  set,
  setWithPriority,
  update,
} from '../../../src/database/index.js';

function db() {
  return getAdminDatabase(initializeSandbox());
}

function makeDeep(depth: number): Record<string, unknown> {
  let node: unknown = 1;
  for (let i = 0; i < depth; i += 1) {
    node = { [`k${i}`]: node };
  }
  return node as Record<string, unknown>;
}

function syncRefusal(call: () => unknown): string {
  try {
    const result = call();
    if (result !== null && typeof result === 'object' && 'catch' in result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected synchronous throw');
}

const TEN_MB = 10 * 1024 * 1024;
const KEYS_RULE = 'Keys must be non-empty strings and can\'t contain ".", "#", "$", "/", "[", or "]"';

describe('#1372 RT-9: RTDB in-page write limits (768 bytes, depth 32, 10 MB strings)', () => {
  test('enforces the 768-byte UTF-8 key path limit on set, setWithPriority, and update', async () => {
    const database = db();
    // Boundary: 768 bytes succeeds (root '/' + 767 ASCII bytes = 768; '/a/' + 765 = 768).
    await set(ref(database), { ['a'.repeat(767)]: 1 });
    await set(ref(database, 'a'), { ['b'.repeat(765)]: 2 });
    await update(ref(database, 'a'), { ['c'.repeat(765)]: 3 });

    // Over limit: 769 bytes throws synchronously.
    expect(syncRefusal(() => set(ref(database), { ['a'.repeat(768)]: 1 }))).toBe(
      'set failed: value argument has a key path longer than 768 bytes (769).',
    );
    expect(syncRefusal(() => set(ref(database, 'a'), { ['b'.repeat(766)]: 1 }))).toBe(
      'set failed: value argument has a key path longer than 768 bytes (769).',
    );
    expect(syncRefusal(() => setWithPriority(ref(database, 'a'), { ['b'.repeat(766)]: 1 }, 1))).toBe(
      'setWithPriority failed: value argument has a key path longer than 768 bytes (769).',
    );
    // Multi-byte UTF-8: '/a/' (3 bytes) + 383 * 2 bytes ('é') = 769 bytes.
    expect(syncRefusal(() => set(ref(database, 'a'), { ['\u00e9'.repeat(383)]: 1 }))).toBe(
      'set failed: value argument has a key path longer than 768 bytes (769).',
    );
    expect(syncRefusal(() => update(ref(database, 'a'), { ['b'.repeat(766)]: 1 }))).toBe(
      'update failed: values argument has a key path longer than 768 bytes (769).',
    );
    expect(syncRefusal(() => update(ref(database, 'a'), { b: { ['c'.repeat(764)]: 1 } }))).toBe(
      'update failed: values argument has a key path longer than 768 bytes (769).',
    );
  });

  test('enforces the 32-level depth limit and rejects cyclic objects synchronously', async () => {
    const database = db();
    // Boundary: total depth 32 succeeds.
    await set(ref(database), makeDeep(32));
    await set(ref(database, 'a'), makeDeep(31));
    await update(ref(database, 'a'), { b: makeDeep(30) });

    // Depth 33 throws synchronously with the exact property path.
    const rootChain = Array.from({ length: 33 }, (_, i) => `k${32 - i}`).join('.');
    expect(syncRefusal(() => set(ref(database), makeDeep(33)))).toBe(
      `set failed: value argument path specified exceeds the maximum depth that can be written (32) or object contains a cycle in property '${rootChain}'`,
    );

    const nestedChain = ['a', ...Array.from({ length: 32 }, (_, i) => `k${31 - i}`)].join('.');
    expect(syncRefusal(() => set(ref(database, 'a'), makeDeep(32)))).toBe(
      `set failed: value argument path specified exceeds the maximum depth that can be written (32) or object contains a cycle in property '${nestedChain}'`,
    );

    // `.value` counts toward depth just as @firebase/database counts it.
    const dotValChain = ['a', '.value', ...Array.from({ length: 31 }, (_, i) => `k${30 - i}`)].join('.');
    expect(syncRefusal(() => set(ref(database, 'a'), { '.value': makeDeep(31) }))).toBe(
      `set failed: value argument path specified exceeds the maximum depth that can be written (32) or object contains a cycle in property '${dotValChain}'`,
    );

    const updateChain = ['a', 'b', ...Array.from({ length: 31 }, (_, i) => `k${30 - i}`)].join('.');
    expect(syncRefusal(() => update(ref(database, 'a'), { b: makeDeep(31) }))).toBe(
      `update failed: values argument path specified exceeds the maximum depth that can be written (32) or object contains a cycle in property '${updateChain}'`,
    );

    // Cyclic object hits depth 33 and throws cleanly without stack overflow.
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const cycleChain = ['a', ...Array.from({ length: 32 }, () => 'self')].join('.');
    expect(syncRefusal(() => set(ref(database, 'a'), cycle))).toBe(
      `set failed: value argument path specified exceeds the maximum depth that can be written (32) or object contains a cycle in property '${cycleChain}'`,
    );
  });

  test('enforces the 10 MB UTF-8 string leaf limit on ASCII and multi-byte strings', async () => {
    const database = db();
    const okTenMb = 'x'.repeat(TEN_MB);
    await set(ref(database, 'ok'), okTenMb);
    expect(((await get(ref(database, 'ok'))).val() as string).length).toBe(TEN_MB);

    const overAscii = `${okTenMb}x`;
    expect(syncRefusal(() => set(ref(database, 'a'), overAscii))).toBe(
      `set failed: value argument contains a string greater than ${TEN_MB} utf8 bytes in property 'a' ('${'x'.repeat(50)}...')`,
    );
    expect(syncRefusal(() => set(ref(database), overAscii))).toBe(
      `set failed: value argument contains a string greater than ${TEN_MB} utf8 bytes  ('${'x'.repeat(50)}...')`,
    );

    // Multi-byte UTF-8: 5,242,881 chars * 2 bytes = 10,485,762 bytes > 10 MB.
    const overUtf8 = '\u00e9'.repeat(TEN_MB / 2 + 1);
    expect(syncRefusal(() => set(ref(database, 'a'), overUtf8))).toBe(
      `set failed: value argument contains a string greater than ${TEN_MB} utf8 bytes in property 'a' ('${'\u00e9'.repeat(50)}...')`,
    );
    expect(syncRefusal(() => update(ref(database, 'a'), { big: overAscii }))).toBe(
      `update failed: values argument contains a string greater than ${TEN_MB} utf8 bytes in property 'a.big' ('${'x'.repeat(50)}...')`,
    );
  });

  test('update validates values before key paths and refuses non-object arguments', () => {
    const database = db();
    expect(syncRefusal(() => update(ref(database, 'a'), 'str' as unknown as Record<string, unknown>))).toBe(
      'update failed: values argument  must be an object containing the children to replace.',
    );
    expect(syncRefusal(() => update(ref(database, 'a'), [1, 2] as unknown as Record<string, unknown>))).toBe(
      'update failed: values argument  must be an object containing the children to replace.',
    );
    expect(syncRefusal(() => update(ref(database, 'n'), { 'a.b': NaN }))).toBe(
      "update failed: values argument contains NaN in property 'n.a.b'",
    );
    expect(syncRefusal(() => update(ref(database, 'n'), { a: NaN, 'a/b': 1 }))).toBe(
      "update failed: values argument contains NaN in property 'n.a'",
    );
  });

  test('push validates both parent path (push) and minted child path (set)', () => {
    const database = db();
    expect(syncRefusal(() => push(ref(database, 'a'), makeDeep(32)))).toMatch(
      /^push failed: value argument path specified exceeds the maximum depth that can be written \(32\)/,
    );
    expect(syncRefusal(() => push(ref(database, 'a'), makeDeep(31)))).toMatch(
      /^set failed: value argument path specified exceeds the maximum depth that can be written \(32\)/,
    );
    expect(syncRefusal(() => push(ref(database, 'a'), { ['b'.repeat(766)]: 1 }))).toBe(
      'push failed: value argument has a key path longer than 768 bytes (769).',
    );
    expect(syncRefusal(() => push(ref(database, 'a'), { ['b'.repeat(765)]: 1 }))).toBe(
      'set failed: value argument has a key path longer than 768 bytes (789).',
    );
  });

  test('runTransaction enforces depth, byte-length, and 10 MB string limits', () => {
    const database = db();
    expect(syncRefusal(() => runTransaction(ref(database, 'a'), () => makeDeep(32)))).toMatch(
      /^transaction failed: Data returned path specified exceeds the maximum depth that can be written \(32\)/,
    );
    expect(syncRefusal(() => runTransaction(ref(database, 'a'), () => ({ ['b'.repeat(766)]: 1 })))).toBe(
      'transaction failed: Data returned has a key path longer than 768 bytes (769).',
    );
    expect(syncRefusal(() => runTransaction(ref(database, 'a'), () => 'x'.repeat(TEN_MB + 1)))).toMatch(
      /^transaction failed: Data returned contains a string greater than 10485760 utf8 bytes in property 'a'/,
    );
  });
});

describe('#1372 RT-10: onDisconnect enforces write limits and overlapping/invalid update paths synchronously', () => {
  test('refuses invalid onDisconnect writes at registration and leaves stored data intact across disconnect', async () => {
    const database = db();
    await set(ref(database, 'node'), { keep: true });

    expect(syncRefusal(() => onDisconnect(ref(database)).set(makeDeep(33)))).toMatch(
      /^OnDisconnect\.set failed: value argument path specified exceeds the maximum depth that can be written \(32\)/,
    );
    expect(syncRefusal(() => onDisconnect(ref(database, 'node')).set({ ['b'.repeat(763)]: 1 }))).toBe(
      'OnDisconnect.set failed: value argument has a key path longer than 768 bytes (769).',
    );
    expect(syncRefusal(() => onDisconnect(ref(database, 'node')).set('x'.repeat(TEN_MB + 1)))).toMatch(
      /^OnDisconnect\.set failed: value argument contains a string greater than 10485760 utf8 bytes in property 'node'/,
    );
    expect(syncRefusal(() => onDisconnect(ref(database)).setWithPriority(makeDeep(33), 1))).toMatch(
      /^OnDisconnect\.setWithPriority failed: value argument path specified exceeds the maximum depth that can be written \(32\)/,
    );
    expect(syncRefusal(() => onDisconnect(ref(database, 'node')).update({ 'a.b': 1, ok: 2 }))).toBe(
      `OnDisconnect.update failed: values argument contains an invalid key (a.b) in path /a.b. ${KEYS_RULE}`,
    );
    expect(syncRefusal(() => onDisconnect(ref(database, 'node')).update({ x: 1, 'x/y': 2 }))).toBe(
      'OnDisconnect.update failed: values argument contains a path /x that is ancestor of another path /x/y',
    );
    expect(syncRefusal(() => onDisconnect(ref(database, 'node')).update('str' as unknown as Record<string, unknown>))).toBe(
      'OnDisconnect.update failed: values argument  must be an object containing the children to replace.',
    );
    expect(syncRefusal(() => onDisconnect(ref(database, 'node')).update({ b: makeDeep(31) }))).toMatch(
      /^OnDisconnect\.update failed: values argument path specified exceeds the maximum depth that can be written \(32\)/,
    );

    goOffline(database);
    goOnline(database);
    expect((await get(ref(database, 'node'))).val()).toEqual({ keep: true });
  });
});
