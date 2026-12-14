/**
 * Cases the client SDK would refuse are not evaluated (#1247 CS-4, CS-5,
 * CS-6). Each is UNSUPPORTED with the SDK's error text where a capture
 * records it.
 */
import { describe, expect, test } from 'bun:test';
import { assertCase, RulesUnsupportedError, rtdbRules, type RtdbCase } from '../../src/index.js';

const open = rtdbRules({
  rules: {
    '.read': true,
    '.write': true,
    a: { '.validate': 'newData.isNumber()' },
    users: { $uid: { '.write': 'auth.uid == $uid' } },
  },
});

function run(c: Omit<RtdbCase, 'expectation'>, ruleset = open) {
  return ruleset.simulate([{ expectation: 'ALLOW', ...c }]).cases[0]!;
}

const PATH_SUFFIX = 'Paths must be non-empty strings and can\'t contain ".", "#", "$", "[", or "]"';
const KEY_SUFFIX = 'Keys must be non-empty strings and can\'t contain ".", "#", "$", "/", "[", or "]"';

describe('CS-6: a case path the SDK refuses', () => {
  // Capture rtdb-modular-reference-shape-url, referenceValidation.invalidRefPaths.
  for (const key of ['a.b', 'a#', 'a[0]', 'a]', '$uid']) {
    test(`/users/${key} is UNSUPPORTED with the SDK's text`, () => {
      const result = run({ operation: 'write', path: `/users/${key}`, newData: 1, auth: key });
      expect(result.decision).toBe('UNSUPPORTED');
      expect(result.reason).toBe(`child failed: path argument was an invalid path = "/users/${key}". ${PATH_SUFFIX}`);
    });
  }

  test('a read of a refused path is UNSUPPORTED too', () => {
    expect(run({ operation: 'read', path: '/a.b' }).decision).toBe('UNSUPPORTED');
  });

  test('an update key holding a refused character is UNSUPPORTED', () => {
    const result = run({ operation: 'update', path: '/users', newData: { 'a.b': 1 } });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toBe(`update failed: values argument contains an invalid key (a.b) in path /a.b. ${KEY_SUFFIX}`);
  });

  test("an 'updates' path holding a refused character is UNSUPPORTED", () => {
    const result = run({ operation: 'write', path: '/a', newData: 1, updates: [{ path: '/a', value: 1 }, { path: '/b$', value: 1 }] });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toContain('invalid key (b$)');
  });

  test('ordinary keys, a nested path and /.info still evaluate', () => {
    expect(run({ operation: 'write', path: '/users/alice', newData: 1, auth: 'alice' }).decision).toBe('ALLOW');
    expect(run({ operation: 'update', path: '/users', newData: { 'alice/name': 'x' }, auth: 'alice' }).decision).toBe('ALLOW');
    expect(run({ operation: 'read', path: '/.info/connected' }).decision).not.toBe('UNSUPPORTED');
  });
});

describe('a case the SDK refuses before it checks a path', () => {
  test('a write or update under /.info is UNSUPPORTED with the SDK text', () => {
    // Capture rtdb-modular-info-write-validation.
    expect(run({ operation: 'write', path: '/.info/x', newData: 1 }).reason).toBe("set failed = Can't modify data under /.info/");
    expect(run({ operation: 'update', path: '/.info', newData: { x: 1 } }).reason).toBe("update failed = Can't modify data under /.info/");
  });

  test('a path that is not a string is UNSUPPORTED with a reason naming it', () => {
    const result = run({ operation: 'read', path: 5 as unknown as string });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toBe("a case needs 'path' to be a string, such as '/users/alice'.");
  });
});

