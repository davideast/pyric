// Regression tests for RTDB policy lowering soundness edge cases:
// 1. absentEmptyMap (.get(k, {})) vs guaranteed alwaysMap (x is map ? x : {})
// 2. Boolean auth.token claim narrowing and negation
// 3. Stepping .uid / .token.<claim> off auth object vs flat nullable bindings
// 4. Preserving operand and fallback guards on empty-map .get() calls
// 5. Failing closed on invalid/traversal dynamic keys under negation and == null
// 6. Closed-schema duplicate/permissive wildcard rejection, key guard parens, and shadowed let after
import { describe, expect, test } from 'bun:test';
import type { Expression } from '../../src/grammar/FirestoreAST.js';
import { firestoreGrammar, firestoreSemantics } from '../../src/grammar/FirestoreParser.js';
import { rtdbRules } from '../../src/api/rtdb.js';
import { createPolicyContext, evalIRExpr, revivePolicyValue } from '../../src/policy/eval-ir.js';
import {
  safeDynamicChildKeyGuard,
  verifyRtdbClosedSchema,
} from '../../src/policy/rtdb-bindings.js';
import { lowerRtdbExpression, type RtdbBindings } from '../../src/policy/rtdb.js';

function parseExpr(source: string): Expression {
  const match = firestoreGrammar.match(source, 'Expr');
  if (match.failed()) throw new Error(match.message);
  return firestoreSemantics(match).toAST() as Expression;
}

interface SimCase {
  expr: string;
  bindings?: RtdbBindings;
  before?: unknown;
  after?: unknown;
  input?: Record<string, unknown>;
  auth?: { uid: string; token?: Record<string, unknown> } | null;
  rootData?: Record<string, unknown>;
  path?: string;
  rulePath?: string[];
  expectAllowed: boolean;
  checkStandalone?: boolean;
}

function judgeStandalone(expr: string, before: unknown, after: unknown, input?: Record<string, unknown>): boolean {
  try {
    const state = { nodes: 0 };
    const scope: Record<string, unknown> = Object.create(null);
    scope.before = revivePolicyValue(before, state);
    scope.after = revivePolicyValue(after, state);
    scope.input = revivePolicyValue(input ?? {}, state);
    return evalIRExpr(parseExpr(expr), createPolicyContext(8192, new Map()), scope) === true;
  } catch {
    return false;
  }
}

function runRtdbCase(c: SimCase): { predicate: string; allowed: boolean } {
  const bindings: RtdbBindings = c.bindings ?? { before: 'data', after: 'newData' };
  const lowered = lowerRtdbExpression(parseExpr(c.expr), bindings);
  expect(lowered.predicate, `expected lowering to succeed for: ${c.expr}\nproblems: ${lowered.problems.join('; ')}`).toBeDefined();
  const segments = c.rulePath ?? ['item'];
  let tree: Record<string, unknown> = { '.write': lowered.predicate! };
  for (let i = segments.length - 1; i >= 0; i--) {
    tree = { [segments[i]!]: tree };
  }
  const data: Record<string, unknown> = c.rootData ? structuredClone(c.rootData) : {};
  if (c.before !== undefined && c.before !== null) {
    let cursor = data;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      const next = (cursor[seg] as Record<string, unknown> | undefined) ?? {};
      cursor[seg] = next;
      cursor = next;
    }
    const targetPath = c.path ?? '/' + segments.join('/');
    const leafKey = targetPath.split('/').filter(Boolean).at(-1)!;
    cursor[leafKey] = c.before;
  }
  const rules = rtdbRules({ rules: tree });
  const [row] = rules.simulate([{
    path: c.path ?? '/' + segments.join('/'),
    operation: 'write',
    auth: c.auth ?? null,
    now: 1_700_000_000_000,
    data,
    newData: c.after,
  }]).cases;
  expect(row?.unsupported, `unsupported predicate for ${c.expr}: ${row?.reason}\n${lowered.predicate}`).toBe(false);
  const allowed = row!.decision === 'ALLOW';
  if (c.checkStandalone !== false) {
    const standaloneOk = judgeStandalone(c.expr, c.before ?? null, c.after ?? null, c.input);
    expect(standaloneOk, `standalone mismatch for ${c.expr}`).toBe(c.expectAllowed);
  }
  expect(allowed, `RTDB mismatch for ${c.expr}\npredicate: ${lowered.predicate}`).toBe(c.expectAllowed);
  return { predicate: lowered.predicate!, allowed };
}

