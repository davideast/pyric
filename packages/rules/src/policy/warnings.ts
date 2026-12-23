// Non-breaking compile-time warnings for Policy IR.
// Isomorphic TypeScript: pure ECMAScript, 100% JSON-serializable outputs.
import { makePolicySpan, type PolicySpan } from './diagnostics.js';
import {
  irChildren,
  type IRExpr,
  type IRFunction,
  type IRLetBinding,
  type IRProgram,
  type PolicyProgramKind,
} from './ir.js';

export type PolicyWarningCode = 'AMBIGUOUS_DIVISION';

export interface PolicyWarning {
  code: PolicyWarningCode;
  message: string;
  span?: PolicySpan;
}

const MODULE_DIVISION_MESSAGE =
  'Division may truncate when both operands are whole numbers; wrap an operand in float() for decimal division or int() for integer division.';
const PURE_DIVISION_MESSAGE =
  'Division may truncate when both operands are whole numbers; use a float literal (such as + 0.0) for decimal division (float() and int() are only available in module policies).';

const ARITH_OPS: ReadonlySet<string> = new Set(['+', '-', '*', '/', '%']);
// Verified against simulator/math-builtins.ts, eval-ir.ts, and runtime-types.ts:
// each returns a float even when given an int argument (math.round returns int).
const FLOAT_UNARY_MATH: ReadonlySet<string> = new Set(['ceil', 'floor', 'sqrt', 'sin', 'cos', 'log1p']);

interface WarningScope {
  bound: Set<string>;
  floats: Set<string>;
  memo: Map<IRExpr, boolean>;
}

interface WarningContext {
  kind: PolicyProgramKind;
  message: string;
  userFunctions: ReadonlySet<string>;
  seen: Set<IRExpr>;
  warnings: PolicyWarning[];
}

function createScope(initial: Iterable<string>): WarningScope {
  return { bound: new Set(initial), floats: new Set(), memo: new Map() };
}

function cloneScope(scope: WarningScope): WarningScope {
  return { bound: new Set(scope.bound), floats: new Set(scope.floats), memo: new Map() };
}

function bindName(scope: WarningScope, name: string, isFloat: boolean): void {
  if (scope.bound.has(name)) scope.memo.clear();
  scope.bound.add(name);
  if (isFloat) scope.floats.add(name);
  else scope.floats.delete(name);
}

// Mirrors numericLiteralValue in simulator/rules-int.ts and FirestoreRules.ohm
// (decimal-point literals are always float; digit-only literals are int64).
function isFloatLiteral(expr: Extract<IRExpr, { type: 'literal' }>): boolean {
  if (typeof expr.value !== 'number') return false;
  if (expr.raw.includes('.')) return true;
  if (/^\d+$/.test(expr.raw)) return false;
  return !Number.isSafeInteger(expr.value);
}

function isUnshadowedCall(
  expr: IRExpr,
  name: string,
  arity: number,
  scope: WarningScope,
  ctx: WarningContext,
): boolean {
  return (
    expr.type === 'functionCall' &&
    expr.name === name &&
    expr.args.length === arity &&
    !ctx.userFunctions.has(name) &&
    !scope.bound.has(name)
  );
}

function computeKnownFloat(expr: IRExpr, scope: WarningScope, ctx: WarningContext): boolean {
  switch (expr.type) {
    case 'literal':
      return isFloatLiteral(expr);
    case 'identifier':
      return scope.floats.has(expr.name);
    case 'unaryOp':
      return (expr.op === '-' || expr.op === '+') && isKnownFloat(expr.operand, scope, ctx);
    case 'binaryOp':
      return (
        ARITH_OPS.has(expr.op) &&
        (isKnownFloat(expr.left, scope, ctx) || isKnownFloat(expr.right, scope, ctx))
      );
    case 'ternary':
      return isKnownFloat(expr.consequent, scope, ctx) && isKnownFloat(expr.alternate, scope, ctx);
    case 'functionCall':
      if (isUnshadowedCall(expr, 'float', 1, scope, ctx)) return true;
      if (
        ctx.kind === 'module' &&
        (isUnshadowedCall(expr, 'abs', 1, scope, ctx) || isUnshadowedCall(expr, 'sign', 1, scope, ctx))
      ) {
        return isKnownFloat(expr.args[0]!, scope, ctx);
      }
      return false;
    case 'methodCall':
      if (expr.object.type === 'identifier' && expr.object.name === 'math' && !scope.bound.has('math')) {
        if (expr.args.length === 1 && FLOAT_UNARY_MATH.has(expr.method)) return true;
        if (expr.args.length === 2 && expr.method === 'pow') return true;
        if (expr.args.length === 1 && expr.method === 'abs') {
          return isKnownFloat(expr.args[0]!, scope, ctx);
        }
      }
      return false;
    default:
      return false;
  }
}

