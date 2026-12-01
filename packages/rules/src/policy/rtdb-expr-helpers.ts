// Internal expression and guard helpers for unified RTDB lowering.
// Pure isomorphic TypeScript; keeps packages/rules/src/policy/rtdb.ts concise (<= 600 lines).
import type { Expression } from '../grammar/FirestoreAST.js';
import { field } from './firestore.js';
import type { RtdbLeafType } from './rtdb-bindings.js';

export type ValueKind =
  | 'number'
  | 'string'
  | 'boolean'
  | 'null'
  | 'unknown'
  | 'emptyMap'
  | 'stringList'
  | 'authObj'
  | 'authUid'
  | 'authClaim';

export type Polarity = 'pos' | 'neg';

export interface RtdbTerm {
  readonly text: string;
  readonly kind: ValueKind;
  readonly guards: readonly string[];
  readonly snapshotNode?: string;
  /** Static child segments under `newData` (`[]` for `newData` itself), used for closed-schema placement. */
  readonly staticNewDataPath?: readonly string[];
  /** Accumulated child segment count from binding root (capped at 32 across binding, member, and `.get` steps). */
  readonly pathDepth?: number;
  /** True when top-level or explicitly declared `nullable: true` snapshot binding (absent means `null`, not error). */
  readonly isRootBinding?: boolean;
  /**
   * Fallback semantics when snapshot is absent or `activeCond` is false:
   * - `'null'`: absent/`!activeCond` yields `null`; present yields snapshot value (map or primitive).
   * - `'absentEmptyMap'`: absent/`!activeCond` yields `{}`; present may STILL be a primitive leaf (e.g. `.get(k, {})`).
   * - `'alwaysMap'`: guaranteed map on every branch (e.g. `x is map ? x : {}` or proven-map ternary).
   */
  readonly fallback?: 'null' | 'absentEmptyMap' | 'alwaysMap';
  /** Pure boolean guard evaluated before touching `snapshotNode`; when false, term evaluates to `fallback`. */
  readonly activeCond?: string;
  readonly typedLeaf?: boolean;
  /** Snapshot path/key-safety guards prior to attaching a scalar `.isNumber()/.isString()/.isBoolean()` leaf guard. */
  readonly preTypeGuards?: readonly string[];
  readonly pureWhenGuarded?: boolean;
  readonly numVal?: number;
  readonly stringList?: readonly string[];
  readonly claimType?: RtdbLeafType;
  readonly arith?: { readonly op: '+' | '-' | '*' | '?:'; readonly a: RtdbTerm; readonly b: RtdbTerm; readonly cond?: string };
}

export interface LetEntry {
  readonly expr: Expression;
  readonly env: ReadonlyMap<string, LetEntry>;
}

/** Internal sentinel thrown when emitted predicate length exceeds `maxLength` (halts immediately). */
export class EmissionLimitError extends Error {
  constructor() {
    super('RTDB predicate exceeds emission limit');
  }
}

/** Internal sentinel thrown after recording a lowering problem so sibling branches can keep collecting diagnostics. */
export class RecordedProblemError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export const SAFE_INT_MAX = 9007199254740991;
export const SAFE_INT_MIN = -9007199254740991;
const INLINE_BOUND_MAX_CHARS = 80;
const STANDALONE_MATH_METHODS = new Set(['sin', 'cos', 'log1p']);

export function mergeGuards(...lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const guard of list) {
      if (guard && guard !== 'true' && !seen.has(guard)) {
        seen.add(guard);
        out.push(guard);
      }
    }
  }
  return out;
}

export function guardPrefix(guards: readonly string[]): string {
  return guards.length === 1 ? guards[0]! : '(' + guards.join(' && ') + ')';
}

export function withGuards(term: RtdbTerm): string {
  return term.guards.length ? '(' + [...term.guards, term.text].join(' && ') + ')' : term.text;
}

export function sameGuards(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((g, i) => g === b[i]);
}

export function combineAnd(a: string | undefined, b: string | undefined): string | undefined {
  if (!a || a === 'true') return b && b !== 'true' ? b : undefined;
  if (!b || b === 'true') return a;
  if (a === b) return a;
  return `(${a} && ${b})`;
}

export function combineActiveConds(parts: readonly string[]): string | undefined {
  let out: string | undefined;
  for (const part of parts) out = combineAnd(out, part);
  return out;
}

/** Strip matching redundant outer parentheses around a balanced expression. */
function unwrapParens(text: string): string {
  let s = text.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    let balanced = true;
    for (let i = 0; i < s.length - 1; i++) {
      const ch = s[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) { balanced = false; break; }
      }
    }
    if (!balanced) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** Split top-level `&&` conjuncts for lightweight guard-subsumption checks without string-literal confusion. */
function topLevelConjuncts(text: string, out: Set<string>): void {
  const s = unwrapParens(text);
  out.add(s);
  let depth = 0;
  let inStr = false;
  let esc = false;
  const splits: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && ((ch === '|' && s[i + 1] === '|') || ch === '?')) return;
    else if (depth === 0 && ch === '&' && s[i + 1] === '&') {
      splits.push(i);
      i++;
    }
  }
  if (!splits.length) return;
  let start = 0;
  for (const pos of splits) {
    topLevelConjuncts(s.slice(start, pos), out);
    start = pos + 2;
  }
  topLevelConjuncts(s.slice(start), out);
}

