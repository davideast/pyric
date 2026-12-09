import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as ohm from 'ohm-js';
import { MAX_BRACKET_DEPTH } from '../../../src/grammar/bracket-scan.js';
import { compileRtdbRules } from '../../../src/rtdb/compiled-rules.js';
import { checkRtdbRules } from '../../../src/rtdb/constraints/document.js';
import { matchRtdbExpression } from '../../../src/rtdb/expression-engine.js';
import {
  MAX_EXPRESSION_LENGTH,
  parseRtdbAst,
  type RtdbAstNode,
} from '../../../src/rtdb/grammar/ast-parser.js';
import { unescapeRtdbStringLiteral } from '../../../src/rtdb/grammar/string-literal.js';
import { rtdbRulesSourceRejection } from '../../../src/rtdb/source-rejection.js';

type CanonNode =
  | { t: '?:'; test: CanonNode; consequent: CanonNode; alternate: CanonNode; s: number; e: number }
  | { t: 'log'; op: '||' | '&&'; terms: CanonNode[]; s: number; e: number }
  | { t: 'bin'; op: string; left: CanonNode; right: CanonNode; s: number; e: number }
  | { t: 'un'; op: '!' | '-'; arg: CanonNode; s: number; e: number }
  | { t: 'call'; recv: CanonNode; method: string; args: CanonNode[]; s: number; e: number }
  | { t: 'mem'; obj: CanonNode; prop: string; s: number; e: number }
  | { t: 'idx'; obj: CanonNode; idx: CanonNode; s: number; e: number }
  | { t: 'paren'; expr: CanonNode; s: number; e: number }
  | { t: 'arr'; els: CanonNode[]; s: number; e: number }
  | { t: 'str'; raw: string; value: string; hasRawNewline: boolean; s: number; e: number }
  | { t: 'num'; raw: string; value: number; kind: 'int' | 'float' | 'exp'; s: number; e: number }
  | { t: 're'; raw: string; body: string; flags: string; s: number; e: number }
  | { t: 'bool'; value: boolean; s: number; e: number }
  | { t: 'null'; s: number; e: number }
  | { t: 'id'; name: string; isPathVariable: boolean; s: number; e: number };

interface CanonResult {
  root: CanonNode;
  hasUnescapedRawNewline: boolean;
}

const REPO_ROOT = resolve(import.meta.dir, '../../../../..');
const GRAMMAR_PATH = resolve(import.meta.dir, '../../../src/rtdb/grammar/RtdbExpr.ohm');
const grammar = ohm.grammar(readFileSync(GRAMMAR_PATH, 'utf8'));

const span = (node: ohm.Node) => ({ s: node.source.startIdx, e: node.source.endIdx });
const leaf = (root: CanonNode): CanonResult => ({ root, hasUnescapedRawNewline: false });

function buildStringCanon(node: ohm.Node, chars: ohm.IterationNode): CanonResult {
  const raw = node.sourceString;
  const inner = raw.slice(1, -1);
  const hasUnescapedRawNewline = chars.children.some((child) => {
    const ch = child.sourceString;
    return ch.length === 1 && (ch === '\n' || ch === '\r');
  });
  return {
    root: {
      t: 'str',
      raw,
      value: unescapeRtdbStringLiteral(raw),
      hasRawNewline: inner.includes('\n') || inner.includes('\r'),
      ...span(node),
    },
    hasUnescapedRawNewline,
  };
}

const toBin = (op: string) =>
  function (this: ohm.NonterminalNode, left: ohm.Node, _op: ohm.TerminalNode, right: ohm.Node): CanonResult {
    const l = left.toCanon() as CanonResult;
    const r = right.toCanon() as CanonResult;
    return {
      root: { t: 'bin', op, left: l.root, right: r.root, ...span(this) },
      hasUnescapedRawNewline: l.hasUnescapedRawNewline || r.hasUnescapedRawNewline,
    };
  };

