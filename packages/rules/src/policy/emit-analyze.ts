// Sound static type and infallibility analysis for standalone Policy IR codegen.
// Tracks value kinds and whether an expression can yield a recoverable RuleError.
// Never suppresses evaluation of subexpressions that may throw fatal limits.
import { isNegatedLiteral } from '../grammar/compile-limits.js';
import { RULES_NAMESPACE_METHODS, type CheckedFunction } from './check.js';
import { isPureRulesExpr, walkIR, type IRExpr } from './ir.js';

export type StaticKind =
  | 'float'
  | 'int'
  | 'num'
  | 'bool'
  | 'string'
  | 'null'
  | 'list'
  | 'map'
  | 'bytes'
  | 'timestamp'
  | 'duration'
  | 'set'
  | 'unknown';

export interface ExprInfo {
  readonly kind: StaticKind;
  readonly mayFail: boolean;
}

export const UNKNOWN_FALLIBLE: ExprInfo = { kind: 'unknown', mayFail: true };

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d{0,9})$/;
const FLOAT_UNARY_MATH = new Set(['ceil', 'floor', 'sqrt', 'sin', 'cos', 'log1p']);

export function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

export function isArrayIndexKey(key: string): boolean {
  return ARRAY_INDEX_KEY_RE.test(key);
}

export function isNumKind(kind: StaticKind): boolean {
  return kind === 'float' || kind === 'int' || kind === 'num';
}

export function isFloatLiteral(expr: Extract<IRExpr, { type: 'literal' }>): boolean {
  return typeof expr.value === 'number' && (expr.raw.includes('.') || !/^\d+$/.test(expr.raw));
}

export function joinKinds(a: StaticKind, b: StaticKind): StaticKind {
  if (a === b) return a;
  if (isNumKind(a) && isNumKind(b)) return 'num';
  return 'unknown';
}

export function staticMapKey(key: IRExpr): string | undefined {
  if (key.type === 'identifier') return key.name;
  if (key.type === 'literal' && typeof key.value === 'string') return key.value;
  return undefined;
}

export function canEmitStaticRecord(entries: ReadonlyArray<{ key: IRExpr; value: IRExpr }>): boolean {
  if (entries.length > 4096) return false;
  const seen = new Set<string>();
  for (const entry of entries) {
    const k = staticMapKey(entry.key);
    if (k === undefined || k.length > 4096 || isForbiddenKey(k) || isArrayIndexKey(k) || seen.has(k)) {
      return false;
    }
    seen.add(k);
  }
  return true;
}

export function isMathNamespaceCall(
  expr: Extract<IRExpr, { type: 'methodCall' }>,
  inScope: (name: string) => boolean,
): boolean {
  return (
    expr.object.type === 'identifier' &&
    expr.object.name === 'math' &&
    !inScope('math') &&
    Object.hasOwn(RULES_NAMESPACE_METHODS, 'math')
  );
}

export function isUnaryFloatMath(method: string): boolean {
  return FLOAT_UNARY_MATH.has(method);
}