describe('RTDB lowering soundness regressions: absentEmptyMap vs alwaysMap', () => {
  const uidBindings: RtdbBindings = {
    before: 'data',
    after: 'newData',
    'input.uid': { kind: 'auth.uid' },
  };

  test('denies primitive leaf values returned by .get(k, {}) across all 9 checks', () => {
    runRtdbCase({ expr: "after.get('k', {}) is map", after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: "!(after.get('k', {}) is int)", after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: "after.get('k', {}) != 5", after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: "after.get('k', {}) != true", after: { k: true }, expectAllowed: false });
    runRtdbCase({
      expr: "after.get('k', {}) != input.uid",
      bindings: uidBindings,
      after: { k: 'u1' },
      input: { uid: 'u1' },
      auth: { uid: 'u1' },
      expectAllowed: false,
    });
    runRtdbCase({ expr: "after.get('k', {}).get('x', null) == null", after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: "!('x' in after.get('k', {}))", after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: "!(after.get('k', {}).keys().hasAll(['x']))", after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: "after.get('k', {}).keys().hasAll([])", after: { k: 5 }, expectAllowed: false });
  });

  test('still allows absent key defaulting to {} and present nested maps', () => {
    runRtdbCase({ expr: "after.get('k', {}) is map", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}) is map", after: { k: { x: 1 } }, expectAllowed: true });
    runRtdbCase({ expr: "!(after.get('k', {}) is int)", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}) != 5", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}) != 5", after: { k: 6 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}) == 5", after: { k: 5 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}) != true", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({
      expr: "after.get('k', {}) != input.uid",
      bindings: uidBindings,
      after: { a: 1 },
      input: { uid: 'u1' },
      auth: { uid: 'u1' },
      expectAllowed: true,
    });
    runRtdbCase({ expr: "after.get('k', {}).get('x', null) == null", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}).get('x', null) == null", after: { k: { y: 2 } }, expectAllowed: true });
    runRtdbCase({ expr: "!('x' in after.get('k', {}))", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({ expr: "!('x' in after.get('k', {}))", after: { k: { x: 1 } }, expectAllowed: false });
    runRtdbCase({ expr: "!(after.get('k', {}).keys().hasAll(['x']))", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}).keys().hasAll([])", after: { a: 1 }, expectAllowed: true });
    runRtdbCase({ expr: "after.get('k', {}).keys().hasAll([])", after: { k: { x: 1 } }, expectAllowed: true });
    runRtdbCase({ expr: "(after.x == 1) != after.get('k', {})", after: { x: 1, k: true }, expectAllowed: false });
    runRtdbCase({ expr: "(after.x == 1) != after.get('k', {})", after: { x: 1 }, expectAllowed: true });
  });

  test('refuses unproven ternary map fallback and mixed empty-map/null ternaries', () => {
    const unproven = lowerRtdbExpression(
      parseExpr('(before == null ? after : {}) is map'),
      { before: 'data', after: 'newData' },
    );
    expect(unproven.predicate).toBeUndefined();

    const mixed = lowerRtdbExpression(
      parseExpr("(before != null ? after.get('k', {}) : null) == null"),
      { before: 'data', after: 'newData' },
    );
    expect(mixed.predicate).toBeUndefined();

    // Verified `x is map ? x : {}` remains lowered and sound on primitives.
    runRtdbCase({ expr: '(after is map ? after : {}) is map', after: 5, expectAllowed: true });
    runRtdbCase({ expr: '(after is map ? after : {}) != 5', after: 5, expectAllowed: true });
    runRtdbCase({
      expr: '(before == null && after is map ? after : {}) is map',
      before: null,
      after: 5,
      expectAllowed: true,
    });
  });
});

describe('RTDB lowering soundness regressions: boolean auth.token claims', () => {
  const bindings: RtdbBindings = {
    before: 'data',
    after: 'newData',
    'input.isAdmin': { kind: 'auth.token', claim: 'admin', type: 'boolean' },
  };

  test('negated and narrowed boolean auth.token claims fail closed on missing or non-bool values', () => {
    const cases: Array<[string, Record<string, unknown>, unknown, Record<string, unknown>, boolean]> = [
      ['!input.isAdmin', { a: 1 }, null, {}, false],
      ['!input.isAdmin', { a: 1 }, 'yes', { admin: 'yes' }, false],
      ['!input.isAdmin', { a: 1 }, false, { admin: false }, true],
      ['!input.isAdmin', { a: 1 }, true, { admin: true }, false],
      ['!(after.flag ? input.isAdmin : true)', { flag: true }, 'yes', { admin: 'yes' }, false],
      ['!(after.flag ? input.isAdmin : true)', { flag: true }, false, { admin: false }, true],
    ];
    for (const [expr, after, isAdmin, token, expectAllowed] of cases) {
      runRtdbCase({ expr, bindings, after, input: { isAdmin }, auth: { uid: 'u1', token }, expectAllowed });
    }
  });
});

describe('RTDB lowering soundness regressions: auth object member stepping', () => {
  const authBindings: RtdbBindings = {
    before: 'data',
    after: 'newData',
    'input.auth': 'auth',
  };

  test('stepping .uid and .token.<claim> off auth fails closed on unauth and missing claims', () => {
    const emptyToken = { uid: 'u1', token: {} };
    const cases: Array<[string, { uid: string; token?: Record<string, unknown> } | null]> = [
      ["input.auth.uid != 'banned'", null],
      ['input.auth.uid == null', null],
      ['input.auth.uid == input.auth.uid', null],
      ["input.auth.token.role != 'banned'", null],
      ["input.auth.token.role != 'banned'", emptyToken],
      ['!(input.auth.token.admin is bool)', null],
      ['!(input.auth.token.admin is bool)', emptyToken],
      ["input.auth.token.custom.sub != 'x'", emptyToken],
    ];
    for (const [expr, auth] of cases) {
      runRtdbCase({ expr, bindings: authBindings, after: { a: 1 }, input: { auth }, auth, expectAllowed: false });
    }
  });

  test('allows valid stepped auth properties and preserves flat nullable bindings', () => {
    runRtdbCase({
      expr: "input.auth.uid != 'banned'",
      bindings: authBindings,
      after: { a: 1 },
      input: { auth: { uid: 'u1', token: {} } },
      auth: { uid: 'u1', token: {} },
      expectAllowed: true,
    });
    runRtdbCase({
      expr: "input.auth.token.role != 'banned'",
      bindings: authBindings,
      after: { a: 1 },
      input: { auth: { uid: 'u1', token: { role: 'member' } } },
      auth: { uid: 'u1', token: { role: 'member' } },
      expectAllowed: true,
    });
    runRtdbCase({
      expr: "input.auth.token.role != 'banned'",
      bindings: authBindings,
      after: { a: 1 },
      input: { auth: { uid: 'u1', token: { role: 'banned' } } },
      auth: { uid: 'u1', token: { role: 'banned' } },
      expectAllowed: false,
    });
    runRtdbCase({
      expr: '!(input.auth.token.admin is bool)',
      bindings: authBindings,
      after: { a: 1 },
      input: { auth: { uid: 'u1', token: { admin: 'yes' } } },
      auth: { uid: 'u1', token: { admin: 'yes' } },
      expectAllowed: true,
    });
    runRtdbCase({
      expr: "input.auth.token.custom.sub != 'x'",
      bindings: authBindings,
      after: { a: 1 },
      input: { auth: { uid: 'u1', token: { custom: { sub: 'y' } } } },
      auth: { uid: 'u1', token: { custom: { sub: 'y' } } },
      expectAllowed: true,
    });
    // Flat nullable auth.token binding keeps nullable parity when host passes null.
    const flatBindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.uid': { kind: 'auth.uid' },
      'input.role': 'auth.token.role',
    };
    runRtdbCase({
      expr: "input.role != 'banned'",
      bindings: flatBindings,
      after: { a: 1 },
      input: { uid: null, role: null },
      auth: null,
      expectAllowed: true,
    });
    runRtdbCase({
      expr: 'input.uid == null',
      bindings: flatBindings,
      after: { a: 1 },
      input: { uid: null, role: null },
      auth: null,
      expectAllowed: true,
    });
    // Nested stepping beyond a flat auth.token prefix still guards missing sub-claim.
    const nestedBindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.claims': { kind: 'auth.token', claim: 'custom' },
    };
    runRtdbCase({
      expr: "input.claims.sub != 'x'",
      bindings: nestedBindings,
      after: { a: 1 },
      input: { claims: {} },
      auth: { uid: 'u1', token: { custom: {} } },
      expectAllowed: false,
    });
  });
});

