// Comprehensive soundness, injection, multi-diagnostic, closed-schema, and parity tests
// for expanded RTDB policy lowering (auth, now, wildcards, root.child, parent, inExpr,
// is map, keys().hasAll/hasOnly, numeric keys, dynamic .get, and placement descriptors).
import { describe, expect, test } from 'bun:test';
import type { Expression } from '../../src/grammar/FirestoreAST.js';
import { firestoreGrammar, firestoreSemantics } from '../../src/grammar/FirestoreParser.js';
import { rtdbRules } from '../../src/api/rtdb.js';
import { compilePolicy } from '../../src/policy/index.js';
import { bindRealtime } from '../../src/policy/placement.js';
import {
  buildClosedSchemaRules,
  lowerRtdbExpression,
  type LowerRtdbOptions,
  type RtdbBindings,
} from '../../src/policy/rtdb.js';
import { createPolicyContext, evalIRExpr, revivePolicyValue } from '../../src/policy/eval-ir.js';
import { createRng } from './fuzz-prng.js';

function parseExpr(source: string): Expression {
  const match = firestoreGrammar.match(source, 'Expr');
  if (match.failed()) throw new Error(match.message);
  return firestoreSemantics(match).toAST() as Expression;
}

interface SimOpts {
  path?: string;
  operation?: 'write' | 'update';
  auth?: { uid: string; token?: Record<string, unknown> } | null;
  now?: number;
  data?: Record<string, unknown>;
  newData?: unknown;
  rulePath?: string[];
  ruleKey?: '.write' | '.validate';
  extraChildren?: Record<string, unknown>;
}

function simPredicate(predicate: string, opts: SimOpts = {}): 'ALLOW' | 'DENY' {
  const ruleKey = opts.ruleKey ?? '.write';
  const segments = opts.rulePath ?? ['item'];
  const leaf: Record<string, unknown> = ruleKey === '.write'
    ? { '.write': predicate, ...(opts.extraChildren ?? {}) }
    : { '.write': true, '.validate': predicate, ...(opts.extraChildren ?? {}) };
  let tree: Record<string, unknown> = leaf;
  for (let i = segments.length - 1; i >= 0; i--) {
    tree = { [segments[i]!]: tree };
  }
  const rules = rtdbRules({ rules: tree });
  const [row] = rules.simulate([{
    path: opts.path ?? '/' + segments.join('/'),
    operation: opts.operation ?? 'write',
    auth: opts.auth ?? null,
    now: opts.now ?? 1_700_000_000_000,
    data: opts.data ?? {},
    newData: opts.newData,
  }]).cases;
  expect(row?.unsupported, `unsupported predicate: ${row?.reason}\n${predicate}`).toBe(false);
  return row!.decision as 'ALLOW' | 'DENY';
}

function evalStandalone(expr: Expression, scope: Record<string, unknown>): 'ALLOW' | 'DENY' {
  try {
    const state = { nodes: 0 };
    const revived: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(scope)) revived[k] = revivePolicyValue(v, state);
    return evalIRExpr(expr, createPolicyContext(8192, new Map()), revived) === true ? 'ALLOW' : 'DENY';
  } catch {
    return 'DENY';
  }
}

