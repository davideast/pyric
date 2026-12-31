// Interpreter-side record literal ordering and partial record updates (`with(record, updates)`).
// Tracks written key order in a policy-local WeakMap so simulator/map-keys.ts stays untouched.
import type { Expression } from '../grammar/FirestoreAST.js';
import { EvalError, ResourceLimitError } from '../simulator/eval-error.js';
import { evaluate, isErrorValue } from '../simulator/evaluator.js';
import type { ExpressionBudget } from '../simulator/expression-budget.js';
import { mapLiteral } from '../simulator/map-keys.js';
import { isRulesMap } from '../simulator/rules-type.js';
import type { TraceRecorder } from '../simulator/trace-recorder.js';
import { isForbiddenKey } from './emit-analyze.js';
import { formatMissingOwnData, formatUnknownRecordField } from './runtime-core.js';

const MAX_RECORD_KEYS = 4096;
const MAX_KEY_LENGTH = 4096;

const recordKeyOrder = new WeakMap<object, readonly string[]>();

interface MapLiteralEvalContext {
  expressionBudget: ExpressionBudget;
  trace?: TraceRecorder;
  readValue?: (expr: Expression, value: unknown) => unknown;
}

function checkRecordKey(key: string): void {
  if (key.length > MAX_KEY_LENGTH) throw new ResourceLimitError('String bound exceeded');
  if (isForbiddenKey(key)) throw new EvalError('Missing own data value: forbidden key ' + key);
}

function readOwnDataValue(desc: PropertyDescriptor | undefined, key: string): unknown {
  if (!desc || !Object.hasOwn(desc, 'value')) {
    throw new EvalError(formatMissingOwnData(key));
  }
  if (isErrorValue(desc.value)) throw desc.value;
  return desc.value;
}

function pickUpdatedValue(
  record: Record<string, unknown>,
  updates: Record<string, unknown>,
  key: string,
): unknown {
  checkRecordKey(key);
  const updateDesc = Object.getOwnPropertyDescriptor(updates, key);
  if (updateDesc && updateDesc.enumerable) {
    return readOwnDataValue(updateDesc, key);
  }
  return readOwnDataValue(Object.getOwnPropertyDescriptor(record, key), key);
}

/** Evaluate a policy IR map literal from pre-evaluated `[...keys, ...values]` and record its written key order. */
export function evalIRMapLiteral(
  vals: readonly unknown[],
  half: number,
  ctx: MapLiteralEvalContext,
): unknown {
  const tempScope: Record<string, unknown> = Object.create(null);
  const entries: { key: Expression; value: Expression }[] = [];
  const seen = new Set<string>();
  const order: string[] = [];
  for (let i = 0; i < half; i++) {
    const k = vals[i];
    if (typeof k !== 'string') throw new EvalError('Map keys must be strings');
    if (isForbiddenKey(k)) throw new EvalError('Missing own data value: forbidden key ' + k);
    if (!seen.has(k)) {
      seen.add(k);
      order.push(k);
    }
    const vn = '__v' + i;
    tempScope[vn] = vals[half + i];
    entries.push({
      key: { type: 'literal', value: k, raw: JSON.stringify(k) },
      value: { type: 'identifier', name: vn },
    });
  }
  const result = evaluate({ type: 'mapLiteral', entries }, ctx, tempScope);
  if (result !== null && typeof result === 'object') {
    recordKeyOrder.set(result, order);
  }
  return result;
}

/**
 * Return a shallow copy of `record` with the existing own enumerable fields in `updates` replaced,
 * preserving `record`'s key order (including written order for map literals with integer-like keys).
 */
export function applyRecordUpdate(
  record: unknown,
  updates: unknown,
  budget: ExpressionBudget,
): Record<string, unknown> {
  if (!isRulesMap(record) || !isRulesMap(updates)) {
    throw new EvalError('Expected two records');
  }
  const saved = recordKeyOrder.get(record);
  const keys = saved ?? Object.keys(record);
  const updateKeys = recordKeyOrder.get(updates) ?? Object.keys(updates);
  if (keys.length > MAX_RECORD_KEYS || updateKeys.length > MAX_RECORD_KEYS) {
    throw new ResourceLimitError('Record size bound exceeded');
  }
  const total = keys.length + updateKeys.length;
  for (let i = 0; i < total; i++) budget.node();

  for (const key of updateKeys) {
    checkRecordKey(key);
    const recDesc = Object.getOwnPropertyDescriptor(record, key);
    if (!recDesc || !recDesc.enumerable) {
      throw new EvalError(formatUnknownRecordField(key));
    }
    if (!Object.hasOwn(recDesc, 'value')) {
      throw new EvalError(formatMissingOwnData(key));
    }
    readOwnDataValue(Object.getOwnPropertyDescriptor(updates, key), key);
  }

  if (saved !== undefined) {
    const entries: [string, unknown][] = [];
    for (const key of keys) {
      entries.push([key, pickUpdatedValue(record, updates, key)]);
    }
    const out = mapLiteral(entries);
    recordKeyOrder.set(out, saved);
    return out;
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    Object.defineProperty(out, key, {
      value: pickUpdatedValue(record, updates, key),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}