describe('RTDB lowering soundness regressions: preserved guards on emptyMap.get()', () => {
  test('fails closed on non-string dynamic key across equality and ternary fallback', () => {
    runRtdbCase({ expr: '{}.get(after.k, null) == null', after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: 'null == {}.get(after.k, null)', after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: '{}.get(after.k, null) == {}.get(after.m, null)', after: { k: 'ok', m: 5 }, expectAllowed: false });
    runRtdbCase({ expr: '{}.get(after.k, null) != 1', after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: '1 != {}.get(after.k, null)', after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: '{}.get(after.k, null) != true', after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: 'true != {}.get(after.k, null)', after: { k: 5 }, expectAllowed: false });
    runRtdbCase({ expr: '{}.get(after.k, null) != (after.x > 0)', after: { k: 5, x: 1 }, expectAllowed: false });
    runRtdbCase({
      expr: '(before != null && after is map ? after : {}.get(after.k, {})) is map',
      before: null,
      after: { k: 5 },
      expectAllowed: false,
    });
    runRtdbCase({
      expr: '(before == null ? {}.get(after.k, null) : after) == null',
      before: null,
      after: { k: 5 },
      expectAllowed: false,
    });
    runRtdbCase({
      expr: '(before == null ? {}.get(after.k, null) : after) == null',
      before: null,
      after: { k: 'ok' },
      expectAllowed: true,
    });
    // Shortcut for `x is map ? x : {}` does not discard guards on the else branch.
    runRtdbCase({
      expr: '(after is map ? after : {}.get(after.k, {})) is map',
      after: { k: 'ok' },
      expectAllowed: true,
    });
    runRtdbCase({
      expr: '(after is map ? after : {}.get(after.k, {})) is map',
      after: 5,
      expectAllowed: false,
    });
    // Unproven ternary with guarded fallback is refused rather than lowering unsafely.
    const refused = lowerRtdbExpression(
      parseExpr('(before != null ? after : {}.get(after.k, {})) is map'),
      { before: 'data', after: 'newData' },
    );
    expect(refused.predicate).toBeUndefined();
    // Valid string key still succeeds.
    runRtdbCase({ expr: '{}.get(after.k, null) == null', after: { k: 'ok' }, expectAllowed: true });
    runRtdbCase({ expr: '{}.get(after.k, null) != 1', after: { k: 'ok' }, expectAllowed: true });
    runRtdbCase({
      expr: '(before != null && after is map ? after : {}.get(after.k, {})) is map',
      before: null,
      after: { k: 'ok' },
      expectAllowed: true,
    });
  });
});