/** Combine two pure boolean conditions, skipping `b` when already guaranteed as a top-level conjunct of `a`. */
export function combineAndDedup(a: string | undefined, b: string | undefined): string | undefined {
  if (!a || a === 'true') return b && b !== 'true' ? b : undefined;
  if (!b || b === 'true') return a;
  if (a === b) return a;
  const known = new Set<string>();
  topLevelConjuncts(a, known);
  if (known.has(unwrapParens(b))) return a;
  return `(${a} && ${b})`;
}

/** Return guards from `candidate` not already guaranteed as exact top-level `&&` conjuncts of `cond`. */
export function filterUnsubsumedGuards(candidate: readonly string[], cond: string): string[] {
  if (!candidate.length) return [];
  const known = new Set<string>();
  topLevelConjuncts(cond, known);
  return candidate.filter((g) => !known.has(unwrapParens(g)));
}

export function safeStringLiteral(value: string): string | undefined {
  return /[\r\n\u2028\u2029]/.test(value) ? undefined : JSON.stringify(value);
}

export function integerCheck(nodeExpr: string, min = SAFE_INT_MIN, max = SAFE_INT_MAX): string {
  return `(${nodeExpr}.isNumber() && ${nodeExpr}.val() >= ${min} && ${nodeExpr}.val() <= ${max} && ${nodeExpr}.val() % 1 == 0)`;
}

export function scalarGuard(nodeExpr: string): string {
  return `(${nodeExpr}.isNumber() || ${nodeExpr}.isString() || ${nodeExpr}.isBoolean())`;
}

export function flip(pol: Polarity): Polarity {
  return pol === 'pos' ? 'neg' : 'pos';
}

export function negateCmp(op: '<' | '<=' | '>' | '>='): '<' | '<=' | '>' | '>=' {
  return op === '<' ? '>=' : op === '<=' ? '>' : op === '>' ? '<=' : '<';
}

export function isNullableSnap(term: RtdbTerm): boolean {
  return Boolean(term.snapshotNode && (term.isRootBinding || term.fallback === 'null'));
}

export function snapActive(term: RtdbTerm, check: string): string {
  return term.activeCond ? `(${term.activeCond} && ${check})` : check;
}

export function snapAbsent(term: RtdbTerm): string {
  const n = term.snapshotNode!;
  return term.activeCond ? `(!${term.activeCond} || !${n}.exists())` : `(!${n}.exists())`;
}

export function snapExists(term: RtdbTerm): string {
  return snapActive(term, `${term.snapshotNode!}.exists()`);
}

export function snapHasChildren(term: RtdbTerm): string {
  return snapActive(term, `${term.snapshotNode!}.hasChildren()`);
}

export function isAlwaysMap(term: RtdbTerm): boolean {
  return term.kind === 'emptyMap' || term.fallback === 'alwaysMap';
}

/** Exact RTDB check that `term` evaluates to a map (distinguishes absent `{}` from present primitive leaves). */
export function snapIsMap(term: RtdbTerm): string {
  if (term.fallback === 'alwaysMap') return 'true';
  if (term.fallback === 'absentEmptyMap') {
    return `(${snapAbsent(term)} || ${term.snapshotNode!}.hasChildren())`;
  }
  return snapHasChildren(term);
}

export function nonZeroConstantNumber(expr: Expression): number | undefined {
  if (expr.type === 'literal' && typeof expr.value === 'number' && Number.isFinite(expr.value) && expr.value !== 0) {
    return expr.value;
  }
  if (expr.type === 'unaryOp' && expr.op === '-') {
    const inner = nonZeroConstantNumber(expr.operand);
    return inner !== undefined ? -inner : undefined;
  }
  return undefined;
}

export function isStandaloneMathCall(object: Expression, method: string): boolean {
  return object.type === 'identifier' && object.name === 'math' && STANDALONE_MATH_METHODS.has(method);
}

export function isDefinitelyBoolean(
  expr: Expression,
  letEnv: ReadonlyMap<string, LetEntry>,
  memo: Map<LetEntry, boolean> = new Map(),
): boolean {
  if (expr.type === 'literal') return typeof expr.value === 'boolean';
  if (expr.type === 'unaryOp') return expr.op === '!';
  if (expr.type === 'isExpr' || expr.type === 'inExpr') return true;
  if (expr.type === 'binaryOp') {
    return ['&&', '||', '==', '!=', '<', '<=', '>', '>='].includes(expr.op);
  }
  if (expr.type === 'methodCall' && (expr.method === 'hasAll' || expr.method === 'hasOnly') && expr.args.length === 1) {
    return expr.object.type === 'methodCall' && expr.object.method === 'keys' && expr.object.args.length === 0;
  }
  if (expr.type === 'ternary') {
    return isDefinitelyBoolean(expr.consequent, letEnv, memo) && isDefinitelyBoolean(expr.alternate, letEnv, memo);
  }
  if (expr.type === 'identifier') {
    const entry = letEnv.get(expr.name);
    if (!entry) return false;
    const hit = memo.get(entry);
    if (hit !== undefined) return hit;
    const res = isDefinitelyBoolean(entry.expr, entry.env, memo);
    memo.set(entry, res);
    return res;
  }
  return false;
}

