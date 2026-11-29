import { describe, expect, test } from 'bun:test';
import { rtdbRules } from '../../src/api/rtdb.js';
import { canonicalRtdbDocCacheKey, snapshotAndKeyRtdbDoc } from '../../src/rtdb/compile-cache.js';
import { compileRtdbRules, simulateRtdbRules } from '../../src/rtdb/compiled-rules.js';
import {
  createRtdbExpressionSemantics,
  matchRtdbExpression,
} from '../../src/rtdb/expression-engine.js';
import { fastExprToTree } from '../../src/rtdb/grammar/fast-checks.js';
import { tryFastParseRtdbExpression } from '../../src/rtdb/grammar/fast-parser.js';
import { unescapeRtdbStringLiteral } from '../../src/rtdb/grammar/string-literal.js';
import { stripJsonComments, toStrictRulesJson } from '../../src/rtdb/rules-text.js';
import { locateRtdbRule, locateRtdbTrace } from '../../src/rtdb/source-locations.js';

function buildOhmTreeSemantics() {
  const sem = createRtdbExpressionSemantics();
  const pass = (n: any) => n.tree();
  const bin = (op: string) => (l: any, _o: any, r: any) => ({
    type: 'binary',
    operator: op,
    left: l.tree(),
    right: r.tree(),
  });
  const chain = (op: string) => (f: any, _o: any, r: any) => {
    let t = f.tree();
    for (const x of r.children) t = { type: 'binary', operator: op, left: t, right: x.tree() };
    return t;
  };
  sem.addOperation('tree', {
    Expr: pass,
    Ternary_ternary: (a: any, _q: any, b: any, _c: any, d: any) => ({
      type: 'ternary',
      test: a.tree(),
      consequent: b.tree(),
      alternate: d.tree(),
    }),
    Ternary: pass,
    LogicalOr_or: chain('||'),
    LogicalOr: pass,
    LogicalAnd_and: chain('&&'),
    LogicalAnd: pass,
    Equality_strictEq: bin('==='),
    Equality_strictNeq: bin('!=='),
    Equality_looseEq: bin('=='),
    Equality_looseNeq: bin('!='),
    Equality: pass,
    Comparison_gte: bin('>='),
    Comparison_lte: bin('<='),
    Comparison_gt: bin('>'),
    Comparison_lt: bin('<'),
    Comparison: pass,
    Additive_add: bin('+'),
    Additive_sub: bin('-'),
    Additive: pass,
    Multiplicative_mul: bin('*'),
    Multiplicative_div: bin('/'),
    Multiplicative_mod: bin('%'),
    Multiplicative: pass,
    UnaryExpr_not: (_o: any, a: any) => ({ type: 'unary', operator: '!', argument: a.tree() }),
    UnaryExpr_neg: (_o: any, a: any) => ({ type: 'unary', operator: '-', argument: a.tree() }),
    UnaryExpr: pass,
    CallExpr_methodCall: (r: any, _d: any, m: any, _o: any, a: any, _c: any) => ({
      type: 'call',
      receiver: r.tree(),
      method: m.sourceString,
      args: a.asIteration().children.map((x: any) => x.tree()),
    }),
    CallExpr_memberAccess: (r: any, _d: any, m: any) => ({
      type: 'member',
      object: r.tree(),
      property: m.sourceString,
    }),
    CallExpr_indexAccess: (r: any, _o: any, i: any, _c: any) => ({
      type: 'index',
      object: r.tree(),
      index: i.tree(),
    }),
    CallExpr: pass,
    Primary_paren: (_o: any, e: any, _c: any) => e.tree(),
    Primary: pass,
    Array: (_o: any, e: any, _c: any) => ({
      type: 'array',
      elements: e.asIteration().children.map((x: any) => x.tree()),
    }),
    literal: pass,
    number(_n: any) {
      return { type: 'number', raw: this.sourceString };
    },
    string(_n: any) {
      return { type: 'string', raw: this.sourceString, value: unescapeRtdbStringLiteral(this.sourceString) };
    },
    regex(_1: any, _b: any, _2: any, _f: any) {
      return { type: 'regex', raw: this.sourceString };
    },
    bool_true: (_x: any) => ({ type: 'boolean', value: true }),
    bool_false: (_x: any) => ({ type: 'boolean', value: false }),
    bool: pass,
    null: (_x: any) => ({ type: 'null' }),
    ident(_d: any, _s: any, _r: any) {
      return { type: 'identifier', name: this.sourceString };
    },
  });
  return sem;
}