describe('RTDB lowering soundness regressions: dynamic key guards fail closed', () => {
  test('denies traversal/invalid auth.uid and wildcard keys under == null', () => {
    const userBindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.user': {
        snapshot: 'root',
        segments: ['users', { auth: 'uid' }],
        nullable: true,
      },
    };
    runRtdbCase({
      expr: 'input.user == null',
      bindings: userBindings,
      after: { a: 1 },
      auth: { uid: '../admin' },
      rootData: { users: {} },
      expectAllowed: false,
      checkStandalone: false,
    });
    runRtdbCase({
      expr: 'input.user == null',
      bindings: userBindings,
      after: { a: 1 },
      auth: { uid: 'clean-user' },
      rootData: { users: {} },
      expectAllowed: true,
      checkStandalone: false,
    });

    const slotBindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.other': {
        snapshot: 'root',
        segments: ['slots', { wildcard: '$slot' }],
        nullable: true,
      },
    };
    runRtdbCase({
      expr: 'input.other == null',
      bindings: slotBindings,
      after: { a: 1 },
      rulePath: ['items', '$slot'],
      path: '/items/.priority',
      rootData: { slots: {} },
      expectAllowed: false,
      checkStandalone: false,
    });
    runRtdbCase({
      expr: 'input.other == null',
      bindings: slotBindings,
      after: { a: 1 },
      rulePath: ['items', '$slot'],
      path: '/items/s0',
      rootData: { slots: {} },
      expectAllowed: true,
      checkStandalone: false,
    });
  });

  test('denies slash/forbidden keys under negated dynamic inExpr and .get() == null', () => {
    runRtdbCase({
      expr: '!(after.k in after)',
      after: { k: 'a/b' },
      expectAllowed: false,
      checkStandalone: false,
    });
    runRtdbCase({
      expr: 'after.get(after.k, null) == null',
      after: { k: 'a/b' },
      expectAllowed: false,
      checkStandalone: false,
    });
    runRtdbCase({
      expr: '!(after.k in after)',
      after: { k: '.value' },
      expectAllowed: false,
      checkStandalone: false,
    });
    runRtdbCase({
      expr: 'after.get(after.k, null) == null',
      after: { k: '' },
      expectAllowed: false,
      checkStandalone: false,
    });
    // Safe keys retain expected parity.
    runRtdbCase({ expr: '!(after.k in after)', after: { k: 'missing' }, expectAllowed: true });
    runRtdbCase({ expr: 'after.get(after.k, null) == null', after: { k: 'missing' }, expectAllowed: true });
  });
});