export function inferLiteralKind(expr: Expression): 'number' | 'string' | 'boolean' | undefined {
  if (expr.type === 'literal') {
    if (typeof expr.value === 'number') return 'number';
    if (typeof expr.value === 'string') return 'string';
    if (typeof expr.value === 'boolean') return 'boolean';
  }
  if (expr.type === 'unaryOp' && expr.op === '-') return 'number';
  if (expr.type === 'binaryOp' && (expr.op === '-' || expr.op === '*' || expr.op === '%')) return 'number';
  return undefined;
}

/** Bound a numeric term within [-limit, limit] (includes ternary sameGuards(yb, nb) fix). */
export function boundTerm(term: RtdbTerm, limit: number): string[] {
  if (term.numVal !== undefined) return Math.abs(term.numVal) <= limit ? [] : ['false'];
  if (!term.arith) return [`(${term.text} >= ${-limit} && ${term.text} <= ${limit})`];
  if (term.arith.op === '?:') {
    const yb = boundTerm(term.arith.a, limit);
    const nb = boundTerm(term.arith.b, limit);
    if (!yb.length && !nb.length) return [];
    if (sameGuards(yb, nb)) return yb;
    const y = yb.length ? guardPrefix(yb) : 'true';
    const n = nb.length ? guardPrefix(nb) : 'true';
    return [`(${term.arith.cond!} ? ${y} : ${n})`];
  }
  const hasNested = Boolean(term.arith.a.arith || term.arith.b.arith);
  if (!hasNested && term.text.length <= INLINE_BOUND_MAX_CHARS) {
    return [`(${term.text} >= ${-limit} && ${term.text} <= ${limit})`];
  }
  const childLimit = term.arith.op === '*' ? Math.floor(Math.sqrt(limit)) : Math.floor(limit / 2);
  if (childLimit < 1) return [`(${term.text} >= ${-limit} && ${term.text} <= ${limit})`];
  return mergeGuards(boundTerm(term.arith.a, childLimit), boundTerm(term.arith.b, childLimit));
}

export function arithGuards(term: RtdbTerm): string[] {
  return term.kind === 'number' && term.arith ? boundTerm(term, SAFE_INT_MAX) : [];
}

/** Extract field/identifier names proven `map` or `string` by positive `is` conjuncts of `expr`. */
export function collectKnownKinds(
  expr: Expression,
  base: ReadonlyMap<string, 'map' | 'string'>,
): ReadonlyMap<string, 'map' | 'string'> {
  let out: Map<string, 'map' | 'string'> | undefined;
  const visit = (node: Expression) => {
    if (node.type === 'binaryOp' && node.op === '&&') {
      visit(node.left);
      visit(node.right);
      return;
    }
    if (node.type === 'isExpr' && (node.typeName === 'map' || node.typeName === 'string')) {
      const p = field(node.value);
      if (p && base.get(p) !== node.typeName) {
        out ??= new Map(base);
        out.set(p, node.typeName);
      }
    }
  };
  visit(expr);
  return out ?? base;
}

/** Whether a disjunction arm is `after == null` / `null == after` / `after is null` (bound to `newData`). */
export function isNewDataNullCheck(expr: Expression, isNewDataRoot: (path: string) => boolean): boolean {
  if (expr.type === 'isExpr' && expr.typeName === 'null') {
    const p = field(expr.value);
    return Boolean(p && isNewDataRoot(p));
  }
  if (expr.type === 'binaryOp' && expr.op === '==') {
    const lp = field(expr.left);
    const rp = field(expr.right);
    if (lp && isNewDataRoot(lp) && expr.right.type === 'literal' && expr.right.value === null) return true;
    if (rp && isNewDataRoot(rp) && expr.left.type === 'literal' && expr.left.value === null) return true;
  }
  return false;
}

/** Match `x.size() >= 1`, `x.size() > 0`, `1 <= x.size()`, or `0 < x.size()`. */
export function matchNonEmptySizeCheck(
  op: '<' | '<=' | '>' | '>=',
  left: Expression,
  right: Expression,
): Expression | undefined {
  const isSize = (e: Expression) => e.type === 'methodCall' && e.method === 'size' && e.args.length === 0;
  if (isSize(left) && right.type === 'literal') {
    if ((op === '>=' && right.value === 1) || (op === '>' && right.value === 0)) {
      return (left as Extract<Expression, { type: 'methodCall' }>).object;
    }
  }
  if (isSize(right) && left.type === 'literal') {
    if ((op === '<=' && left.value === 1) || (op === '<' && left.value === 0)) {
      return (right as Extract<Expression, { type: 'methodCall' }>).object;
    }
  }
  return undefined;
}