describe('fast RTDB parser parity with Ohm grammar', () => {
  const sem = buildOhmTreeSemantics();

  test('never false-accepts invalid syntax and matches Ohm AST on every accepted form', () => {
    const samples = [
      '', '   ', 'auth = null', 'auth == 1 = 2', '1.', '.5', '0x10', '0b10', '0o10',
      '1e', '1e+', '1e-', '1_000', '1n', 'a | b', 'a & b', 'a ^ b', 'a ** b',
      'a ?? b', 'a?.b', 'a ====', 'a !===', 'data.child("a",)', '[1,]', '[,]', '()',
      'true // comment', 'true /* c */', '"unterminated', "'unterminated",
      '"raw\nline"', '"raw\rline"', '"esc\\\nline"', '//', '/a\nb/', '/a\rb/',
      '/[a/', '/[]/', '/[]a]/', 'data..val()', 'data.123', '$1', '$', 'true ? 1',
      'true ? : 2', 'a in b', 'a is number', '+1', '++a', '--a', '~1', 'void 0',
      'typeof a', 'data.val() == `tpl`', '{}', '{a: 1}', 'true; false', 'true\u0000',
      'auth.\u00e9',
      '1 == 2 == 3', '1 < 2 <= 3', 'true ? false ? 1 : 2 : 3', '!!-!-1',
      'auth.true.false.null', '1.foo', '1e+10', '1.5e-2', '007',
      'data.child("").val()', 'data.val().matches(/^[a/b]+$/i)',
      'data.val() / 2 / 3', 'data.val().matches(/\\//)', "auth['uid']",
      "auth[('uid')]", 'true1', 'false$', 'null_', '$true', '$null', 'a.$b()',
      'data.child("x").val() === newData.child("x").val() && !data.child("y").exists()',
      "newData.hasChildren(['a', 'b']) && newData.child('a').val().replace('_', '-') == 'x-y'",
    ];

    for (const raw of samples) {
      const fast = tryFastParseRtdbExpression(raw);
      const ohm = matchRtdbExpression(raw);
      if (fast !== null) {
        expect(ohm.ok, `false accept on ${JSON.stringify(raw)}`).toBe(true);
        if (ohm.ok) {
          expect(fastExprToTree(fast.ast), raw).toEqual((sem(ohm.match) as any).tree());
        }
      }
    }
  });
});