describe('CS-5: overlapping or duplicate update paths', () => {
  // Capture rtdb-modular-write-return-validation, behavior.overlapping.
  test('an ancestor and its descendant are UNSUPPORTED with the SDK text', () => {
    const result = run({ operation: 'update', path: '/', newData: { a: { b: 1 }, 'a/b': 2 } });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toBe('update failed: values argument contains a path /a that is ancestor of another path /a/b');
  });

  test('two keys naming one path after normalization are UNSUPPORTED', () => {
    const result = run({ operation: 'update', path: '/', newData: { b: 1, '/b/': 2 } });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toContain('contains a path /b that is ancestor of another path /b');
  });

  test("overlapping 'updates' entries are UNSUPPORTED", () => {
    for (const updates of [
      [{ path: '/a', value: 1 }, { path: '/a', value: 1 }],
      [{ path: '/a', value: 1 }, { path: '/a/b', value: 1 }],
    ]) {
      expect(run({ operation: 'write', path: '/a', updates }).decision).toBe('UNSUPPORTED');
    }
  });

  test('sibling paths still evaluate', () => {
    expect(run({ operation: 'update', path: '/', newData: { a: 1, ab: 2, 'c/d': 3 } }).decision).toBe('ALLOW');
  });
});

describe('CS-7: a read case whose query the SDK refuses', () => {
  test('is UNSUPPORTED with the SDK text', () => {
    const result = run({ operation: 'read', path: '/a', query: { orderByChild: '$key' } });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toBe('orderByChild: "$key" is invalid.  Use orderByKey() instead.');
    expect(run({ operation: 'read', path: '/a', query: { startAt: true } }).decision).toBe('UNSUPPORTED');
  });
});

describe("CS-4: a write case whose 'updates' disagree with it", () => {
  // case-types.ts: newData is the case's proposed value; updates lists every
  // path written together so the case path's rules see the shared projection.
  test("a path none of the 'updates' writes is UNSUPPORTED", () => {
    const result = run({ operation: 'write', path: '/a', newData: 'str', updates: [{ path: '/b', value: 1 }] });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toContain("'updates' must list the case's path '/a'");
  });

  test("newData that differs from the value 'updates' writes at the path is UNSUPPORTED", () => {
    const result = run({ operation: 'write', path: '/a', newData: 'str', updates: [{ path: '/a', value: 1 }] });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toContain("newData differs from the value 'updates' writes at '/a'");
  });

  test("matching newData, or none, evaluates the value 'updates' writes", () => {
    const updates = [{ path: '/a/', value: 'str' }, { path: '/b', value: 1 }];
    expect(run({ operation: 'write', path: '/a', newData: 'str', updates }).decision).toBe('DENY');
    expect(run({ operation: 'write', path: '/a', updates }).decision).toBe('DENY');
    expect(run({ operation: 'validate', path: '/a', updates: [{ path: '/a', value: 2 }] }).decision).toBe('ALLOW');
  });
});