describe('RTDB lowering secondary hardening regressions', () => {
  test('verifyRtdbClosedSchema rejects dual wildcards and permissive wildcard siblings', () => {
    const dualPermissive = verifyRtdbClosedSchema(
      {
        item: {
          a: { '.validate': true },
          $other: { '.validate': false },
          $bypass: { '.validate': true },
        },
      },
      ['item'],
      { path: [], allowedKeys: ['a'] },
    );
    expect(dualPermissive).toBeDefined();

    const dualClosed = verifyRtdbClosedSchema(
      {
        item: {
          a: { '.validate': true },
          $other: { '.validate': false },
          $second: { '.validate': false },
        },
      },
      ['item'],
      { path: [], allowedKeys: ['a'] },
    );
    expect(dualClosed).toContain('Duplicate wildcard');

    const singleClosed = verifyRtdbClosedSchema(
      {
        item: {
          a: { '.validate': true },
          $other: { '.validate': false },
        },
      },
      ['item'],
      { path: [], allowedKeys: ['a'] },
    );
    expect(singleClosed).toBeUndefined();
  });

  test('safeDynamicChildKeyGuard parenthesizes compound expressions without extra parens on simple ones', () => {
    const compound = safeDynamicChildKeyGuard('a + b');
    expect(compound).toContain('(a + b).length > 0');
    expect(compound).toContain('!(a + b).contains("/")');

    const simple = safeDynamicChildKeyGuard('$slot');
    expect(simple).toContain('$slot.length > 0');
    expect(simple).not.toContain('($slot)');
  });

  test('direct lowerRtdbExpression does not treat shadowed let after as a delete bypass', () => {
    const shadowed = lowerRtdbExpression(
      parseExpr('after == null || before == 1'),
      { before: 'data', after: 'newData' },
      {},
      [{ name: 'after', value: parseExpr('before') }],
    );
    expect(shadowed.predicate).toBeDefined();
    expect(shadowed.placement?.enforcesDeletes).toBe(true);
    expect(shadowed.placement?.allowedOperations).not.toContain('.validate');

    const shadowedHasOnly = lowerRtdbExpression(
      parseExpr("after == null || after.keys().hasOnly(['a'])"),
      { before: 'data', after: 'newData' },
      { allowClosedSchema: true },
      [{ name: 'after', value: parseExpr('before') }],
    );
    expect(shadowedHasOnly.predicate).toBeUndefined();
  });
});