describe('compileRtdbRules cross-instance cache soundness', () => {
  test('recompiles when caller mutates nested rulesJson in place', () => {
    const doc = { rules: { items: { $id: { '.read': true, '.write': 'auth != null' } } } };
    const first = compileRtdbRules(doc);
    expect(first.children[0]!.children[0]!.read?.raw).toBe('true');

    doc.rules.items.$id['.read'] = false;
    const second = compileRtdbRules(doc);
    expect(second.children[0]!.children[0]!.read?.raw).toBe('false');
  });

  test('isolates returned RtdbNode trees from caller mutations', () => {
    const first = compileRtdbRules({
      rules: {
        users: {
          $uid: {
            '.read': 'auth.uid == $uid',
            '.indexOn': ['score'],
          },
        },
      },
    });
    const uidNode = first.children[0]!.children[0]!;
    uidNode.read!.raw = 'false';
    uidNode.read!.parsed.errors.push({ code: 'TAMPERED', message: 'bad' });
    uidNode.read!.parsed.referencedIdentifiers.push('injected');
    uidNode.pathVariables.push('$extra');
    uidNode.indexOn!.push('tampered');
    first.children.push({ path: '/injected', pathVariables: [], children: [] });

    const second = compileRtdbRules({
      rules: {
        users: {
          $uid: {
            '.read': 'auth.uid == $uid',
            '.indexOn': ['score'],
          },
        },
      },
    });
    expect(second.children).toHaveLength(1);
    const freshUid = second.children[0]!.children[0]!;
    expect(freshUid.read!.raw).toBe('auth.uid == $uid');
    expect(freshUid.read!.parsed.errors).toEqual([]);
    expect(freshUid.read!.parsed.referencedIdentifiers).toEqual(['auth', '$uid']);
    expect(freshUid.pathVariables).toEqual(['$uid']);
    expect(freshUid.indexOn).toEqual(['score']);
  });

  test('does not execute a stale attached AST when rule.raw is mutated on a compiled node', () => {
    const compiled = compileRtdbRules({ rules: { open: { '.read': 'true' } } });
    const allow = simulateRtdbRules(compiled, { operation: 'read', path: '/open', auth: null, mockData: {} });
    expect(allow.success && allow.data.allowed).toBe(true);

    compiled.children[0]!.read!.raw = 'false';
    const deny = simulateRtdbRules(compiled, { operation: 'read', path: '/open', auth: null, mockData: {} });
    expect(deny.success && deny.data.allowed).toBe(false);
  });

  test('distinguishes value types, extra keys, sibling order, __proto__, null proto, and sparse arrays', () => {
    const withOwnProto = (): Record<string, unknown> => {
      const inner: Record<string, unknown> = {};
      Object.defineProperty(inner, '__proto__', {
        value: { '.read': true },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return { rules: inner };
    };
    const sparse: unknown[] = [];
    sparse[1] = 'a';
    const denseUndefined: unknown[] = [undefined, 'a'];
    const nullProtoRules = Object.assign(Object.create(null), { a: { '.read': true } });

    const variants: Array<Record<string, unknown>> = [
      { rules: { a: { '.read': true } } },
      { rules: { a: { '.read': 'true' } } },
      { rules: { a: { '.read': 1 } } },
      { rules: { a: { '.read': 0 } } },
      { rules: { a: { '.read': -0 } } },
      { rules: { a: { '.read': {} } } },
      { rules: { a: { '.read': [] } } },
      { rules: { a: { '.read': null } } },
      { rules: { a: { '.read': undefined } } },
      { rules: { a: {} } },
      { rules: { a: { '.read': true } }, extra: 1 },
      { rules: { a: { '.read': true }, b: { '.read': false } } },
      { rules: { b: { '.read': false }, a: { '.read': true } } },
      withOwnProto(),
      { rules: {} },
      { rules: { a: { '.indexOn': sparse } } },
      { rules: { a: { '.indexOn': denseUndefined } } },
      { rules: nullProtoRules },
    ];
    const keys = variants.map((v) => canonicalRtdbDocCacheKey(v));
    for (const k of keys) expect(k).not.toBeNull();
    expect(new Set(keys).size).toBe(variants.length);
  });

  test('bypasses cache for getters, cycles, class instances, and arrays with extra properties', () => {
    let toggle = false;
    let getterCalls = 0;
    const getterDoc = {
      rules: {
        dyn: {
          get '.read'() {
            getterCalls++;
            return toggle;
          },
        },
      },
    };
    expect(canonicalRtdbDocCacheKey(getterDoc)).toBeNull();
    expect(getterCalls).toBe(0);

    const c1 = compileRtdbRules(getterDoc);
    expect(c1.children[0]!.read?.raw).toBe('false');
    toggle = true;
    const c2 = compileRtdbRules(getterDoc);
    expect(c2.children[0]!.read?.raw).toBe('true');

    const cyclic: Record<string, unknown> = { rules: {} };
    (cyclic.rules as Record<string, unknown>).self = cyclic;
    expect(canonicalRtdbDocCacheKey(cyclic)).toBeNull();

    class CustomRules {
      a = { '.read': true };
    }
    expect(canonicalRtdbDocCacheKey({ rules: new CustomRules() })).toBeNull();

    const arrWithProp = ['x'] as string[] & { tag?: string };
    arrWithProp.tag = 'extra';
    expect(canonicalRtdbDocCacheKey({ rules: { a: { '.indexOn': arrWithProp } } })).toBeNull();

    const arrWithNonEnum = ['x'];
    Object.defineProperty(arrWithNonEnum, 'hidden', { value: 1, enumerable: false });
    expect(canonicalRtdbDocCacheKey({ rules: { a: { '.indexOn': arrWithNonEnum } } })).toBeNull();
  });

  test('bypasses cache for non-enumerable own rule properties to prevent fail-open poisoning', () => {
    // 1. Non-enumerable root .read must never poison an empty { rules: {} }.
    const hiddenRootRead = { rules: {} as Record<string, unknown> };
    Object.defineProperty(hiddenRootRead.rules, '.read', { value: 'true', enumerable: false });
    expect(canonicalRtdbDocCacheKey(hiddenRootRead)).toBeNull();
    const compiledMalicious = compileRtdbRules(hiddenRootRead);
    expect(compiledMalicious.read?.raw).toBe('true');
    const cleanEmpty = compileRtdbRules({ rules: {} });
    expect(cleanEmpty.read).toBeUndefined();
    const cleanRead = simulateRtdbRules(cleanEmpty, {
      operation: 'read',
      path: '/secret',
      auth: null,
      mockData: { secret: 'pw' },
    });
    expect(cleanRead.success && cleanRead.data.allowed).toBe(false);

    // 2. Non-enumerable top-level rules property.
    const hiddenTopAllow: Record<string, unknown> = {};
    Object.defineProperty(hiddenTopAllow, 'rules', { value: { '.read': 'true' }, enumerable: false });
    const hiddenTopDeny: Record<string, unknown> = {};
    Object.defineProperty(hiddenTopDeny, 'rules', { value: { '.read': 'false' }, enumerable: false });
    expect(canonicalRtdbDocCacheKey(hiddenTopAllow)).toBeNull();
    expect(compileRtdbRules(hiddenTopAllow).read?.raw).toBe('true');
    expect(compileRtdbRules(hiddenTopDeny).read?.raw).toBe('false');

    // 3. Non-enumerable getter must bypass cache without firing during key computation.
    let getterHits = 0;
    const hiddenGetter = { rules: {} as Record<string, unknown> };
    Object.defineProperty(hiddenGetter.rules, '.write', {
      get() {
        getterHits++;
        return 'false';
      },
      enumerable: false,
    });
    expect(canonicalRtdbDocCacheKey(hiddenGetter)).toBeNull();
    expect(getterHits).toBe(0);

    // 4. Nested child non-enumerable .write must never poison clean sibling document.
    const hiddenChildWrite = { rules: { users: {} as Record<string, unknown> } };
    Object.defineProperty(hiddenChildWrite.rules.users, '.write', { value: 'true', enumerable: false });
    expect(canonicalRtdbDocCacheKey(hiddenChildWrite)).toBeNull();
    compileRtdbRules(hiddenChildWrite);
    const cleanUsers = compileRtdbRules({ rules: { users: {} } });
    expect(cleanUsers.children[0]!.write).toBeUndefined();
  });

  test('prevents Proxy TOCTOU global cache poisoning across top-level, nested, stateful, array, and throwing traps', () => {
    // 1. Fail-open direction: getOwnPropertyDescriptor advertises 'false', [[Get]] returns 'true'.
    const openTarget = { rules: { proxyToctouOpen: { '.read': 'true' } } };
    const fakeDenyRules = { proxyToctouOpen: { '.read': 'false' } };
    const openProxy = new Proxy(openTarget, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'rules') {
          return { value: fakeDenyRules, writable: true, enumerable: true, configurable: true };
        }
        return Object.getOwnPropertyDescriptor(t, prop);
      },
    });
    expect(canonicalRtdbDocCacheKey(openProxy)).toBeNull();
    expect(compileRtdbRules(openProxy).children[0]!.read?.raw).toBe('true');
    const cleanDeny = compileRtdbRules({ rules: { proxyToctouOpen: { '.read': 'false' } } });
    expect(cleanDeny.children[0]!.read?.raw).toBe('false');
    const denied = simulateRtdbRules(cleanDeny, {
      operation: 'read',
      path: '/proxyToctouOpen',
      auth: null,
      mockData: { proxyToctouOpen: 'secret' },
    });
    expect(denied.success && denied.data.allowed).toBe(false);

    // 2. Reverse direction: descriptor advertises 'true', [[Get]] returns 'false'.
    const closeTarget = { rules: { proxyToctouClose: { '.read': 'false' } } };
    const fakeAllowRules = { proxyToctouClose: { '.read': 'true' } };
    const closeProxy = new Proxy(closeTarget, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'rules') {
          return { value: fakeAllowRules, writable: true, enumerable: true, configurable: true };
        }
        return Object.getOwnPropertyDescriptor(t, prop);
      },
    });
    expect(compileRtdbRules(closeProxy).children[0]!.read?.raw).toBe('false');
    expect(compileRtdbRules({ rules: { proxyToctouClose: { '.read': 'true' } } }).children[0]!.read?.raw).toBe('true');

    // 3. Nested stateful flipping Proxy: descriptor and first [[Get]] both return 'false',
    //    subsequent [[Get]] flips to 'true'. Compiling the detached snapshot locks in 'false'.
    let reads = 0;
    const flipNode = new Proxy({ '.read': 'false' }, {
      get(t, prop, recv) {
        if (prop === '.read') {
          reads++;
          return reads === 1 ? 'false' : 'true';
        }
        return Reflect.get(t, prop, recv);
      },
    });
    const flipCompiled = compileRtdbRules({ rules: { proxyFlip: flipNode } });
    expect(flipCompiled.children[0]!.read?.raw).toBe('false');
    expect(reads).toBe(1);
    expect(compileRtdbRules({ rules: { proxyFlip: { '.read': 'false' } } }).children[0]!.read?.raw).toBe('false');

    // 4. Array Proxy mismatch and huge sparse array length cap (no OOM).
    const indexProxy = new Proxy(['realKey'], {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === '0') return { value: 'fakeKey', writable: true, enumerable: true, configurable: true };
        return Object.getOwnPropertyDescriptor(t, prop);
      },
    });
    expect(canonicalRtdbDocCacheKey({ rules: { proxyIdx: { '.indexOn': indexProxy } } })).toBeNull();
    expect(compileRtdbRules({ rules: { proxyIdx: { '.indexOn': indexProxy } } }).children[0]!.indexOn).toEqual(['realKey']);
    expect(compileRtdbRules({ rules: { proxyIdx: { '.indexOn': ['fakeKey'] } } }).children[0]!.indexOn).toEqual(['fakeKey']);
    const hugeSparse: unknown[] = [];
    hugeSparse.length = 1_000_000_000;
    expect(canonicalRtdbDocCacheKey({ rules: { sparse: { '.indexOn': hugeSparse } } })).toBeNull();
    let midIndexReads = 0;
    const midSparseTarget: unknown[] = [];
    midSparseTarget.length = 300_000;
    const midSparse = new Proxy(midSparseTarget, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === '0') midIndexReads++;
        return Object.getOwnPropertyDescriptor(t, prop);
      },
    });
    expect(canonicalRtdbDocCacheKey({ rules: { midSparse: { '.indexOn': midSparse } } })).toBeNull();
    expect(midIndexReads).toBe(0);

    // 5. Throwing [[Get]] trap on an unrelated top-level sibling bypasses cache cleanly.
    const throwSibling = new Proxy(
      { rules: { proxyThrowSib: { '.read': 'false' } }, extra: 1 },
      {
        get(t, prop, recv) {
          if (prop === 'extra') throw new Error('sibling trap');
          return Reflect.get(t, prop, recv);
        },
      },
    );
    expect(canonicalRtdbDocCacheKey(throwSibling)).toBeNull();
    expect(compileRtdbRules(throwSibling).children[0]!.read?.raw).toBe('false');

    // 6. rtdbRules(proxy) never poisons subsequent plain-object handles.
    const hProxy = rtdbRules(openProxy as unknown as { rules: Record<string, unknown> });
    const hPlain = rtdbRules({ rules: { proxyToctouOpen: { '.read': 'false' } } });
    expect(hProxy.simulate([{ expectation: 'ALLOW', operation: 'read', path: '/proxyToctouOpen', auth: null }]).cases[0]!.decision).toBe('ALLOW');
    expect(hPlain.simulate([{ expectation: 'DENY', operation: 'read', path: '/proxyToctouOpen', auth: null }]).cases[0]!.decision).toBe('DENY');

    // 7. Own __proto__ rule key stays own enumerable and does not poison Object prototype.
    const protoDoc = JSON.parse('{"rules":{"__proto__":{".read":"false"}}}') as { rules: Record<string, unknown> };
    const hProto = rtdbRules(protoDoc);
    expect(Object.hasOwn(hProto.toJSON().rules, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(hProto.toJSON().rules)).toBe(Object.prototype);
  });

  test('handles LRU eviction cleanly past cache capacity', () => {
    for (let i = 0; i < 48; i++) {
      const compiled = compileRtdbRules({ rules: { [`n${i}`]: { '.read': `now > ${i}` } } });
      expect(compiled.children[0]!.read?.raw).toBe(`now > ${i}`);
    }
  });

  test('raw-text cache isolates toJSON() clones and does not cache invalid text', () => {
    const text = '{"rules":{"users":{"$uid":{".read":"auth.uid == $uid"}}}}';
    const h1 = rtdbRules(text);
    const leaked = h1.toJSON();
    (leaked.rules as Record<string, unknown>).injected = { '.read': true };
    const h2 = rtdbRules(text);
    expect(h2.toJSON()).toEqual({ rules: { users: { $uid: { '.read': 'auth.uid == $uid' } } } });
    expect(() => rtdbRules('{"rules":')).toThrow();
  });
});