const toLog = (op: '||' | '&&') =>
  function (this: ohm.NonterminalNode, first: ohm.Node, _ops: ohm.IterationNode, rest: ohm.IterationNode): CanonResult {
    const items = [first, ...rest.children].map((n) => n.toCanon() as CanonResult);
    return {
      root: { t: 'log', op, terms: items.map((i) => i.root), ...span(this) },
      hasUnescapedRawNewline: items.some((i) => i.hasUnescapedRawNewline),
    };
  };

const toUn = (op: '!' | '-') =>
  function (this: ohm.NonterminalNode, _op: ohm.TerminalNode, arg: ohm.Node): CanonResult {
    const a = arg.toCanon() as CanonResult;
    return { root: { t: 'un', op, arg: a.root, ...span(this) }, hasUnescapedRawNewline: a.hasUnescapedRawNewline };
  };

const semantics = grammar.createSemantics().addOperation<CanonResult>('toCanon()', {
  Expr: (inner) => inner.toCanon(),
  Ternary_ternary(test, _q, consequent, _c, alternate) {
    const t = test.toCanon() as CanonResult;
    const c = consequent.toCanon() as CanonResult;
    const a = alternate.toCanon() as CanonResult;
    return {
      root: { t: '?:', test: t.root, consequent: c.root, alternate: a.root, ...span(this) },
      hasUnescapedRawNewline: t.hasUnescapedRawNewline || c.hasUnescapedRawNewline || a.hasUnescapedRawNewline,
    };
  },
  LogicalOr_or: toLog('||'),
  LogicalAnd_and: toLog('&&'),
  Equality_strictEq: toBin('==='),
  Equality_strictNeq: toBin('!=='),
  Equality_looseEq: toBin('=='),
  Equality_looseNeq: toBin('!='),
  Comparison_gte: toBin('>='),
  Comparison_lte: toBin('<='),
  Comparison_gt: toBin('>'),
  Comparison_lt: toBin('<'),
  Additive_add: toBin('+'),
  Additive_sub: toBin('-'),
  Multiplicative_mul: toBin('*'),
  Multiplicative_div: toBin('/'),
  Multiplicative_mod: toBin('%'),
  UnaryExpr_not: toUn('!'),
  UnaryExpr_neg: toUn('-'),
  CallExpr_methodCall(recv, _dot, method, _open, args, _close) {
    const r = recv.toCanon() as CanonResult;
    const list = args.asIteration().children.map((a) => a.toCanon() as CanonResult);
    return {
      root: { t: 'call', recv: r.root, method: method.sourceString, args: list.map((i) => i.root), ...span(this) },
      hasUnescapedRawNewline: r.hasUnescapedRawNewline || list.some((i) => i.hasUnescapedRawNewline),
    };
  },
  CallExpr_memberAccess(obj, _dot, prop) {
    const o = obj.toCanon() as CanonResult;
    return { root: { t: 'mem', obj: o.root, prop: prop.sourceString, ...span(this) }, hasUnescapedRawNewline: o.hasUnescapedRawNewline };
  },
  CallExpr_indexAccess(obj, _open, idx, _close) {
    const o = obj.toCanon() as CanonResult;
    const i = idx.toCanon() as CanonResult;
    return {
      root: { t: 'idx', obj: o.root, idx: i.root, ...span(this) },
      hasUnescapedRawNewline: o.hasUnescapedRawNewline || i.hasUnescapedRawNewline,
    };
  },
  Primary_paren(_open, expr, _close) {
    const inner = expr.toCanon() as CanonResult;
    return { root: { t: 'paren', expr: inner.root, ...span(this) }, hasUnescapedRawNewline: inner.hasUnescapedRawNewline };
  },
  Array(_open, items, _close) {
    const list = items.asIteration().children.map((el) => el.toCanon() as CanonResult);
    return {
      root: { t: 'arr', els: list.map((i) => i.root), ...span(this) },
      hasUnescapedRawNewline: list.some((i) => i.hasUnescapedRawNewline),
    };
  },
  number_float(_int, _dot, _frac, _exp) {
    return leaf({ t: 'num', raw: this.sourceString, value: Number.parseFloat(this.sourceString), kind: 'float', ...span(this) });
  },
  number_exp(_digits, _exp) {
    return leaf({ t: 'num', raw: this.sourceString, value: Number.parseFloat(this.sourceString), kind: 'exp', ...span(this) });
  },
  number_int(_digits) {
    return leaf({ t: 'num', raw: this.sourceString, value: Number.parseInt(this.sourceString, 10), kind: 'int', ...span(this) });
  },
  string_double(_open, chars, _close) {
    return buildStringCanon(this, chars);
  },
  string_single(_open, chars, _close) {
    return buildStringCanon(this, chars);
  },
  regex(_s1, body, _s2, flags) {
    return leaf({ t: 're', raw: this.sourceString, body: body.sourceString, flags: flags.sourceString, ...span(this) });
  },
  bool_true(_kw) {
    return leaf({ t: 'bool', value: true, ...span(this) });
  },
  bool_false(_kw) {
    return leaf({ t: 'bool', value: false, ...span(this) });
  },
  null(_kw) {
    return leaf({ t: 'null', ...span(this) });
  },
  ident(dollar, _start, _rest) {
    return leaf({ t: 'id', name: this.sourceString, isPathVariable: dollar.sourceString === '$', ...span(this) });
  },
});

