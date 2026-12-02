import { describe, expect, test } from 'bun:test';
import { rtdbRules } from '../../src/index.js';
import {
  RTDB_INFO_READ_EXEMPTION_REASON,
  compileRtdbRules,
  isRtdbInfoReadExempt,
  rtdbRulesSourceRejection,
  simulateRtdbRules,
} from '../../src/internal/rtdb.js';

const DENY_ALL = {
  rules: {
    '.read': false,
    '.write': false,
    items: { $id: { '.read': 'auth != null' } },
  },
};

const EMPTY_RULES = { rules: {} };

const DYNAMIC_RULES = {
  rules: {
    $branch: {
      '.read': 'auth != null && auth.uid == $branch',
      '.write': 'auth != null && auth.uid == $branch',
    },
  },
};

const INFO_PATHS = ['/.info', '/.info/connected', '/.info/serverTimeOffset', '/.info/nonexistent_key'] as const;

describe('RTDB /.info/* read exemption (#3511)', () => {
  test('isRtdbInfoReadExempt distinguishes reads under /.info from sibling paths and writes', () => {
    for (const path of [...INFO_PATHS, '.info', '.info/connected', '.info/$key', '//.info/connected']) {
      expect(isRtdbInfoReadExempt('read', path)).toBe(true);
      expect(isRtdbInfoReadExempt('write', path)).toBe(false);
      expect(isRtdbInfoReadExempt('update', path)).toBe(false);
      expect(isRtdbInfoReadExempt('validate', path)).toBe(false);
    }
    for (const path of ['/', '', '/.info2/x', '/items/.info', '/items/a']) {
      expect(isRtdbInfoReadExempt('read', path)).toBe(false);
    }
  });

  for (const [label, json] of [
    ['explicit root deny-all', DENY_ALL],
    ['empty rules (default deny)', EMPTY_RULES],
    ['dynamic root wildcard rules', DYNAMIC_RULES],
  ] as const) {
    test(`rtdbRules().simulate allows unauthenticated and authenticated reads under ${label}`, () => {
      const ruleset = rtdbRules(json);
      for (const auth of [null, { uid: 'alice' }] as const) {
        const summary = ruleset.simulate(
          INFO_PATHS.map((path) => ({
            operation: 'read' as const,
            path,
            auth,
            expectation: 'ALLOW' as const,
          })),
        );
        expect(summary.failed).toBe(0);
        expect(summary.unsupported).toBe(0);
        expect(summary.passed).toBe(INFO_PATHS.length);
        for (const result of summary.cases) {
          expect(result.decision).toBe('ALLOW');
          expect(result.matchedPath).toBe('/.info');
          expect(result.matchedRule).toBe('');
          expect(result.reason).toBe(RTDB_INFO_READ_EXEMPTION_REASON);
          expect(result.trace).toEqual([]);
        }
        // Exemption must not count ancestor rule nodes as evaluated.
        for (const rule of summary.coverage.rules) {
          expect(rule.evaluated).toBe(0);
          expect(rule.status).toBe('never-evaluated');
        }
      }
    });
  }

  test('simulateRtdbRules returns the same exemption outcome and still rejects malformed queries', () => {
    const compiled = compileRtdbRules(DENY_ALL);
    const allowed = simulateRtdbRules(compiled, {
      operation: 'read',
      path: '/.info/serverTimeOffset',
      auth: null,
      mockData: {},
    });
    expect(allowed).toEqual({
      success: true,
      data: {
        allowed: true,
        matchedPath: '/.info',
        matchedRule: '',
        reason: RTDB_INFO_READ_EXEMPTION_REASON,
        pathVariableBindings: {},
        trace: [],
      },
    });

    const badQuery = simulateRtdbRules(compiled, {
      operation: 'read',
      path: '/.info',
      auth: null,
      mockData: {},
      query: { orderByChild: '$key' },
    });
    expect(badQuery.success).toBe(false);
  });

  test('coverage does not report missing .indexOn for a queried read under /.info', () => {
    const summary = rtdbRules(DENY_ALL).simulate([
      {
        operation: 'read',
        path: '/.info',
        auth: null,
        query: { orderByValue: true },
        expectation: 'ALLOW',
      },
    ]);
    expect(summary.cases[0]!.decision).toBe('ALLOW');
    expect(summary.coverage.missingIndexes).toEqual([]);
  });

  test('control paths /.info2/x and /items/a are denied, not exempted', () => {
    const ruleset = rtdbRules(DENY_ALL);
    const info2 = ruleset.simulate([{ operation: 'read', path: '/.info2/x', auth: null, expectation: 'DENY' }]).cases[0]!;
    expect(info2.decision).toBe('UNSUPPORTED');

    const item = ruleset.simulate([{ operation: 'read', path: '/items/a', auth: null, expectation: 'DENY' }]).cases[0]!;
    expect(item.decision).toBe('DENY');
    expect(item.passed).toBe(true);

    const directInfo2 = simulateRtdbRules(compileRtdbRules(DENY_ALL), {
      operation: 'read',
      path: '/.info2/x',
      auth: null,
      mockData: {},
    });
    expect(directInfo2.success).toBe(true);
    if (directInfo2.success) {
      expect(directInfo2.data.allowed).toBe(false);
    }
  });

  test('writes, updates, and validates under /.info/* remain UNSUPPORTED with SDK error text', () => {
    const ruleset = rtdbRules(DENY_ALL);
    const write = ruleset.simulate([{ operation: 'write', path: '/.info/connected', newData: false, expectation: 'DENY' }]).cases[0]!;
    expect(write.decision).toBe('UNSUPPORTED');
    expect(write.reason).toBe("set failed = Can't modify data under /.info/");

    const validate = ruleset.simulate([{ operation: 'validate', path: '/.info/connected', newData: false, expectation: 'DENY' }]).cases[0]!;
    expect(validate.decision).toBe('UNSUPPORTED');
    expect(validate.reason).toBe("set failed = Can't modify data under /.info/");

    const updateOnInfo = ruleset.simulate([{ operation: 'update', path: '/.info', newData: { connected: false }, expectation: 'DENY' }]).cases[0]!;
    expect(updateOnInfo.decision).toBe('UNSUPPORTED');
    expect(updateOnInfo.reason).toBe("update failed = Can't modify data under /.info/");

    const updateFromRoot = ruleset.simulate([{ operation: 'update', path: '/', newData: { '.info/connected': false }, expectation: 'DENY' }]).cases[0]!;
    expect(updateFromRoot.decision).toBe('UNSUPPORTED');
    expect(updateFromRoot.reason).toContain('invalid key (.info) in path /.info/connected');
  });

  test('declaring ".info" in database.rules.json is rejected with production invalid-key text', () => {
    const invalid = {
      rules: {
        '.read': false,
        '.write': false,
        '.info': { '.read': false },
      },
    };
    const rejection = rtdbRulesSourceRejection(invalid);
    expect(rejection).not.toBeNull();
    expect(rejection?.message).toContain('String can\'t contain ".", "#", "$", "/", "[", or "]"');
    expect(rtdbRules(invalid).lint().some((issue) => issue.severity === 'error')).toBe(true);
  });
});
