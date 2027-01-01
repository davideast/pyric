// Interpreter-side evaluation for `bounded.concat(lists, limit)` and `when(test, x)`.
// Mirrors the emitted standalone runtime in runtime-core.ts and emit-expr.ts.
import type { Expression } from '../grammar/FirestoreAST.js';
import { EvalError, ResourceLimitError } from '../simulator/eval-error.js';
import { isErrorValue, requireBoolean } from '../simulator/evaluator.js';
import type { ExpressionBudget } from '../simulator/expression-budget.js';
import type { IRExpr } from './ir.js';
import { formatBoundedInputLimit } from './runtime-core.js';

const MAX_LIST_LENGTH = 4096;

/**
 * Join a list of lists one level deep, failing closed with a fatal
 * `ResourceLimitError` whenever any list exceeds 4096 items or the combined
 * length of list parts exceeds `limit` (even alongside a recoverable non-list
 * element error).
 */
export function evalBoundedConcat(
  lists: unknown,
  limit: number,
  budget: ExpressionBudget,
): unknown[] {
  if (!Array.isArray(lists)) throw new EvalError('Expected a list');
  if (lists.length > MAX_LIST_LENGTH) throw new ResourceLimitError('List bound exceeded');

  let firstError: EvalError | undefined;
  let total = 0;
  for (let i = 0; i < lists.length; i++) {
    budget.node();
    const part: unknown = lists[i];
    if (isErrorValue(part)) {
      firstError ??= part;
      continue;
    }
    if (!Array.isArray(part)) {
      firstError ??= new EvalError('Expected a list');
      continue;
    }
    if (part.length > MAX_LIST_LENGTH) throw new ResourceLimitError('List bound exceeded');
    total += part.length;
  }

  if (total > limit) {
    throw new ResourceLimitError(formatBoundedInputLimit('concat', total, limit));
  }
  if (firstError) throw firstError;

  for (let i = 0; i < total; i++) budget.node();
  const out: unknown[] = [];
  for (let i = 0; i < lists.length; i++) {
    const part = lists[i] as readonly unknown[];
    for (let j = 0; j < part.length; j++) {
      out.push(part[j]);
    }
  }
  return out;
}

/** Evaluate `when(test, x)` with the same short-circuit semantics as `test ? [x] : []`. */
export function evalWhen(
  testExpr: IRExpr,
  valueExpr: IRExpr,
  evalExpr: (expr: IRExpr) => unknown,
  budget: ExpressionBudget,
): unknown[] {
  budget.node();
  const cond = requireBoolean(evalExpr(testExpr), testExpr as Expression);
  if (!cond) return [];
  const value = evalExpr(valueExpr);
  if (isErrorValue(value)) throw value;
  return [value];
}