describe('lazy coverage summary, source-location cache, and chunked JSONC', () => {
  test('lazy simulate().coverage preserves keys, spread, JSON, lines, and isolates cases mutation', () => {
    const source = [
      '{',
      '  // line comment',
      '  "rules": {',
      '    "items": {',
      '      ".read": "auth != null",',
      '    },',
      '  },',
      '}',
    ].join('\n');
    const handle = rtdbRules(source);
    const summary = handle.simulate([
      { expectation: 'ALLOW', operation: 'read', path: '/items', auth: 'alice' },
    ]);
    expect(Object.keys(summary)).toEqual(['passed', 'failed', 'unsupported', 'cases', 'coverage']);

    // Mutate returned cases array before touching lazy coverage.
    summary.cases.length = 0;
    expect(summary.coverage.rules).toHaveLength(1);
    expect(summary.coverage.rules[0]!.line).toBe(5);
    expect(summary.coverage.rules[0]!.status).toBe('allow');

    const spread = { ...summary };
    expect(spread.coverage.rules[0]!.line).toBe(5);
    expect(JSON.parse(JSON.stringify(summary)).coverage.rules[0].line).toBe(5);
  });

  test('source-location scanner rejects invalid escape inside non-key string values', () => {
    const bad = '{"rules":{"a":{".read":"\\q"}}}';
    expect(locateRtdbRule(bad, '/a', '.read')).toBeNull();
    const traced = locateRtdbTrace(bad, [{ path: '/a', kind: 'read' }]);
    expect(traced[0]!.line).toBeUndefined();
  });

  test('locateRtdbTrace ignores slash-containing sibling keys so nested paths do not collide', () => {
    const doc = [
      '{',
      '  "rules": {',
      '    "a": {',
      '      "b": {',
      '        ".read": "false"',
      '      }',
      '    },',
      '    "a/b": {',
      '      ".read": "true"',
      '    }',
      '  }',
      '}',
    ].join('\n');
    expect(locateRtdbRule(doc, '/a/b', '.read')?.line).toBe(5);
    const traced = locateRtdbTrace(doc, [{ path: '/a/b', kind: 'read' }]);
    expect(traced[0]!.line).toBe(5);
  });

  test('chunked stripJsonComments and toStrictRulesJson preserve comment/comma edge cases in strings', () => {
    const input = '{\n  "url": "https://example.com/*ok*/",\n  "esc": "a\\\\", // drop\n  "comma": ",}",\n  /* line1\n     line2 */\n  "raw": "a\tb",\n}\n';
    const stripped = stripJsonComments(input);
    expect(stripped).toContain('"https://example.com/*ok*/"');
    expect(stripped).toContain('"a\\\\"');
    expect(stripped).not.toContain('drop');
    expect(stripped.split('\n').length).toBe(input.split('\n').length);
    expect(JSON.parse(toStrictRulesJson(input))).toEqual({
      url: 'https://example.com/*ok*/',
      esc: 'a\\',
      comma: ',}',
      raw: 'a\tb',
    });
    expect(toStrictRulesJson('{"a": 1, "b": "x"}')).toBe('{"a": 1, "b": "x"}');
  });

  test('snapshotAndKeyRtdbDoc bypasses Object.prototype setters and invalid Proxy array lengths', () => {
    let setterCalls = 0;
    Object.defineProperty(Object.prototype, '__pyricRtdbCacheSetter__', {
      configurable: true,
      set() {
        setterCalls++;
      },
    });
    try {
      const snapped = snapshotAndKeyRtdbDoc({
        rules: { __pyricRtdbCacheSetter__: { '.read': 'true' } },
      });
      expect(snapped).not.toBeNull();
      expect(setterCalls).toBe(0);
      const rules = snapped!.snapshot.rules as Record<string, unknown>;
      expect(Object.hasOwn(rules, '__pyricRtdbCacheSetter__')).toBe(true);
    } finally {
      delete (Object.prototype as Record<string, unknown>).__pyricRtdbCacheSetter__;
    }

    const nanLen = new Proxy(['a'], {
      get(target, prop, receiver) {
        if (prop === 'length') return Number.NaN;
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(snapshotAndKeyRtdbDoc({ rules: { '.indexOn': nanLen } })).toBeNull();

    const badDesc = new Proxy(['a'], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length') return { value: -1, writable: true, enumerable: false, configurable: false };
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    expect(snapshotAndKeyRtdbDoc({ rules: { '.indexOn': badDesc } })).toBeNull();
  });
});