describe('RTDB lowering expansion: bindings and injection hardening', () => {
  test('validates auth, auth.uid, auth.token.<claim>, now, wildcards, root.child, and multi-hop parent', () => {
    const bindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.auth': 'auth',
      'input.authUid': { kind: 'auth.uid' },
      'input.isGateway': { kind: 'auth.token', claim: 'gateway', type: 'boolean' },
      'input.now': 'now',
      'input.slot': { kind: 'wildcard', name: '$slot' },
      'input.room': { snapshot: 'root', segments: ['rooms', { wildcard: '$session' }], nullable: true },
      'input.siblings': { snapshot: 'data', parent: 2, path: 'slots', nullable: true },
      'input.userDoc': { snapshot: 'root', segments: ['users', { auth: 'uid' }], nullable: true },
    };
    const expr = parseExpr(
      'input.auth != null && input.auth.uid != null && input.authUid is string'
      + ' && after.uid == input.authUid && after.ts == input.now'
      + ' && (input.slot == "0" || input.slot == "1")'
      + ' && input.isGateway == true'
      + ' && input.room is map && input.room.get("open", null) == true'
      + ' && input.siblings is map && input.siblings.get("0", null) == input.authUid'
      + ' && input.userDoc is map && input.userDoc.get("active", null) == true',
    );
    const res = lowerRtdbExpression(expr, bindings, { checkTiming: true, context: 'write' });
    expect(res.problems).toEqual([]);
    expect(res.predicate).toBeDefined();
    expect(res.pathVariables).toEqual(['$slot', '$session']);
    expect(res.placement?.enforcesDeletes).toBe(true);
    expect(res.placement?.allowedOperations).toEqual(['.write']);

    const baseData = {
      rooms: { s1: { open: true } },
      users: { u1: { active: true } },
      matches: { s1: { slots: { '0': 'u1' } } },
    };
    const rulePath = ['matches', '$session', 'entries', '$slot'];
    const now = 1_700_000_000_000;
    const allow = simPredicate(res.predicate!, {
      rulePath,
      path: '/matches/s1/entries/0',
      auth: { uid: 'u1', token: { gateway: true } },
      now,
      data: baseData,
      newData: { uid: 'u1', ts: now },
    });
    expect(allow).toBe('ALLOW');

    // String "true" claim must NOT coerce to boolean true.
    expect(simPredicate(res.predicate!, {
      rulePath,
      path: '/matches/s1/entries/0',
      auth: { uid: 'u1', token: { gateway: 'true' } },
      now,
      data: baseData,
      newData: { uid: 'u1', ts: now },
    })).toBe('DENY');

    // Unauthenticated request denied.
    expect(simPredicate(res.predicate!, {
      rulePath,
      path: '/matches/s1/entries/0',
      auth: null,
      now,
      data: baseData,
      newData: { uid: 'u1', ts: now },
    })).toBe('DENY');

    // Wrong slot wildcard denied.
    expect(simPredicate(res.predicate!, {
      rulePath,
      path: '/matches/s1/entries/2',
      auth: { uid: 'u1', token: { gateway: true } },
      now,
      data: baseData,
      newData: { uid: 'u1', ts: now },
    })).toBe('DENY');
  });

  test('rejects every syntax-injection, prototype-gadget, bad-parent, depth, and timing vector', () => {
    const expr = parseExpr('input.x == "ok"');
    const badBindings: RtdbBindings[] = [
      { 'input.x': { kind: 'wildcard', name: '$slot || true' } },
      { 'input.x': { kind: 'wildcard', name: 'slot' } },
      { 'input.x': { kind: 'wildcard', name: '$__proto__' } },
      { 'input.x': { kind: 'auth.token', claim: 'role == "admin" || true' } },
      { 'input.x': { kind: 'auth.token', claim: '__proto__' } },
      { 'input.x': { kind: 'auth.token', claim: 'a.constructor' } },
      { 'input.x': { kind: 'auth.token', claim: 'a.b.c.d.e.f.g.h.i' } },
      { 'input.x': 'auth.token.bad-claim' },
      { 'input.x': '$bad")||true' },
      { 'input.x': { snapshot: 'root', parent: true } },
      { 'input.x': { snapshot: 'root', parent: 1 } },
      { 'input.x': { snapshot: 'data', parent: -1 } },
      { 'input.x': { snapshot: 'data', parent: 17 } },
      { 'input.x': { snapshot: 'data', parent: 1.5 } },
      { 'input.x': { snapshot: 'root', path: 'a/.priority' } },
      { 'input.x': { snapshot: 'root', path: 'a/x") || true' } },
      { 'input.x': { snapshot: 'root', path: 'a/__proto__' } },
      { 'input.x': { snapshot: 'root', path: 'a/$bad' } },
      { 'input.x': { snapshot: 'root', segments: [{ wildcard: '$x) || true' }] } },
      { 'input.x': { snapshot: 'root', segments: Array.from({ length: 33 }, (_, i) => 'k' + i) } },
    ];
    for (const bad of badBindings) {
      const res = lowerRtdbExpression(expr, bad);
      expect(res.predicate, JSON.stringify(bad)).toBeUndefined();
      expect(res.problems.length, JSON.stringify(bad)).toBeGreaterThan(0);
    }

    // Timing checks: before cannot bind to root/now/newData; after cannot bind to root/data.
    expect(lowerRtdbExpression(parseExpr('before.x == 1'), { before: 'root' }, { checkTiming: true }).problems[0]).toContain('Wrong snapshot');
    expect(lowerRtdbExpression(parseExpr('after.x == 1'), { after: 'root' }, { checkTiming: true }).problems[0]).toContain('Wrong snapshot');
    expect(lowerRtdbExpression(parseExpr('before == 1'), { before: 'now' }, { checkTiming: true }).problems[0]).toContain('Wrong snapshot');

    // newData forbidden in .read context.
    const readRes = lowerRtdbExpression(parseExpr('after.x == 1'), { after: 'newData' }, { context: 'read' });
    expect(readRes.predicate).toBeUndefined();
    expect(readRes.problems[0]).toContain('.read');

    // Standalone-only math builtins remain explicitly refused.
    for (const fn of ['sin', 'cos', 'log1p']) {
      const r = lowerRtdbExpression(parseExpr(`math.${fn}(after.x) > 0`), { after: 'newData' });
      expect(r.predicate).toBeUndefined();
      expect(r.problems.some((p) => p.includes('standalone-only math.' + fn))).toBe(true);
    }

    // auth object blocks prototype gadgets and unknown members.
    expect(lowerRtdbExpression(parseExpr('input.a.constructor == null'), { 'input.a': 'auth' }).predicate).toBeUndefined();
    expect(lowerRtdbExpression(parseExpr('input.a.token.prototype == null'), { 'input.a': 'auth' }).predicate).toBeUndefined();

    // trustedInput blocks input bound to newData while allowing data/root/auth/now.
    const untrusted = lowerRtdbExpression(parseExpr('input.x == 1'), { input: 'newData' }, { trustedInput: true });
    expect(untrusted.predicate).toBeUndefined();
    expect(untrusted.problems[0]).toContain('trusted stored input');
    const trustedRoot = lowerRtdbExpression(parseExpr('input.x == 1'), { input: { snapshot: 'root', path: 'cfg' } }, { trustedInput: true });
    expect(trustedRoot.predicate).toBeDefined();
  });
});

