// Non-breaking compile-time warnings for Policy IR.
// Isomorphic TypeScript: pure ECMAScript, 100% JSON-serializable outputs.
import type { SourceLoc } from '../grammar/FirestoreAST.js';
import { makePolicySpan, type PolicySpan } from './diagnostics.js';
import {
  irChildren,
  type IRBoundedOp,
  type IRExpr,
  type IRFunction,
  type IRLetBinding,
  type IRProgram,
  type PolicyProgramKind,
} from './ir.js';

export type PolicyWarningCode = 'AMBIGUOUS_DIVISION' | 'BOUNDED_LIMIT_TOO_SMALL';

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

const MAX_LIST_LENGTH = 4096;
const MAX_RANGE_LENGTH = 256;

type PartLimits = readonly (number | undefined)[];

interface WarningScope {
  bound: Set<string>;
  floats: Set<string>;
  listLimits: Map<string, number>;
  listParts: Map<string, PartLimits>;
  memo: Map<IRExpr, boolean>;
  limitMemo: Map<IRExpr, number | undefined>;
}

interface WarningContext {
  kind: PolicyProgramKind;
  message: string;
  userFunctions: ReadonlySet<string>;
  seen: Set<IRExpr>;
  warnings: PolicyWarning[];
}

function createScope(initial: Iterable<string>): WarningScope {
  return {
    bound: new Set(initial),
    floats: new Set(),
    listLimits: new Map(),
    listParts: new Map(),
    memo: new Map(),
    limitMemo: new Map(),
  };
}

function cloneScope(scope: WarningScope): WarningScope {
  return {
    bound: new Set(scope.bound),
    floats: new Set(scope.floats),
    listLimits: new Map(scope.listLimits),
    listParts: new Map(scope.listParts),
    memo: new Map(),
    limitMemo: new Map(),
  };
}