function normalizeAst(node: RtdbAstNode): CanonNode {
  const s = node.start;
  const e = node.end;
  switch (node.type) {
    case 'ternary':
      return { t: '?:', test: normalizeAst(node.test), consequent: normalizeAst(node.consequent), alternate: normalizeAst(node.alternate), s, e };
    case 'logical':
      return { t: 'log', op: node.operator, terms: node.terms.map(normalizeAst), s, e };
    case 'binary':
      return { t: 'bin', op: node.operator, left: normalizeAst(node.left), right: normalizeAst(node.right), s, e };
    case 'unary':
      return { t: 'un', op: node.operator, arg: normalizeAst(node.argument), s, e };
    case 'call':
      return { t: 'call', recv: normalizeAst(node.receiver), method: node.method, args: node.args.map(normalizeAst), s, e };
    case 'member':
      return { t: 'mem', obj: normalizeAst(node.object), prop: node.property, s, e };
    case 'index':
      return { t: 'idx', obj: normalizeAst(node.object), idx: normalizeAst(node.index), s, e };
    case 'paren':
      return { t: 'paren', expr: normalizeAst(node.expression), s, e };
    case 'array':
      return { t: 'arr', els: node.elements.map(normalizeAst), s, e };
    case 'string':
      return { t: 'str', raw: node.raw, value: node.value, hasRawNewline: node.hasRawNewline, s, e };
    case 'number':
      return { t: 'num', raw: node.raw, value: node.value, kind: node.kind, s, e };
    case 'regex':
      return { t: 're', raw: node.raw, body: node.body, flags: node.flags, s, e };
    case 'boolean':
      return { t: 'bool', value: node.value, s, e };
    case 'null':
      return { t: 'null', s, e };
    case 'identifier':
      return { t: 'id', name: node.name, isPathVariable: node.isPathVariable, s, e };
  }
}

const RULE_KEYS = ['.read', '.write', '.validate'] as const;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

// Mirror intentional chain/depth bounds documented in `ast-parser.ts`.
const MIN_CHAIN_BOUND_LENGTH = 256;

function collectRuleStringsFromValue(value: unknown, out: Set<string>): void {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      if (current.includes('".read"') || current.includes('".write"') || current.includes('".validate"')) {
        try {
          const embedded: unknown = JSON.parse(current);
          if (typeof embedded === 'object' && embedded !== null) stack.push(embedded);
        } catch {
          // Plain string value that happens to mention a rule key.
        }
      }
      continue;
    }
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    if (typeof current !== 'object' || current === null) continue;
    const record = current as Record<string, unknown>;
    for (const key of RULE_KEYS) {
      const candidate = record[key];
      if (typeof candidate === 'string') out.add(candidate);
    }
    for (const child of Object.values(record)) {
      if (child !== null && (typeof child === 'object' || typeof child === 'string')) stack.push(child);
    }
  }
}

