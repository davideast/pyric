/**
 * A deployed Realtime Database ruleset parses each unique rule expression
 * strictly once at compile time and performs zero re-parses during evaluation,
 * linting, or repeated simulation.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const enginePath = new URL(
  '../rtdb/expression-engine.js',
  import.meta.resolve('@pyric/rules/internal'),
).pathname;
const engine = await import(enginePath);
const matchRtdbExpression = engine.matchRtdbExpression as (raw: string) => unknown;
let parses = 0;
mock.module(enginePath, () => ({
  ...engine,
  matchRtdbExpression: (raw: string) => {
    parses++;
    return matchRtdbExpression(raw);
  },
}));

const { initializeSandbox } = await import('pyric/sandbox');
const { getDatabase, ref, set, update, get, sandbox } = await import('pyric/database');
const { rtdbRules } = await import('pyric/rules');

// Four rule leaves spanning three unique rule expressions (`auth != null` is shared).
const RULES = {
  rules: {
    rooms: {
      $room: {
        '.read': 'auth != null',
        '.write': 'auth != null',
        score: { '.validate': 'newData.isNumber() && newData.val() >= 0' },
        title: { '.validate': 'newData.isString()' },
      },
    },
  },
};

beforeEach(() => {
  parses = 0;
});

describe('RTDB rules parsing', () => {
  test('setRules parses each unique expression once and 50 writes perform zero re-parses', async () => {
    const box = initializeSandbox();
    sandbox.setRules(getDatabase(box.withAuth({ uid: 'admin' })), RULES);
    expect(parses).toBe(3);

    const db = getDatabase(box.withAuth({ uid: 'u' }));
    parses = 0;
    for (let i = 0; i < 50; i++) await set(ref(db, 'rooms/r1/score'), i);
    expect(parses).toBe(0);
  });

  test('multi-path updates and reads perform zero post-compile re-parses', async () => {
    const box = initializeSandbox();
    sandbox.setRules(getDatabase(box.withAuth({ uid: 'admin' })), RULES);
    expect(parses).toBe(3);

    const db = getDatabase(box.withAuth({ uid: 'u' }));
    parses = 0;
    for (let i = 0; i < 20; i++) {
      await update(ref(db, 'rooms'), { 'r1/score': i, 'r1/title': `t${i}`, 'r2/score': i });
      await get(ref(db, 'rooms/r1'));
    }
    expect(parses).toBe(0);
  });

  test('a later setRules call parses the new ruleset once and subsequent requests perform zero parses', async () => {
    const box = initializeSandbox();
    const admin = getDatabase(box.withAuth({ uid: 'admin' }));
    const db = getDatabase(box.withAuth({ uid: 'u' }));
    sandbox.setRules(admin, RULES);
    expect(parses).toBe(3);
    await set(ref(db, 'rooms/r1/score'), 1);

    parses = 0;
    sandbox.setRules(admin, { rules: { rooms: { $room: { '.write': 'false' } } } });
    expect(parses).toBe(1);

    parses = 0;
    await expect(set(ref(db, 'rooms/r1/score'), 2)).rejects.toThrow();
    await expect(set(ref(db, 'rooms/r1/score'), 3)).rejects.toThrow();
    expect(parses).toBe(0);
  });

  test('rtdbRules parses each unique expression once across compile, lint, and repeated simulate calls', () => {
    const ruleset = rtdbRules(RULES);
    const cases = [{
      expectation: 'ALLOW' as const,
      operation: 'write' as const,
      path: '/rooms/r1/score',
      auth: 'alice',
      data: {},
      newData: 3,
    }];
    expect(ruleset.simulate(cases).cases[0].decision).toBe('ALLOW');
    expect(parses).toBe(3);

    parses = 0;
    ruleset.lint();
    for (let i = 0; i < 3; i++) {
      expect(ruleset.simulate(cases).cases[0].decision).toBe('ALLOW');
    }
    expect(parses).toBe(0);
  });
});