function bindName(
  scope: WarningScope,
  name: string,
  isFloat: boolean,
  listLimit?: number,
  listParts?: PartLimits,
): void {
  if (scope.bound.has(name)) {
    scope.memo.clear();
    scope.limitMemo.clear();
  }
  scope.bound.add(name);
  if (isFloat) scope.floats.add(name);
  else scope.floats.delete(name);
  if (listLimit !== undefined) scope.listLimits.set(name, listLimit);
  else scope.listLimits.delete(name);
  if (listParts !== undefined) scope.listParts.set(name, listParts);
  else scope.listParts.delete(name);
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

function isBuiltinModuleCall(
  expr: Extract<IRExpr, { type: 'functionCall' }>,
  name: string,
  arity: number,
  ctx: WarningContext,
): boolean {
  return (
    ctx.kind === 'module' &&
    expr.name === name &&
    expr.args.length === arity &&
    !ctx.userFunctions.has(name)
  );
}

function parseNonNegativeIntLiteral(expr: IRExpr): number | undefined {
  if (expr.type !== 'literal' || typeof expr.value !== 'number' || !/^\d+$/.test(expr.raw)) {
    return undefined;
  }
  const value = Number(expr.raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function sumPartLimits(parts: PartLimits): { knownSum: number; hasUnknown: boolean } {
  let knownSum = 0;
  let hasUnknown = false;
  for (const part of parts) {
    if (part === undefined) hasUnknown = true;
    else knownSum += part;
  }
  return { knownSum, hasUnknown };
}

function resolveListParts(expr: IRExpr, scope: WarningScope, ctx: WarningContext): PartLimits | undefined {
  if (expr.type === 'listLiteral') {
    return expr.elements.map((el) => knownListLimit(el, scope, ctx));
  }
  if (expr.type === 'identifier') {
    return scope.listParts.get(expr.name);
  }
  return undefined;
}

function bindLetLimits(lets: readonly IRLetBinding[], scope: WarningScope, ctx: WarningContext): void {
  for (const binding of lets) {
    const limit = knownListLimit(binding.value, scope, ctx);
    const parts = resolveListParts(binding.value, scope, ctx);
    bindName(scope, binding.name, false, limit, parts);
  }
}

function computeBoundedOpLimit(expr: IRBoundedOp, scope: WarningScope, ctx: WarningContext): number | undefined {
  if (expr.op === 'map' || expr.op === 'select') {
    const inputLimit = knownListLimit(expr.list, scope, ctx);
    if (inputLimit === undefined) return expr.limit;
    return Math.min(expr.limit, inputLimit);
  }
  if (expr.op === 'append') {
    const parts = [knownListLimit(expr.list, scope, ctx), knownListLimit(expr.suffix, scope, ctx)];
    const { knownSum, hasUnknown } = sumPartLimits(parts);
    return hasUnknown ? expr.limit : Math.min(expr.limit, knownSum);
  }
  if (expr.op === 'concat') {
    const parts = resolveListParts(expr.list, scope, ctx);
    if (!parts) return expr.limit;
    const { knownSum, hasUnknown } = sumPartLimits(parts);
    return hasUnknown ? expr.limit : Math.min(expr.limit, knownSum);
  }
  if (expr.op === 'flatMap') {
    const inputLimit = knownListLimit(expr.list, scope, ctx);
    const inLimit = inputLimit === undefined ? expr.limit : Math.min(expr.limit, inputLimit);
    if (inLimit === 0) return 0;
    const nested = cloneScope(scope);
    bindName(nested, expr.item, false);
    bindLetLimits(expr.lets, nested, ctx);
    const bodyLimit = knownListLimit(expr.body, nested, ctx);
    if (bodyLimit === undefined) return undefined;
    return Math.min(MAX_LIST_LENGTH, inLimit * bodyLimit);
  }
  if (expr.op === 'fold') {
    const initLimit = knownListLimit(expr.initial, scope, ctx);
    if (initLimit === undefined) return undefined;
    if (knownListLimit(expr.list, scope, ctx) === 0) return initLimit;
    const nested = cloneScope(scope);
    bindName(nested, expr.accumulator, false);
    bindName(nested, expr.item, false);
    bindLetLimits(expr.lets, nested, ctx);
    const bodyLimit = knownListLimit(expr.body, nested, ctx);
    if (bodyLimit === undefined) return undefined;
    return Math.max(initLimit, bodyLimit);
  }
  return undefined;
}

// Returns a sound statically known upper bound on a list expression's length,
// or undefined when no upper bound can be proven from local bindings and limits.
function computeKnownListLimit(expr: IRExpr, scope: WarningScope, ctx: WarningContext): number | undefined {
  switch (expr.type) {
    case 'listLiteral':
      return expr.elements.length;
    case 'identifier':
      return scope.listLimits.get(expr.name);
    case 'ternary': {
      if (expr.condition.type === 'literal' && typeof expr.condition.value === 'boolean') {
        const branch = expr.condition.value ? expr.consequent : expr.alternate;
        return knownListLimit(branch, scope, ctx);
      }
      const cons = knownListLimit(expr.consequent, scope, ctx);
      const alt = knownListLimit(expr.alternate, scope, ctx);
      if (cons === undefined || alt === undefined) return undefined;
      return Math.max(cons, alt);
    }
    case 'functionCall': {
      if (isBuiltinModuleCall(expr, 'when', 2, ctx)) {
        const test = expr.args[0]!;
        if (test.type === 'literal' && test.value === false) return 0;
        return 1;
      }
      if (isBuiltinModuleCall(expr, 'range', 1, ctx)) {
        const count = parseNonNegativeIntLiteral(expr.args[0]!);
        if (count !== undefined && count <= MAX_RANGE_LENGTH) return count;
        return undefined;
      }
      if (isBuiltinModuleCall(expr, 'replaceAt', 3, ctx) || isBuiltinModuleCall(expr, 'sorted', 1, ctx)) {
        return knownListLimit(expr.args[0]!, scope, ctx);
      }
      if (isBuiltinModuleCall(expr, 'chain', 2, ctx)) {
        const left = knownListLimit(expr.args[0]!, scope, ctx);
        const right = knownListLimit(expr.args[1]!, scope, ctx);
        if (left === undefined || right === undefined) return undefined;
        return Math.min(MAX_LIST_LENGTH, left + right);
      }
      return undefined;
    }
    case 'methodCall': {
      if (expr.args.length === 1 && expr.method === 'concat') {
        const left = knownListLimit(expr.object, scope, ctx);
        const right = knownListLimit(expr.args[0]!, scope, ctx);
        if (left === undefined || right === undefined) return undefined;
        return Math.min(MAX_LIST_LENGTH, left + right);
      }
      if (expr.args.length === 1 && expr.method === 'removeAll') {
        return knownListLimit(expr.object, scope, ctx);
      }
      return undefined;
    }
    case 'boundedOp':
      return computeBoundedOpLimit(expr, scope, ctx);
    default:
      return undefined;
  }
}

function knownListLimit(expr: IRExpr, scope: WarningScope, ctx: WarningContext): number | undefined {
  if (scope.limitMemo.has(expr)) return scope.limitMemo.get(expr);
  const result = computeKnownListLimit(expr, scope, ctx);
  scope.limitMemo.set(expr, result);
  return result;
}

function checkJoinLimit(
  op: 'append' | 'concat',
  limit: number,
  parts: PartLimits | undefined,
  loc: SourceLoc | undefined,
  ctx: WarningContext,
): void {
  if (!parts) return;
  const { knownSum, hasUnknown } = sumPartLimits(parts);
  if (limit >= knownSum) return;
  const sumLabel = hasUnknown ? `at least ${knownSum}` : String(knownSum);
  const warning: PolicyWarning = {
    code: 'BOUNDED_LIMIT_TOO_SMALL',
    message: `bounded.${op} limit ${limit} is smaller than the sum of its parts' known limits (${sumLabel}).`,
  };
  if (loc) warning.span = makePolicySpan(loc);
  ctx.warnings.push(warning);
}

function visitLets(lets: readonly IRLetBinding[], scope: WarningScope, ctx: WarningContext): void {
  for (const binding of lets) {
    visitExpr(binding.value, scope, ctx);
    const knownFloat = isKnownFloat(binding.value, scope, ctx);
    const listLimit = knownListLimit(binding.value, scope, ctx);
    const listParts = resolveListParts(binding.value, scope, ctx);
    bindName(scope, binding.name, knownFloat, listLimit, listParts);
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
    if (expr.op === 'append') {
      const parts = [knownListLimit(expr.list, scope, ctx), knownListLimit(expr.suffix, scope, ctx)];
      checkJoinLimit('append', expr.limit, parts, expr.loc, ctx);
      visitExpr(expr.list, scope, ctx);
      visitExpr(expr.suffix, scope, ctx);
      return;
    }
    if (expr.op === 'concat') {
      checkJoinLimit('concat', expr.limit, resolveListParts(expr.list, scope, ctx), expr.loc, ctx);
      visitExpr(expr.list, scope, ctx);
      return;
    }
    visitExpr(expr.list, scope, ctx);
    const nested = cloneScope(scope);
    if (expr.op === 'fold') {
      visitExpr(expr.initial, scope, ctx);
      bindName(nested, expr.accumulator, false);
    }
    bindName(nested, expr.item, false);
    visitLets(expr.lets, nested, ctx);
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
      if (scope.listLimits.has(target) || scope.listParts.has(target)) {
        scope.listLimits.delete(target);
        scope.listParts.delete(target);
        scope.limitMemo.clear();
        loopScope.listLimits.delete(target);
        loopScope.listParts.delete(target);
        loopScope.limitMemo.clear();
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