function harvestCommittedRtdbExpressions(): string[] {
  const found = new Set<string>();
  const dirs = [join(REPO_ROOT, 'packages/rules'), join(REPO_ROOT, 'packages/conformance')];
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) dirs.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'));
      } catch {
        continue;
      }
      collectRuleStringsFromValue(parsed, found);
    }
  }
  return [...found].sort();
}

function compareAgainstOhm(raw: string): string | null {
  const trimmed = raw.trim();
  const rd = parseRtdbAst(raw);
  const viaEngine = matchRtdbExpression(raw);
  if (rd.ok !== viaEngine.ok) {
    return `matchRtdbExpression/parseRtdbAst mismatch for ${JSON.stringify(raw)}`;
  }
  if (!rd.ok && rd.reason !== 'syntax') {
    const minLen =
      rd.reason === 'too-long'
        ? MAX_EXPRESSION_LENGTH + 1
        : rd.reason === 'too-deep'
          ? MAX_BRACKET_DEPTH + 1
          : MIN_CHAIN_BOUND_LENGTH + 1;
    if (trimmed.length < minLen) {
      return `spurious ${rd.reason} at length ${trimmed.length} for ${JSON.stringify(raw)}`;
    }
    return null;
  }

  let match: ohm.MatchResult;
  let ohmCanon: CanonResult | undefined;
  try {
    match = grammar.match(trimmed);
    if (match.succeeded()) ohmCanon = semantics(match).toCanon() as CanonResult;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }

  if (rd.ok !== match.succeeded()) {
    const detail = rd.ok ? '' : `:${rd.reason}:${rd.message}`;
    return `accept mismatch (rd=${rd.ok}${detail}, ohm=${match.succeeded()}) for ${JSON.stringify(raw)}`;
  }
  if (!rd.ok) return null;

  const rdCanon: CanonResult = {
    root: normalizeAst(rd.ast.root),
    hasUnescapedRawNewline: rd.ast.hasUnescapedRawNewline,
  };
  try {
    expect(rdCanon).toEqual(ohmCanon!);
    return null;
  } catch (error) {
    return `AST mismatch for ${JSON.stringify(raw)}: ${(error as Error).message}`;
  }
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

const SPACES = ['', ' ', '  ', '\t', '\n', '\r\n', ' \u000b ', ' \u000c '];
const IDENTS = [
  'auth', 'data', 'newData', 'root', 'now', 'query', '$uid', '$item_1', '$true', '$a$b',
  '_priv', 'trueX', 'false1', 'null$', 'café', 'αβγ', '変数', 'ǅid', 'aʰ', 'א', '𐐀id',
];
const PROPS = ['uid', 'token', 'val', 'exists', 'child', 'hasChildren', 'matches', 'true', 'false', 'null', '$key', 'café'];
const NUMBERS = ['0', '1', '42', '007', '3.14', '0.5', '1e5', '2E+10', '9e-3', '1.25E-2', '9999999999999999999999999', '1e309'];
const STRINGS = [
  '""', "''", '"ok"', "'uid'", '"a\\nb"', "'a\\'b'", '"\\\\"', '"\\x41\\u0042"',
  '"a\\qb"', '"a\tb"', '"a\nb"', "'a\rb'", '"a\\\nb"', "'a\\\rb'",
];
const REGEXES = [
  '/a/', '/^abc$/i', '/[a/b]+/g', '/[]/', '/[^]/', '/[]a]/', '/[^]a]/',
  '/[][]/', '/[]a/', '/a\\/b\\\\c/', '/a\\d+/im0', '/a\\\nb/', '/a\rb/',
];

function generateValidExpression(rng: () => number, depth = 0): string {
  const sp = () => (rng() < 0.7 ? (rng() < 0.5 ? ' ' : '') : pick(rng, SPACES));
  if (depth >= 3) {
    const kind = Math.floor(rng() * 6);
    if (kind === 0) return pick(rng, IDENTS);
    if (kind === 1) return pick(rng, NUMBERS);
    if (kind === 2) return pick(rng, STRINGS);
    if (kind === 3) return pick(rng, REGEXES);
    if (kind === 4) return pick(rng, ['true', 'false', 'null']);
    return `[${sp()}]`;
  }
  const sub = () => generateValidExpression(rng, depth + 1);
  switch (Math.floor(rng() * 11)) {
    case 0:
      return `${sub()}${sp()}?${sp()}${sub()}${sp()}:${sp()}${sub()}`;
    case 1: {
      const op = rng() < 0.5 ? '||' : '&&';
      return Array.from({ length: 2 + Math.floor(rng() * 4) }, sub).join(`${sp()}${op}${sp()}`);
    }
    case 2:
      return `${sub()}${sp()}${pick(rng, ['===', '!==', '==', '!='])}${sp()}${sub()}`;
    case 3:
      return `${sub()}${sp()}${pick(rng, ['>=', '<=', '>', '<'])}${sp()}${sub()}`;
    case 4:
      return `${sub()}${sp()}${pick(rng, ['+', '-'])}${sp()}${sub()}`;
    case 5:
      return `${sub()}${sp()}${pick(rng, ['*', '/', '%'])}${sp()}${sub()}`;
    case 6: {
      const prefix = Array.from({ length: 1 + Math.floor(rng() * 3) }, () => pick(rng, ['!', '-']) + sp()).join('');
      return `${prefix}${sub()}`;
    }
    case 7: {
      let expr = generateValidExpression(rng, Math.max(depth + 1, 2));
      const steps = 1 + Math.floor(rng() * 3);
      for (let i = 0; i < steps; i++) {
        const form = Math.floor(rng() * 3);
        if (form === 0) {
          expr = `${expr}${sp()}.${sp()}${pick(rng, PROPS)}`;
        } else if (form === 1) {
          const args = Array.from({ length: Math.floor(rng() * 3) }, () => generateValidExpression(rng, depth + 2)).join(`${sp()},${sp()}`);
          expr = `${expr}${sp()}.${sp()}${pick(rng, PROPS)}${sp()}(${sp()}${args}${sp()})`;
        } else {
          expr = `${expr}${sp()}[${sp()}${generateValidExpression(rng, depth + 2)}${sp()}]`;
        }
      }
      return expr;
    }
    case 8:
      return `(${sp()}${sub()}${sp()})`;
    case 9: {
      const els = Array.from({ length: Math.floor(rng() * 4) }, () => generateValidExpression(rng, depth + 1)).join(`${sp()},${sp()}`);
      return `[${sp()}${els}${sp()}]`;
    }
    default:
      return generateValidExpression(rng, 3);
  }
}

const MUTATION_TOKENS = [
  ',', ',,', '.', '..', '?', ':', '//', '/*', '*/', '===', '====', '=', '!==', '!', '-', '/',
  '[', ']', '(', ')', '"', "'", '\\', '$', '$ ', '1.', '.5', '1e', '1e+', '\n', '\r', '\u00a0', '\u2003', '\u0000',
];

function mutateExpression(rng: () => number, expr: string): string {
  const mode = Math.floor(rng() * 5);
  const pos = Math.floor(rng() * (expr.length + 1));
  if (mode === 0) return expr.slice(0, pos) + pick(rng, MUTATION_TOKENS) + expr.slice(pos);
  if (mode === 1 && expr.length > 0) return expr.slice(0, pos) + expr.slice(pos + 1 + Math.floor(rng() * 2));
  if (mode === 2) return expr.slice(0, Math.max(1, pos));
  if (mode === 3) return `${expr} ${pick(rng, MUTATION_TOKENS)}`;
  return `${pick(rng, MUTATION_TOKENS)}${expr}`;
}

const TARGETED_EDGE_CASES: readonly string[] = [
  '', '   ', '\t\n\r', '\u00a0', '\u2003', '\u0000', '\u0001\u001f',
  'a\u00a0==\u00a0b', 'a\u2003==\u2003b', 'a\ufeff==\ufeffb', 'a\u2028==\u2028b', 'a\u2029==\u2029b',
  'a\u0000==\u0000b', 'a\u0001==\u0001b', 'a\u000b==\u000bb', 'a\u000c==\u000cb', 'a\u001f==\u001fb',
  'café == 1', 'αβγ == 1', '変数 == 1', 'ǅ == 1', 'aʰ == 1', 'א == 1',
  '𐐀 == 1', '𝐚 == 1', 'Ⅰ == 1', 'a\u0301 == 1', 'a٢ == 1', '😀 == 1', '\ud800', 'a\ud800', '"\\\ud800"',
  '/a/é', '/a/𐐀', '/a/g1', '1 / /a/', 'a / b / c', '(/a/)', '!/a/', '-/a/', '[/a/, /b/]',
  '//', '///', '/abc', '/[abc/', '/[a\nb]/', '/a\nb/', '/a\rb/', '/a\\\nb/', '/abc\\',
  '/[]/', '/[^]/', '/[]]/', '/[^]]/', '/[]a]/', '/[^]a]/', '/[][]/', '/[]a/', '/[a/b]/', '/\\//', '/\\\\/', '/\\\\\\//',
  '"unterminated', "'unterminated", '"trail\\', "'trail\\", '"a\nb"', "'a\rb'", '"a\\\nb"', "'a\\\rb'", '"\\\uD83D\uDE00"',
  'true', 'false', 'null', 'trueX', 'false1', 'null$', 'true_', '$true', '$false', '$null', '$', '$1', '$ uid',
  'foo.true', 'foo.false', 'foo.null', 'foo.true()', 'foo.null(1, 2)', 'foo . bar ( 1 ) [ 0 ]',
  '1.', '.5', '1e', '1E', '1e+', '1e-', '1.2e', '1.2e+', '1.2.3', '1.foo', '1.2.foo', '1e2.foo', '1e2.3', '1_000',
  'a ? b ? c : d : e', 'a ? b : c ? d : e', 'a ? b', 'a ? b :', ': b',
  'a || b || c || d', 'a && b && c && d', 'a || b && c || d', 'a && b || c && d',
  'a == b != c === d !== e', 'a ==== b', 'a ===! b', 'a = b', 'a < b <= c > d >= e',
  'a + b - c * d / e % f', '!!--!-a.b[0]', '-1', '--1', '+1',
  '[]', '[1]', '[1,]', '[,]', '[1,,2]', 'f()', 'a.f()', 'a.f(1,)', 'a.f(,1)', 'a.f(1,,2)',
  'a // comment', '// comment', '/* block */', 'a /* block */ == b',
];

function generateDifferentialCorpus(seed: number, validTarget: number, mutatedTarget: number): string[] {
  const rng = createRng(seed);
  const seen = new Set<string>(TARGETED_EDGE_CASES);
  const validPool: string[] = [];
  let guard = 0;
  while (validPool.length < validTarget && guard++ < validTarget * 20) {
    const expr = generateValidExpression(rng);
    if (!seen.has(expr)) {
      seen.add(expr);
      validPool.push(expr);
    }
  }
  let addedMutated = 0;
  guard = 0;
  while (addedMutated < mutatedTarget && guard++ < mutatedTarget * 20) {
    const mutated = mutateExpression(rng, pick(rng, validPool));
    if (!seen.has(mutated)) {
      seen.add(mutated);
      addedMutated++;
    }
  }
  return [...seen];
}

describe('RTDB AST parser vs RtdbExpr.ohm differential parity', () => {
  test('matches RtdbExpr.ohm on every committed RTDB rule expression across rules and conformance fixtures', () => {
    const corpus = harvestCommittedRtdbExpressions();
    expect(corpus.length).toBeGreaterThanOrEqual(900);
    const mismatches: string[] = [];
    for (const expr of corpus) {
      const diff = compareAgainstOhm(expr);
      if (diff !== null) mismatches.push(diff);
    }
    expect(mismatches).toEqual([]);
  }, 30_000);

  test('matches RtdbExpr.ohm on 3,000+ deterministically generated valid, mutated, and adversarial expressions', () => {
    const generated = generateDifferentialCorpus(0x52544442, 1800, 1400);
    expect(generated.length).toBe(TARGETED_EDGE_CASES.length + 1800 + 1400);
    const mismatches: string[] = [];
    for (const expr of generated) {
      const diff = compareAgainstOhm(expr);
      if (diff !== null) {
        mismatches.push(diff);
        if (mismatches.length >= 25) break;
      }
    }
    expect(mismatches).toEqual([]);
  }, 30_000);

  test('matches RtdbExpr.ohm whitespace rule (ASCII U+0000..U+0020 only, rejecting interior Unicode separators)', () => {
    for (const code of [0x00, 0x01, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x1f, 0x20]) {
      const expr = `a${String.fromCharCode(code)}==b`;
      expect(compareAgainstOhm(expr), `U+${code.toString(16)}`).toBeNull();
      expect(parseRtdbAst(expr).ok, `U+${code.toString(16)}`).toBe(true);
    }
    for (const code of [0x00a0, 0x1680, 0x2003, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]) {
      const expr = `a${String.fromCharCode(code)}==b`;
      expect(compareAgainstOhm(expr), `U+${code.toString(16)}`).toBeNull();
      expect(parseRtdbAst(expr).ok, `U+${code.toString(16)}`).toBe(false);
    }
  });

  test('{ lint: false } preserves all error findings and matches rtdbRulesSourceRejection while omitting linter warnings', () => {
    const cases: Array<{ name: string; rules: Record<string, unknown>; expectedWarningCodes: string[] }> = [
      {
        name: 'hardcoded true and false warnings only',
        rules: { a: { '.read': 'true', '.write': 'false' } },
        expectedWarningCodes: ['HARDCODED_TRUE', 'HARDCODED_FALSE'],
      },
      {
        name: 'constant comparison, quoted reference, and data-in-write warnings',
        rules: { a: { '.read': "auth != null && 1 == 1 && data.val() == 'auth.uid'", '.write': 'data.exists()' } },
        expectedWarningCodes: ['CONSTANT_COMPARISON', 'QUOTED_REFERENCE', 'DATA_IN_WRITE'],
      },
      {
        name: 'mixed warnings with parse, validation, and structural errors',
        rules: {
          $first: { '.read': 'true', '.write': 'newData.exists()' },
          $second: { '.read': 'newData.exists()', '.validate': 'auth ===' },
          bad: { '.read': 123, '.write': 'data.exists()' },
        },
        expectedWarningCodes: ['HARDCODED_TRUE', 'DATA_IN_WRITE'],
      },
      {
        name: 'escaped raw newline inside string literal',
        rules: { a: { '.read': 'auth.uid == "a\\\nb"' } },
        expectedWarningCodes: ['PARSE_ERROR'],
      },
      {
        name: 'unescaped raw newline inside string literal',
        rules: { a: { '.read': 'auth.uid == "a\nb"' } },
        expectedWarningCodes: [],
      },
    ];

    for (const entry of cases) {
      const doc = { rules: entry.rules };
      const withLint = checkRtdbRules(() => compileRtdbRules(doc));
      const withoutLint = checkRtdbRules(() => compileRtdbRules(doc, { lint: false }));
      expect(withoutLint.ok, entry.name).toBe(withLint.ok);
      expect(withoutLint.errors, entry.name).toEqual(withLint.errors);
      expect(withoutLint.warnings, entry.name).toEqual([]);
      expect(withLint.warnings.map((w) => w.code), entry.name).toEqual(expect.arrayContaining(entry.expectedWarningCodes));
      expect(rtdbRulesSourceRejection(doc)?.findings ?? [], entry.name).toEqual(withLint.errors);
    }
  });
});