describe('#1262: direct @pyric/rules refuses SDK-invalid written data as UNSUPPORTED', () => {
  const sampleFn = () => 1;

  test('write and validate refuse invalid keys in newData with SDK text', () => {
    for (const key of ['bad.key', 'bad#key', 'bad$key', 'bad/key', 'bad[key', 'bad]key', '', 'bad\x00key']) {
      const expected = `set failed: value argument  contains an invalid key (${key}) in property 'validation.node'.  ${KEY_SUFFIX}`;
      for (const operation of ['write', 'validate'] as const) {
        const result = run({ operation, path: '/validation/node', newData: { [key]: 1 } });
        expect(result.decision).toBe('UNSUPPORTED');
        expect(result.unsupported).toBe(true);
        expect(result.trace).toEqual([]);
        expect(result.reason).toBe(expected);
      }
    }
  });

  test('write refuses NaN, +-Infinity, undefined, functions, .value beside children, and depth/cycle/length limits', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const cases: Array<[string, unknown, string]> = [
      ['NaN child', { a: NaN }, "set failed: value argument contains NaN in property 'validation.node.a'"],
      ['+Infinity', { a: Infinity }, "set failed: value argument contains Infinity in property 'validation.node.a'"],
      ['-Infinity', { a: -Infinity }, "set failed: value argument contains -Infinity in property 'validation.node.a'"],
      ['top-level undefined', undefined, "set failed: value argument contains undefined in property 'validation.node'"],
      ['nested undefined', { a: undefined }, "set failed: value argument contains undefined in property 'validation.node.a'"],
      ['array element undefined', ['a', undefined], "set failed: value argument contains undefined in property 'validation.node.1'"],
      ['function value', sampleFn, `set failed: value argument contains a function in property 'validation.node' with contents = ${String(sampleFn)}`],
      ['.value beside child', { '.value': 1, a: 2 }, 'set failed: value argument  contains ".value" child in property \'validation.node\' in addition to actual children.'],
      ['key path > 768 bytes', { ['b'.repeat(766)]: 1 }, 'set failed: value argument has a key path longer than 768 bytes (783).'],
      ['cyclic object', cycle, 'exceeds the maximum depth that can be written (32) or object contains a cycle'],
    ];
    for (const [_label, newData, expected] of cases) {
      const result = run({ operation: 'write', path: '/validation/node', newData });
      expect(result.decision).toBe('UNSUPPORTED');
      expect(result.unsupported).toBe(true);
      expect(result.trace).toEqual([]);
      expect(result.reason).toContain(expected);
    }
  });

  test('update and updates entries validate written values with update prefix and combined path', () => {
    const patchDot = run({ operation: 'update', path: '/users', newData: { c: { 'a.b': 1 } } });
    expect(patchDot.decision).toBe('UNSUPPORTED');
    expect(patchDot.reason).toBe(
      `update failed: values argument  contains an invalid key (a.b) in property 'users.c'.  ${KEY_SUFFIX}`,
    );

    const patchNan = run({ operation: 'update', path: '/validation/node', newData: { a: NaN } });
    expect(patchNan.decision).toBe('UNSUPPORTED');
    expect(patchNan.reason).toBe("update failed: values argument contains NaN in property 'validation.node.a'");

    const updatesInvalid = run({
      operation: 'write',
      path: '/a',
      newData: 1,
      updates: [{ path: '/a', value: 1 }, { path: '/x', value: { 'a#': 1 } }],
    });
    expect(updatesInvalid.decision).toBe('UNSUPPORTED');
    expect(updatesInvalid.reason).toBe(
      `update failed: values argument  contains an invalid key (a#) in property 'x'.  ${KEY_SUFFIX}`,
    );
  });

  test('explain(), assertCase(), coverage exclusion, and pre-validation precedence match SDK contracts', () => {
    const badCase: RtdbCase = {
      expectation: 'ALLOW',
      operation: 'write',
      path: '/users/alice',
      auth: 'alice',
      newData: { 'a.b': 1 },
    };
    const explained = open.explain(badCase);
    expect(explained.decision).toBe('UNSUPPORTED');
    expect(explained.unsupported).toBe(true);
    expect(explained.reason).toContain('invalid key (a.b)');
    expect(() => assertCase(open, badCase)).toThrow(RulesUnsupportedError);

    const summary = open.simulate([badCase]);
    expect(summary.unsupported).toBe(1);
    expect(summary.coverage.rules.every((rule) => rule.evaluated === 0)).toBe(true);

    // Path, /.info, update-key, and updates-mismatch checks retain precedence.
    expect(run({ operation: 'write', path: '/users/a.b', newData: { 'x.y': 1 } }).reason).toContain('invalid path');
    expect(run({ operation: 'write', path: '/.info/x', newData: NaN }).reason).toBe("set failed = Can't modify data under /.info/");
    expect(run({ operation: 'update', path: '/users', newData: { 'bad.key': { 'x.y': 1 } } }).reason).toContain('in path /bad.key');
    expect(run({
      operation: 'write',
      path: '/a',
      newData: 'different',
      updates: [{ path: '/a', value: { 'a#': 1 } }],
    }).reason).toContain("newData differs from the value 'updates' writes at '/a'");
  });

  test('controls: .priority, .value, .sv, sparse array holes, omitted newData, and __proto__ still evaluate', () => {
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.priority': 1, name: 'Alice' } }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.value': 'ok', '.priority': 1 } }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.sv': 'timestamp' } }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.sv': { increment: 1 } } }).decision).toBe('ALLOW');
    // eslint-disable-next-line no-sparse-arrays
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: ['a', , 'c'] }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice' }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/__proto__', auth: '__proto__', newData: JSON.parse('{"__proto__":1,"constructor":2}') }).decision).toBe('ALLOW');
  });
});