function isKnownFloat(expr: IRExpr, scope: WarningScope, ctx: WarningContext): boolean {
  const cached = scope.memo.get(expr);
  if (cached !== undefined) return cached;
  const result = computeKnownFloat(expr, scope, ctx);
  scope.memo.set(expr, result);
  return result;
}

function isExplicitDivisionOperand(expr: IRExpr, scope: WarningScope, ctx: WarningContext): boolean {
  return isUnshadowedCall(expr, 'int', 1, scope, ctx) || isKnownFloat(expr, scope, ctx);
}

function visitLets(lets: readonly IRLetBinding[], scope: WarningScope, ctx: WarningContext): void {
  for (const binding of lets) {
    visitExpr(binding.value, scope, ctx);
    const knownFloat = isKnownFloat(binding.value, scope, ctx);
    bindName(scope, binding.name, knownFloat);
  }
}

function visitExpr(expr: IRExpr, scope: WarningScope, ctx: WarningContext): void {
  if (ctx.seen.has(expr)) return;
  ctx.seen.add(expr);

  if (expr.type === 'binaryOp') {
    visitExpr(expr.left, scope, ctx);
    if (
      expr.op === '/' &&
      !isExplicitDivisionOperand(expr.left, scope, ctx) &&
      !isExplicitDivisionOperand(expr.right, scope, ctx)
    ) {
      ctx.warnings.push({
        code: 'AMBIGUOUS_DIVISION',
        message: ctx.message,
        ...(expr.loc ? { span: makePolicySpan(expr.loc) } : {}),
      });
    }
    visitExpr(expr.right, scope, ctx);
    return;
  }

  if (expr.type === 'boundedOp') {
    visitExpr(expr.list, scope, ctx);
    if (expr.op === 'append') {
      visitExpr(expr.suffix, scope, ctx);
      return;
    }
    const nested = cloneScope(scope);
    if (expr.op === 'fold') {
      visitExpr(expr.initial, scope, ctx);
      bindName(nested, expr.accumulator, false);
      bindName(nested, expr.item, false);
      visitLets(expr.lets, nested, ctx);
      visitExpr(expr.body, nested, ctx);
      return;
    }
    bindName(nested, expr.item, false);
    visitExpr(expr.body, nested, ctx);
    return;
  }

  for (const child of irChildren(expr)) {
    visitExpr(child, scope, ctx);
  }
}

function visitFunction(fn: IRFunction, ctx: WarningContext): void {
  const scope = createScope(fn.parameters);
  visitLets(fn.lets, scope, ctx);
  if (fn.loop) {
    visitExpr(fn.loop.collection, scope, ctx);
    const loopScope = cloneScope(scope);
    bindName(loopScope, fn.loop.item, false);
    if (fn.loop.step.kind === 'guards') {
      for (const guard of fn.loop.step.guards) {
        visitExpr(guard.condition, loopScope, ctx);
        visitExpr(guard.result, loopScope, ctx);
      }
    } else {
      const { target, value } = fn.loop.step;
      if (scope.floats.has(target) && !isKnownFloat(value, loopScope, ctx)) {
        scope.floats.delete(target);
        scope.memo.clear();
        loopScope.floats.delete(target);
        loopScope.memo.clear();
      }
      visitExpr(value, loopScope, ctx);
    }
  }
  visitExpr(fn.body, scope, ctx);
}

/** Collect deterministic, non-breaking compile-time warnings for a Policy IR program. */
export function collectPolicyWarnings(program: IRProgram): PolicyWarning[] {
  const ctx: WarningContext = {
    kind: program.kind,
    message: program.kind === 'module' ? MODULE_DIVISION_MESSAGE : PURE_DIVISION_MESSAGE,
    userFunctions: new Set(program.functions.map((fn) => fn.name)),
    seen: new Set(),
    warnings: [],
  };

  for (const fn of program.functions) {
    visitFunction(fn, ctx);
  }

  if (program.transition) {
    const { derivation, requirements } = program.transition;
    if (derivation) {
      const scope = createScope(['before', 'input']);
      visitLets(derivation.lets, scope, ctx);
      visitExpr(derivation.expr, scope, ctx);
    }
    const baseNames = derivation ? ['before', 'after', 'input', 'derived'] : ['before', 'after', 'input'];
    for (const rule of requirements) {
      const scope = createScope(baseNames);
      visitLets(rule.lets, scope, ctx);
      visitExpr(rule.condition, scope, ctx);
    }
  }

  if (ctx.warnings.length > 1 && ctx.warnings.every((w) => w.span !== undefined)) {
    ctx.warnings.sort((a, b) => a.span!.line - b.span!.line || a.span!.col - b.span!.col);
  }
  return ctx.warnings;
}