export function analyzeExpr(
  e: IRExpr,
  env: ReadonlyMap<string, ExprInfo>,
  fnSummaries: ReadonlyMap<string, ExprInfo>,
): ExprInfo {
  switch (e.type) {
    case 'literal':
      if (e.value instanceof Uint8Array) return { kind: 'bytes', mayFail: false };
      if (typeof e.value === 'number') {
        return { kind: isFloatLiteral(e) ? 'float' : 'int', mayFail: false };
      }
      if (typeof e.value === 'boolean') return { kind: 'bool', mayFail: false };
      if (typeof e.value === 'string') return { kind: 'string', mayFail: false };
      return { kind: 'null', mayFail: false };
    case 'identifier':
      return env.get(e.name) ?? UNKNOWN_FALLIBLE;
    case 'memberAccess':
    case 'bracketAccess':
      return UNKNOWN_FALLIBLE;
    case 'sliceAccess': {
      const obj = analyzeExpr(e.object, env, fnSummaries);
      if (obj.kind === 'string' || obj.kind === 'list') return { kind: obj.kind, mayFail: true };
      return UNKNOWN_FALLIBLE;
    }
    case 'listLiteral': {
      if (e.elements.length > 4096) return { kind: 'list', mayFail: true };
      let mayFail = false;
      for (const el of e.elements) {
        if (analyzeExpr(el, env, fnSummaries).mayFail) mayFail = true;
      }
      return { kind: 'list', mayFail };
    }
    case 'mapLiteral': {
      if (!canEmitStaticRecord(e.entries)) return { kind: 'map', mayFail: true };
      let mayFail = false;
      for (const entry of e.entries) {
        if (analyzeExpr(entry.value, env, fnSummaries).mayFail) mayFail = true;
      }
      return { kind: 'map', mayFail };
    }
    case 'unaryOp': {
      if (e.op === '!') {
        const op = analyzeExpr(e.operand, env, fnSummaries);
        return { kind: 'bool', mayFail: op.mayFail || op.kind !== 'bool' };
      }
      if (
        e.op === '-' &&
        e.operand.type === 'literal' &&
        typeof e.operand.value === 'number' &&
        /^\d+$/.test(e.operand.raw) &&
        isPureRulesExpr(e) &&
        isNegatedLiteral(e, true)
      ) {
        return { kind: 'int', mayFail: false };
      }
      const op = analyzeExpr(e.operand, env, fnSummaries);
      if (op.kind === 'float') return { kind: 'float', mayFail: op.mayFail };
      if (op.kind === 'int') return { kind: 'int', mayFail: true };
      if (op.kind === 'duration') return { kind: 'duration', mayFail: true };
      return UNKNOWN_FALLIBLE;
    }
    case 'binaryOp': {
      const left = analyzeExpr(e.left, env, fnSummaries);
      const right = analyzeExpr(e.right, env, fnSummaries);
      if (e.op === '&&' || e.op === '||') {
        const shortLit =
          e.left.type === 'literal' &&
          typeof e.left.value === 'boolean' &&
          ((e.op === '&&' && !e.left.value) || (e.op === '||' && e.left.value));
        const ok =
          shortLit ||
          (!left.mayFail && left.kind === 'bool' && !right.mayFail && right.kind === 'bool');
        return { kind: 'bool', mayFail: !ok };
      }
      if (e.op === '==' || e.op === '!=') {
        return { kind: 'bool', mayFail: left.mayFail || right.mayFail };
      }
      if (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=') {
        const sameComparable =
          (isNumKind(left.kind) && isNumKind(right.kind)) ||
          (left.kind === 'string' && right.kind === 'string') ||
          (left.kind === 'bytes' && right.kind === 'bytes') ||
          (left.kind === 'timestamp' && right.kind === 'timestamp') ||
          (left.kind === 'duration' && right.kind === 'duration');
        return { kind: 'bool', mayFail: left.mayFail || right.mayFail || !sameComparable };
      }
      if (e.op === '+' || e.op === '-' || e.op === '*' || e.op === '/' || e.op === '%') {
        if (
          (left.kind === 'float' && isNumKind(right.kind)) ||
          (isNumKind(left.kind) && right.kind === 'float')
        ) {
          return { kind: 'float', mayFail: left.mayFail || right.mayFail };
        }
        if (left.kind === 'float' || right.kind === 'float') {
          return { kind: 'float', mayFail: true };
        }
        if (left.kind === 'int' && right.kind === 'int') {
          return { kind: 'int', mayFail: true };
        }
        if (isNumKind(left.kind) && isNumKind(right.kind)) {
          return { kind: 'num', mayFail: true };
        }
        if (e.op === '+' && left.kind === 'string' && right.kind === 'string') {
          return { kind: 'string', mayFail: left.mayFail || right.mayFail };
        }
        return UNKNOWN_FALLIBLE;
      }
      return UNKNOWN_FALLIBLE;
    }
    case 'inExpr': {
      const coll = analyzeExpr(e.collection, env, fnSummaries);
      const el = analyzeExpr(e.element, env, fnSummaries);
      const safeMapKey = !coll.mayFail && coll.kind === 'map' && !el.mayFail && el.kind === 'string';
      return { kind: 'bool', mayFail: !safeMapKey };
    }
    case 'isExpr': {
      const v = analyzeExpr(e.value, env, fnSummaries);
      return { kind: 'bool', mayFail: v.mayFail };
    }
    case 'ternary': {
      const cond = analyzeExpr(e.condition, env, fnSummaries);
      const cons = analyzeExpr(e.consequent, env, fnSummaries);
      const alt = analyzeExpr(e.alternate, env, fnSummaries);
      return {
        kind: joinKinds(cons.kind, alt.kind),
        mayFail: cond.mayFail || cond.kind !== 'bool' || cons.mayFail || alt.mayFail,
      };
    }
    case 'methodCall': {
      if (isMathNamespaceCall(e, (name) => env.has(name))) {
        const a0 = e.args[0] ? analyzeExpr(e.args[0], env, fnSummaries) : UNKNOWN_FALLIBLE;
        if (isUnaryFloatMath(e.method) && e.args.length === 1) {
          return { kind: 'float', mayFail: a0.mayFail || !isNumKind(a0.kind) };
        }
        if (e.method === 'pow' && e.args.length === 2) {
          const a1 = analyzeExpr(e.args[1]!, env, fnSummaries);
          return {
            kind: 'float',
            mayFail: a0.mayFail || a1.mayFail || !isNumKind(a0.kind) || !isNumKind(a1.kind),
          };
        }
        if (e.method === 'isNaN' && e.args.length === 1) {
          return { kind: 'bool', mayFail: a0.mayFail || !isNumKind(a0.kind) };
        }
        if (e.method === 'round' && e.args.length === 1) {
          return { kind: 'int', mayFail: a0.mayFail || !isNumKind(a0.kind) };
        }
        if (e.method === 'abs' && e.args.length === 1) {
          return {
            kind: isNumKind(a0.kind) ? a0.kind : 'num',
            mayFail: a0.mayFail || !isNumKind(a0.kind),
          };
        }
      }
      return UNKNOWN_FALLIBLE;
    }
    case 'functionCall': {
      const summary = fnSummaries.get(e.name);
      if (summary) return summary;
      if (e.name === 'float' && e.args.length === 1) {
        const a0 = analyzeExpr(e.args[0]!, env, fnSummaries);
        return { kind: 'float', mayFail: a0.mayFail || !isNumKind(a0.kind) };
      }
      if (e.name === 'int' && e.args.length === 1) {
        const a0 = analyzeExpr(e.args[0]!, env, fnSummaries);
        return { kind: 'int', mayFail: a0.mayFail || !isNumKind(a0.kind) };
      }
      if (e.name === 'string' && e.args.length === 1) {
        return { kind: 'string', mayFail: true };
      }
      if ((e.name === 'abs' || e.name === 'sign') && e.args.length === 1) {
        const a0 = analyzeExpr(e.args[0]!, env, fnSummaries);
        return {
          kind: isNumKind(a0.kind) ? a0.kind : 'num',
          mayFail: a0.mayFail || !isNumKind(a0.kind),
        };
      }
      if (e.name === 'size' || e.name === 'locate') return { kind: 'int', mayFail: true };
      if (e.name === 'kind') return { kind: 'string', mayFail: true };
      if (e.name === 'range' || e.name === 'replaceAt' || e.name === 'sorted' || e.name === 'chain') {
        return { kind: 'list', mayFail: true };
      }
      if (e.name === 'omit') return { kind: 'string', mayFail: true };
      if (e.name === 'with') return { kind: 'map', mayFail: true };
      if (e.name === 'when' && e.args.length === 2) {
        const cond = analyzeExpr(e.args[0]!, env, fnSummaries);
        const val = analyzeExpr(e.args[1]!, env, fnSummaries);
        return { kind: 'list', mayFail: cond.mayFail || cond.kind !== 'bool' || val.mayFail };
      }
      return UNKNOWN_FALLIBLE;
    }
    case 'boundedOp': {
      if (e.op === 'any' || e.op === 'all') return { kind: 'bool', mayFail: true };
      if (e.op === 'count') return { kind: 'int', mayFail: true };
      if (e.op === 'map' || e.op === 'select' || e.op === 'flatMap' || e.op === 'append' || e.op === 'concat') {
        return { kind: 'list', mayFail: true };
      }
      return UNKNOWN_FALLIBLE;
    }
    default:
      return UNKNOWN_FALLIBLE;
  }
}

