/**
 * Regression coverage for #1262: RTDB simulate refuses written data the client
 * SDK refuses in `validateFirebaseData` (invalid keys, NaN, ±Infinity,
 * undefined, functions, `.value` beside real children), reporting UNSUPPORTED
 * with the SDK's exact error text across `write`, `validate`, `update`, and
 * `updates`, while allowing `.priority`, `.value`, `.sv`, and prototype-named
 * keys to evaluate.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { initializeSandbox } from 'pyric/sandbox';
import { getAdminDatabase, ref, set, update } from 'pyric/database';
import { assertCase, RulesUnsupportedError, rtdbRules, type RtdbCase } from 'pyric/rules';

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

/** The synchronous error message a refused in-page SDK write throws. */
function sdkRefusal(write: () => unknown): string {
  try {
    const result = write();
    if (result !== null && typeof result === 'object' && 'catch' in result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the SDK write to throw synchronously');
}

interface CaptureCase {
  label: string;
  message: string;
}

const syncValidationCapture = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../../../conformance/observations/rtdb-modular/rtdb-modular-sync-write-and-disconnect-validation.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
) as { behavior: { cases: CaptureCase[] } };

function capturedMessage(label: string): string {
  const entry = syncValidationCapture.behavior.cases.find((item) => item.label === label);
  if (entry === undefined) throw new Error(`missing capture case ${label}`);
  return entry.message;
}

const KEYS_RULE = 'Keys must be non-empty strings and can\'t contain ".", "#", "$", "/", "[", or "]"';
const sampleFn = () => 1;

describe('#1262: RTDB simulate refuses written data the SDK refuses', () => {
  test('write and validate refuse invalid keys in newData with captured SDK text', () => {
    const keyCases: Array<[key: string, captureLabel?: string]> = [
      ['bad.key', 'set-dot-key'],
      ['bad#key', 'set-hash-key'],
      ['bad$key', 'set-dollar-key'],
      ['bad/key', 'set-slash-key'],
      ['bad[key', 'set-lbracket-key'],
      ['bad]key', 'set-rbracket-key'],
      ['', undefined],
      ['bad\x00key', undefined],
    ];
    for (const [key, captureLabel] of keyCases) {
      const expected = captureLabel !== undefined
        ? capturedMessage(captureLabel)
        : `set failed: value argument  contains an invalid key (${key}) in property 'validation.node'.  ${KEYS_RULE}`;
      for (const operation of ['write', 'validate'] as const) {
        const result = run({ operation, path: '/validation/node', newData: { [key]: 1 } });
        expect(result.decision).toBe('UNSUPPORTED');
        expect(result.unsupported).toBe(true);
        expect(result.trace).toEqual([]);
        expect(result.reason).toBe(expected);
      }
    }
  });

  test('write refuses NaN, ±Infinity, undefined, functions, and .value beside children', () => {
    const cases: Array<[label: string, newData: unknown, expected: string]> = [
      ['NaN child', { a: NaN }, capturedMessage('set-nan-child')],
      ['+Infinity child', { a: Infinity }, capturedMessage('set-positive-infinity')],
      ['-Infinity child', { a: -Infinity }, capturedMessage('set-negative-infinity')],
      ['top-level NaN', NaN, "set failed: value argument contains NaN in property 'validation.node'"],
      ['top-level undefined', undefined, capturedMessage('set-undefined')],
      ['nested undefined', { a: undefined }, "set failed: value argument contains undefined in property 'validation.node.a'"],
      ['array element undefined', ['a', undefined, 'c'], "set failed: value argument contains undefined in property 'validation.node.1'"],
      ['function value', sampleFn, capturedMessage('set-function')],
      ['.value beside child', { '.value': 1, a: 2 }, capturedMessage('set-value-beside-child')],
    ];
    for (const [_label, newData, expected] of cases) {
      const result = run({ operation: 'write', path: '/validation/node', newData });
      expect(result.decision).toBe('UNSUPPORTED');
      expect(result.unsupported).toBe(true);
      expect(result.reason).toBe(expected);
    }
  });

  test('update refuses invalid patch values using the update prefix and combined path', () => {
    const dotResult = run({ operation: 'update', path: '/users', newData: { c: { 'a.b': 1 } } });
    expect(dotResult.decision).toBe('UNSUPPORTED');
    expect(dotResult.reason).toBe(
      `update failed: values argument  contains an invalid key (a.b) in property 'users.c'.  ${KEYS_RULE}`,
    );

    const nanResult = run({ operation: 'update', path: '/validation/node', newData: { a: NaN } });
    expect(nanResult.decision).toBe('UNSUPPORTED');
    expect(nanResult.reason).toBe(capturedMessage('update-nan-child'));

    const nestedSlash = run({ operation: 'update', path: '/', newData: { 'a/b': { 'x/y': 1 } } });
    expect(nestedSlash.decision).toBe('UNSUPPORTED');
    expect(nestedSlash.reason).toBe(
      `update failed: values argument  contains an invalid key (x/y) in property 'a.b'.  ${KEYS_RULE}`,
    );
  });

  test('updates entries refuse invalid written values using the update prefix at each entry path', () => {
    const result = run({
      operation: 'write',
      path: '/a',
      newData: 1,
      updates: [
        { path: '/a', value: 1 },
        { path: '/x', value: { 'a#': 1 } },
      ],
    });
    expect(result.decision).toBe('UNSUPPORTED');
    expect(result.reason).toBe(
      `update failed: values argument  contains an invalid key (a#) in property 'x'.  ${KEYS_RULE}`,
    );

    const nanEntry = run({
      operation: 'validate',
      path: '/a',
      updates: [{ path: '/a', value: { b: NaN } }],
    });
    expect(nanEntry.decision).toBe('UNSUPPORTED');
    expect(nanEntry.reason).toBe("update failed: values argument contains NaN in property 'a.b'");
  });

  test('matches the in-page SDK plane error message verbatim for set() and update()', () => {
    const db = getAdminDatabase(initializeSandbox());
    const setPayloads: unknown[] = [
      { 'a.b': 1 },
      { 'a/b': 1 },
      { a: NaN },
      Infinity,
      -Infinity,
      undefined,
      sampleFn,
      { '.value': 1, a: 2 },
    ];
    for (const payload of setPayloads) {
      const sdkMessage = sdkRefusal(() => set(ref(db, 'validation/node'), payload));
      const simResult = run({ operation: 'write', path: '/validation/node', newData: payload });
      expect(simResult.decision).toBe('UNSUPPORTED');
      expect(simResult.reason).toBe(sdkMessage);
    }

    const updatePatches: Record<string, unknown>[] = [
      { c: { 'a.b': 1 } },
      { a: NaN },
      { 'nested/child': { 'a#': 1 } },
    ];
    for (const patch of updatePatches) {
      const sdkMessage = sdkRefusal(() => update(ref(db, 'validation/node'), patch));
      const simResult = run({ operation: 'update', path: '/validation/node', newData: patch });
      expect(simResult.decision).toBe('UNSUPPORTED');
      expect(simResult.reason).toBe(sdkMessage);
    }
  });

  test('explain() and assertCase() surface UNSUPPORTED and coverage excludes refused cases', () => {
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
    expect(summary.passed).toBe(0);
    expect(summary.failed).toBe(0);
    expect(summary.coverage.files[0]?.covered).toBe(0);
    expect(summary.coverage.rules.every((rule) => rule.evaluated === 0)).toBe(true);
  });

  test('path, /.info, and update-key checks still run before written data validation', () => {
    const badPath = run({ operation: 'write', path: '/users/a.b', newData: { 'x.y': 1 } });
    expect(badPath.decision).toBe('UNSUPPORTED');
    expect(badPath.reason).toContain('child failed: path argument was an invalid path = "/users/a.b"');

    const infoWrite = run({ operation: 'write', path: '/.info/x', newData: NaN });
    expect(infoWrite.decision).toBe('UNSUPPORTED');
    expect(infoWrite.reason).toBe("set failed = Can't modify data under /.info/");

    const badUpdateKey = run({ operation: 'update', path: '/users', newData: { 'bad.key': { 'x.y': 1 } } });
    expect(badUpdateKey.decision).toBe('UNSUPPORTED');
    expect(badUpdateKey.reason).toContain('contains an invalid key (bad.key) in path /bad.key');

    const disagreeingUpdates = run({
      operation: 'write',
      path: '/a',
      newData: 'different',
      updates: [{ path: '/a', value: { 'a#': 1 } }],
    });
    expect(disagreeingUpdates.decision).toBe('UNSUPPORTED');
    expect(disagreeingUpdates.reason).toContain("newData differs from the value 'updates' writes at '/a'");
  });

  test('controls: .priority, .value, .sv, sparse array holes, omitted newData, and prototype-named keys still evaluate', () => {
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.priority': 1, name: 'Alice' } }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.value': 'ok', '.priority': 1 } }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.sv': 'timestamp' } }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: { '.sv': { increment: 1 } } }).decision).toBe('ALLOW');
    // eslint-disable-next-line no-sparse-arrays
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice', newData: ['a', , 'c'] }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/alice', auth: 'alice' }).decision).toBe('ALLOW');
    expect(run({ operation: 'write', path: '/users/__proto__', auth: '__proto__', newData: JSON.parse('{"__proto__":1,"constructor":2}') }).decision).toBe('ALLOW');
    expect(run({ operation: 'update', path: '/users', auth: 'alice', newData: { alice: { '.priority': 2, '.value': 42 } } }).decision).toBe('ALLOW');
  });
});