describe('RTDB lowering expansion: soundness & missing-vs-null semantics', () => {
  test('dotted exact binding stays non-root by default unless nullable: true', () => {
    const strictRes = lowerRtdbExpression(parseExpr('before.n == null'), { 'before.n': 'data' });
    expect(strictRes.predicate).toBeUndefined();
    expect(strictRes.problems[0]).toContain('missing key from null');

    const nullableRes = lowerRtdbExpression(
      parseExpr('input.room == null'),
      { 'input.room': { snapshot: 'root', path: 'rooms/r1', nullable: true } },
    );
    expect(nullableRes.predicate).toBeDefined();
    expect(simPredicate(nullableRes.predicate!, { data: {}, newData: 1 })).toBe('ALLOW');
    expect(simPredicate(nullableRes.predicate!, { data: { rooms: { r1: { a: 1 } } }, newData: 1 })).toBe('DENY');

    // Child beneath a nullable root binding is still non-root!
    const childRes = lowerRtdbExpression(
      parseExpr('input.room.game == null'),
      { 'input.room': { snapshot: 'root', path: 'rooms/r1', nullable: true } },
    );
    expect(childRes.predicate).toBeUndefined();
  });

  test('auth.uid equality matches standalone even when auth is null and key is absent', () => {
    const bindings: RtdbBindings = { before: 'data', 'input.uid': { kind: 'auth.uid' } };
    const eqExpr = parseExpr('before is map && before.get("uid", null) == input.uid');
    const neqExpr = parseExpr('before is map && before.get("uid", null) != input.uid');
    const eqRes = lowerRtdbExpression(eqExpr, bindings);
    const neqRes = lowerRtdbExpression(neqExpr, bindings);
    expect(eqRes.problems).toEqual([]);
    expect(neqRes.problems).toEqual([]);

    const auths: Array<{ uid: string } | null> = [null, { uid: 'u1' }, { uid: 'u2' }];
    const befores: unknown[] = [null, 42, { name: 'no-uid' }, { uid: 'u1' }, { uid: 99 }, { uid: { nested: 1 } }];
    for (const auth of auths) {
      for (const before of befores) {
        const scope = { before, input: { uid: auth ? auth.uid : null } };
        expect(simPredicate(eqRes.predicate!, { auth, data: before === null ? {} : { item: before }, newData: 1 }))
          .toBe(evalStandalone(eqExpr, scope));
        expect(simPredicate(neqRes.predicate!, { auth, data: before === null ? {} : { item: before }, newData: 1 }))
          .toBe(evalStandalone(neqExpr, scope));
      }
    }
  });

  test('inExpr fails closed on primitives and null under negation, and supports numeric keys', () => {
    const bindings: RtdbBindings = { after: 'newData' };
    const negIn = parseExpr('after == null || !("agent" in after) || after.agent == true');
    const res = lowerRtdbExpression(negIn, bindings);
    expect(res.problems).toEqual([]);
    expect(res.placement?.enforcesDeletes).toBe(false);
    expect(res.placement?.allowedOperations).toEqual(['.write', '.validate']);

    for (const after of [null, 42, 'str', true, { ok: 1 }, { agent: true }, { agent: false }, { agent: 'true' }]) {
      expect(simPredicate(res.predicate!, { newData: after }), JSON.stringify(after))
        .toBe(evalStandalone(negIn, { after }));
    }

    // Numeric keys in path & inExpr.
    const numKey = parseExpr('"0" in after && after.get("0", null) == "u0"');
    const numRes = lowerRtdbExpression(numKey, bindings);
    expect(numRes.problems).toEqual([]);
    expect(simPredicate(numRes.predicate!, { newData: { '0': 'u0' } })).toBe('ALLOW');
    expect(simPredicate(numRes.predicate!, { newData: { '1': 'u0' } })).toBe('DENY');
    expect(simPredicate(numRes.predicate!, { newData: 42 })).toBe('DENY');

    // Invalid static key rejected.
    expect(lowerRtdbExpression(parseExpr('"a/b" in after'), bindings).predicate).toBeUndefined();
    expect(lowerRtdbExpression(parseExpr('".priority" in after'), bindings).predicate).toBeUndefined();
  });

  test('dynamic .get(expr, null) blocks path traversal, empty key, and .priority leakage', () => {
    const bindings: RtdbBindings = { before: 'data', after: 'newData' };
    const expr = parseExpr('before is map && after.slot is string && after.val == before.get(after.slot, null)');
    const res = lowerRtdbExpression(expr, bindings);
    expect(res.problems).toEqual([]);

    const stored = {
      item: {
        '.priority': 'secret-prio',
        '0': 'u0',
        nested: { deep: 'secret-deep' },
      },
    };
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: '0', val: 'u0' } })).toBe('ALLOW');
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: '0', val: 'u1' } })).toBe('DENY');
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: 'nested/deep', val: 'secret-deep' } })).toBe('DENY');
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: '.priority', val: 'secret-prio' } })).toBe('DENY');
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: '', val: 'u0' } })).toBe('DENY');
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: '0#1', val: 'u0' } })).toBe('DENY');
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: '0$1', val: 'u0' } })).toBe('DENY');
    expect(simPredicate(res.predicate!, { data: stored, newData: { slot: '0[1]', val: 'u0' } })).toBe('DENY');

    // Unsupported non-null / non-{} default rejected.
    expect(lowerRtdbExpression(parseExpr('before.get("k", "fallback") == "x"'), bindings).predicate).toBeUndefined();
  });

  test('nullable snapshot pair equality fails closed on equal nested maps under !=' , () => {
    const bindings: RtdbBindings = { before: 'data', after: 'newData' };
    const eq = lowerRtdbExpression(parseExpr('before.get("0", null) == after.get("0", null)'), bindings);
    const neq = lowerRtdbExpression(parseExpr('before.get("0", null) != after.get("0", null)'), bindings);
    expect(eq.problems).toEqual([]);
    expect(neq.problems).toEqual([]);

    // Both absent -> equal, not unequal.
    expect(simPredicate(eq.predicate!, { data: { item: { keep: 1 } }, newData: { keep: 1 } })).toBe('ALLOW');
    expect(simPredicate(neq.predicate!, { data: { item: { keep: 1 } }, newData: { keep: 1 } })).toBe('DENY');
    // Both equal nested maps -> fail-closed DENY for != (never falsely claim {a:1} != {a:1}).
    expect(simPredicate(neq.predicate!, { data: { item: { '0': { a: 1 } } }, newData: { '0': { a: 1 } } })).toBe('DENY');
    // Scalar vs nested map -> ALLOW for !=, DENY for ==.
    expect(simPredicate(neq.predicate!, { data: { item: { '0': 'u0' } }, newData: { '0': { a: 1 } } })).toBe('ALLOW');
    expect(simPredicate(eq.predicate!, { data: { item: { '0': 'u0' } }, newData: { '0': { a: 1 } } })).toBe('DENY');
  });

  test('keys().hasAll lowers directly; keys().hasOnly requires opt-in allowClosedSchema and unconditional newData', () => {
    const bindings: RtdbBindings = { before: 'data', after: 'newData' };
    const hasAll = lowerRtdbExpression(parseExpr('after.keys().hasAll(["uid", "name"])'), bindings);
    expect(hasAll.problems).toEqual([]);
    expect(simPredicate(hasAll.predicate!, { newData: { uid: 'u1', name: 'A', extra: 1 } })).toBe('ALLOW');
    expect(simPredicate(hasAll.predicate!, { newData: { uid: 'u1' } })).toBe('DENY');
    expect(simPredicate(hasAll.predicate!, { newData: 42 })).toBe('DENY');

    // Negated hasAll fails closed on primitives.
    const negHasAll = lowerRtdbExpression(parseExpr('!(after.keys().hasAll(["uid", "name"]))'), bindings);
    expect(negHasAll.problems).toEqual([]);
    expect(simPredicate(negHasAll.predicate!, { newData: { uid: 'u1' } })).toBe('ALLOW');
    expect(simPredicate(negHasAll.predicate!, { newData: { uid: 'u1', name: 'A' } })).toBe('DENY');
    expect(simPredicate(negHasAll.predicate!, { newData: 42 })).toBe('DENY');

    // hasAll rejects keys containing '/'.
    expect(lowerRtdbExpression(parseExpr('after.keys().hasAll(["a/b"])'), bindings).predicate).toBeUndefined();

    // hasOnly refused by default (allowClosedSchema: false) while surfacing closedSchemas metadata!
    const closedExpr = parseExpr('after == null || (after is map && after.keys().hasAll(["uid"]) && after.keys().hasOnly(["uid", "opt"]))');
    const defaultRes = lowerRtdbExpression(closedExpr, bindings);
    expect(defaultRes.predicate).toBeUndefined();
    expect(defaultRes.closedSchemas).toEqual([{ path: [], allowedKeys: ['uid', 'opt'] }]);

    // Opt-in succeeds and enforces closed keys when paired with companion $other: false.
    const optIn: LowerRtdbOptions = { allowClosedSchema: true };
    const allowedRes = lowerRtdbExpression(closedExpr, bindings, optIn);
    expect(allowedRes.problems).toEqual([]);
    expect(allowedRes.predicate).toBeDefined();
    expect(allowedRes.closedSchemas).toEqual([{ path: [], allowedKeys: ['uid', 'opt'] }]);
    const companion = buildClosedSchemaRules(['uid', 'opt']);
    expect(simPredicate(allowedRes.predicate!, { ruleKey: '.validate', extraChildren: companion, newData: { uid: 'u1' } })).toBe('ALLOW');
    expect(simPredicate(allowedRes.predicate!, { ruleKey: '.validate', extraChildren: companion, newData: { uid: 'u1', opt: 1 } })).toBe('ALLOW');
    expect(simPredicate(allowedRes.predicate!, { ruleKey: '.validate', extraChildren: companion, newData: { uid: 'u1', evil: 1 } })).toBe('DENY');

    // Unsafe positions for hasOnly stay refused even with allowClosedSchema: true.
    expect(lowerRtdbExpression(parseExpr('!(after.keys().hasOnly(["uid"]))'), bindings, optIn).predicate).toBeUndefined();
    expect(lowerRtdbExpression(parseExpr('after.x == 1 || after.keys().hasOnly(["uid"])'), bindings, optIn).predicate).toBeUndefined();
    expect(lowerRtdbExpression(parseExpr('before.keys().hasOnly(["uid"])'), bindings, optIn).predicate).toBeUndefined();
  });

  test('bindRealtime supports .read/.write/.validate and enforces companion closedSchemas', () => {
    const pred = lowerRtdbExpression(
      parseExpr('after == null || (after is map && after.keys().hasOnly(["a", "b"]))'),
      { after: 'newData' },
      { allowClosedSchema: true },
    );
    expect(pred.predicate).toBeDefined();
    const row = { requirement: 'shape', reason: 'ok', predicate: pred.predicate, closedSchemas: pred.closedSchemas };
    const placed = bindRealtime({ path: '/items/$id', bindings: { after: 'newData' }, operation: '.validate' }, [row]);
    expect(placed.operation).toBe('.validate');
    expect(() => placed.verify({
      rules: { items: { $id: { '.validate': pred.predicate, a: { '.validate': true }, b: { '.validate': true }, $other: { '.validate': false } } } },
    })).not.toThrow();
    // Missing $other: false rejected.
    expect(() => placed.verify({
      rules: { items: { $id: { '.validate': pred.predicate, a: { '.validate': true }, b: { '.validate': true } } } },
    })).toThrow(/\$other/);
    // Extra unlisted literal child bypass rejected.
    expect(() => placed.verify({
      rules: { items: { $id: { '.validate': pred.predicate, a: { '.validate': true }, b: { '.validate': true }, evil: { '.validate': true }, $other: { '.validate': false } } } },
    })).toThrow(/evil/);
    // .read rejects newData bindings.
    expect(() => bindRealtime({ path: '/items', bindings: { after: 'newData' }, operation: '.read' }, [])).toThrow(/newData/);
    // Duplicate or permissive wildcard siblings rejected.
    expect(() => placed.verify({
      rules: { items: { $id: { '.validate': pred.predicate, a: { '.validate': true }, b: { '.validate': true }, $other: { '.validate': false }, $extra: { '.validate': true } } } },
    })).toThrow(/Wildcard|Duplicate/);
  });

  test('regression pins: bare !authClaim, .get(k, {}) on primitive leaf, and unproven ternary map fallback', () => {
    // 1. Negated boolean auth.token claim must fail closed on missing, null, string, and number claims.
    const claimBindings: RtdbBindings = {
      'input.gw': { kind: 'auth.token', claim: 'gateway', type: 'boolean' },
    };
    const negClaim = lowerRtdbExpression(parseExpr('!input.gw'), claimBindings);
    expect(negClaim.problems).toEqual([]);
    expect(simPredicate(negClaim.predicate!, { auth: { uid: 'u1', token: { gateway: false } }, newData: 1 })).toBe('ALLOW');
    expect(simPredicate(negClaim.predicate!, { auth: { uid: 'u1', token: { gateway: true } }, newData: 1 })).toBe('DENY');
    expect(simPredicate(negClaim.predicate!, { auth: { uid: 'u1', token: {} }, newData: 1 })).toBe('DENY');
    expect(simPredicate(negClaim.predicate!, { auth: { uid: 'u1', token: { gateway: 'true' } }, newData: 1 })).toBe('DENY');
    expect(simPredicate(negClaim.predicate!, { auth: { uid: 'u1', token: { gateway: 0 } }, newData: 1 })).toBe('DENY');
    expect(simPredicate(negClaim.predicate!, { auth: null, newData: 1 })).toBe('DENY');

    // Ternary on boolean claim must also fail closed when claim is missing or non-boolean.
    const ternClaim = lowerRtdbExpression(parseExpr('(input.gw ? 1 : 2) == 2'), claimBindings);
    expect(ternClaim.problems).toEqual([]);
    expect(simPredicate(ternClaim.predicate!, { auth: { uid: 'u1', token: { gateway: false } }, newData: 1 })).toBe('ALLOW');
    expect(simPredicate(ternClaim.predicate!, { auth: { uid: 'u1', token: {} }, newData: 1 })).toBe('DENY');
    expect(simPredicate(ternClaim.predicate!, { auth: { uid: 'u1', token: { gateway: 'false' } }, newData: 1 })).toBe('DENY');

    // 2. .get(k, {}) must NOT assume present primitive child is a map.
    const snapBindings: RtdbBindings = { before: 'data', after: 'newData' };
    for (const src of [
      'before.get("k", {}) is map',
      '!(before.get("k", {}) is map)',
      'before.get("k", {}) == 42',
      'before.get("k", {}) != 42',
      '!(before.get("k", {}).get("a", null) == "x")',
      '!("a" in before.get("k", {}))',
      'before.get("k", {}) == null',
      'before.get("k", {}) != null',
    ]) {
      const ast = parseExpr(src);
      const res = lowerRtdbExpression(ast, snapBindings);
      expect(res.problems, src).toEqual([]);
      for (const before of [42, { keep: 1 }, { k: 42 }, { k: { a: 'x' } }, { k: { a: 'y' } }]) {
        const expected = evalStandalone(ast, { before, after: 1 });
        const actual = simPredicate(res.predicate!, { data: { item: before }, newData: 1 });
        expect(actual, `${src} on ${JSON.stringify(before)}`).toBe(expected);
      }
    }

    // 3. Unproven ternary map fallback `flag ? before : {}` and mixed `{}` / `null` fallback are refused.
    expect(lowerRtdbExpression(parseExpr('(after.flag ? before : {}) is map'), snapBindings).predicate).toBeUndefined();
    expect(lowerRtdbExpression(parseExpr('(after.flag ? before.get("k", {}) : null) == null'), snapBindings).predicate).toBeUndefined();
  });

  test('collects multiple distinct diagnostics without aborting on first error or emitting cascading let noise', () => {
    const policy = compilePolicy(`
      transition t {
        require r {
          let a = input.authUid;
          let b = input.room;
          return a == "u1" && b == "r1" && input.now > 0 && after.x / 2 > 0;
        }
      }
    `);
    const [row] = policy.rtdb({ before: 'data', after: 'newData' }, 'mixed');
    expect(row!.predicate).toBeUndefined();
    expect(row!.enforcement).toBe('gateway only');
    const msgs = row!.diagnostics.map((d) => d.message);
    expect(msgs).toContain('Missing binding: input.authUid');
    expect(msgs).toContain('Missing binding: input.room');
    expect(msgs).toContain('Missing binding: input.now');
    expect(msgs.some((m) => m.includes('Unsupported RTDB binary operator: /'))).toBe(true);
    // Must not emit bogus missing bindings for local let names `a` / `b`.
    expect(msgs.some((m) => m === 'Missing binding: a' || m === 'Missing binding: b')).toBe(false);

    // Direct expression-level multi-diagnostic check including standalone-only math.sin.
    const direct = lowerRtdbExpression(
      parseExpr('input.authUid == "u1" && math.sin(after.x) > 0 && input.now > 0'),
      { after: 'newData' },
    );
    expect(direct.predicate).toBeUndefined();
    expect(direct.problems).toContain('Missing binding: input.authUid');
    expect(direct.problems).toContain('Missing binding: input.now');
    expect(direct.problems.some((m) => m.includes('standalone-only math.sin'))).toBe(true);
  });

  test('regression pins for boolean is bool definedness and ternary boundTerm', () => {
    const bindings: RtdbBindings = { after: 'newData' };
    const isBool = lowerRtdbExpression(parseExpr('(after.x > 0) is bool'), bindings);
    expect(isBool.problems).toEqual([]);
    expect(simPredicate(isBool.predicate!, { newData: { x: 1 } })).toBe('ALLOW');
    expect(simPredicate(isBool.predicate!, { newData: { x: -1 } })).toBe('ALLOW');
    expect(simPredicate(isBool.predicate!, { newData: { x: 'bad' } })).toBe('DENY');
    expect(simPredicate(isBool.predicate!, { newData: { keep: 1 } })).toBe('DENY');

    const eqNull = lowerRtdbExpression(parseExpr('(after.x > 0) != null'), bindings);
    expect(eqNull.problems).toEqual([]);
    expect(simPredicate(eqNull.predicate!, { newData: { x: 1 } })).toBe('ALLOW');
    expect(simPredicate(eqNull.predicate!, { newData: { x: 'bad' } })).toBe('DENY');
  });

  test('seeded differential parity for expanded bindings, inExpr, is map, and .get(_, null)', () => {
    const rng = createRng(0x27db1001);
    const bindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.uid': { kind: 'auth.uid' },
      'input.gw': { kind: 'auth.token', claim: 'gateway' },
      'input.now': 'now',
      'input.slot': { kind: 'wildcard', name: '$slot' },
    };
    const atoms = [
      'input.uid != null',
      'input.uid is string',
      'input.gw == true',
      'input.gw != true',
      'input.slot == "0"',
      'after is map',
      'before is map',
      '"0" in after',
      'after is map && after.get("0", null) == input.uid',
      'before is map && before.get("ts", null) is number',
      'after is map && after.get("ts", null) == input.now',
      'after is map && after.get(input.slot, null) == input.uid',
    ];
    const authPool: Array<{ uid: string; token?: Record<string, unknown> } | null> = [
      null,
      { uid: 'u0' },
      { uid: 'u0', token: { gateway: true } },
      { uid: 'u1', token: { gateway: 'true' } },
    ];
    const now = 1_700_000_000_000;
    const nodePool: unknown[] = [
      null,
      42,
      'str',
      { '0': 'u0', ts: now },
      { '1': 'u1', ts: now - 1 },
      { keep: true },
    ];
    for (let i = 0; i < 40; i++) {
      const a = rng.pick(atoms);
      const b = rng.pick(atoms);
      const src = i % 3 === 0 ? `!(${a})` : i % 3 === 1 ? `(${a}) && (${b})` : `(${a}) || (${b})`;
      const ast = parseExpr(src);
      const lowered = lowerRtdbExpression(ast, bindings, { checkTiming: true });
      expect(lowered.problems, src).toEqual([]);
      const auth = rng.pick(authPool);
      const before = rng.pick(nodePool);
      const after = rng.pick(nodePool);
      const slot = rng.pick(['0', '1', '2']);
      const scope = {
        before,
        after,
        input: {
          uid: auth ? auth.uid : null,
          gw: auth?.token?.gateway ?? null,
          now,
          slot,
        },
      };
      const expected = evalStandalone(ast, scope);
      const actual = simPredicate(lowered.predicate!, {
        rulePath: ['items', '$slot'],
        path: `/items/${slot}`,
        auth,
        now,
        data: before === null ? {} : { items: { [slot]: before } },
        newData: after,
      });
      expect(actual, `${src} slot=${slot} auth=${JSON.stringify(auth)} before=${JSON.stringify(before)} after=${JSON.stringify(after)}`).toBe(expected);
    }
  });
});