export function summarizeFunctions(
  fnMap: ReadonlyMap<string, CheckedFunction>,
): Map<string, ExprInfo> {
  const summaries = new Map<string, ExprInfo>();
  const visiting = new Set<string>();

  const summarize = (name: string): ExprInfo => {
    const cached = summaries.get(name);
    if (cached) return cached;
    if (visiting.has(name)) return UNKNOWN_FALLIBLE;
    const checked = fnMap.get(name);
    if (!checked) return UNKNOWN_FALLIBLE;
    visiting.add(name);

    const env = new Map<string, ExprInfo>();
    for (const p of checked.fn.parameters) env.set(p, UNKNOWN_FALLIBLE);
    for (const letBinding of checked.fn.lets) {
      env.set(letBinding.name, analyzeExprWithLazyCalls(letBinding.value, env));
    }
    let result: ExprInfo;
    if (checked.loop) {
      if (checked.loop.step.kind === 'update') {
        env.set(checked.loop.step.target, UNKNOWN_FALLIBLE);
        const body = analyzeExprWithLazyCalls(checked.fn.body, env);
        result = { kind: body.kind, mayFail: true };
      } else {
        const innerEnv = new Map(env).set(checked.loop.item, UNKNOWN_FALLIBLE);
        let kind = analyzeExprWithLazyCalls(checked.fn.body, env).kind;
        for (const guard of checked.loop.step.guards) {
          kind = joinKinds(kind, analyzeExprWithLazyCalls(guard.result, innerEnv).kind);
        }
        result = { kind, mayFail: true };
      }
    } else {
      result = analyzeExprWithLazyCalls(checked.fn.body, env);
    }

    visiting.delete(name);
    summaries.set(name, result);
    return result;
  };

  const analyzeExprWithLazyCalls = (e: IRExpr, env: ReadonlyMap<string, ExprInfo>): ExprInfo => {
    walkIR(e, (node) => {
      if (node.type === 'functionCall' && fnMap.has(node.name) && !summaries.has(node.name)) {
        summarize(node.name);
      }
    });
    return analyzeExpr(e, env, summaries);
  };

  for (const name of fnMap.keys()) summarize(name);
  return summaries;
}
