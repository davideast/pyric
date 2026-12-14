/**
 * RTDB write-boundary normalization -- the `nodeFromJSON`-equivalent.
 *
 * Production `firebase/database` runs every write through two upstream
 * stages before it lands in storage:
 *
 *   1. **Validation** (`core/util/validation.ts` `validateFirebaseData`):
 *      rejects `undefined` payloads, functions, non-finite numbers, and
 *      invalid keys (any key containing `.`, `#`, `$`, `/`, `[`, `]`, or
 *      a control char; empty-string keys). A data object silently
 *      un-writable to prod is a parity bug -- we reject it here too.
 *
 *   2. **Normalization** (`core/snap/nodeFromJSON.ts` +
 *      `ChildrenNode.val`): collapses the JSON into RTDB's snapshot
 *      model, where:
 *        - Arrays are modeled as integer-keyed objects (`['a','b']` ->
 *          `{ '0':'a', '1':'b' }`); sparse slots (holes / `undefined` /
 *          `null` elements) are dropped (upstream `each` skips them).
 *        - `null` children and empty objects are pruned -- "empty nodes
 *          don't exist". An object that prunes to nothing becomes `null`
 *          (a delete).
 *
 * This module is the single boundary that closes DB-B1 (validation),
 * DB-B2 (array/integer-keyed-object coercion), and DB-B3 (null/empty
 * pruning). The backend calls {@link normalizeWrite} on the resolved
 * (post-sentinel) value before handing it to {@link DataTree}.
 *
 * Read-side array coercion (the inverse -- integer-keyed objects render
 * back as arrays on `val()`) lives in {@link coerceArrays} and
 * {@link asSdkArray}, mirroring
 * `ChildrenNode.val()`'s `allIntegerKeys && maxKey < 2 * numKeys` rule.
 */
import {
  errorPrefix,
  inlinePriorities as rulesInlinePriorities,
  isInvalidJSONNumber,
  SDK_VERSION as RULES_SDK_VERSION,
  validateData as validateFirebaseData,
  writePriority as rulesWritePriority,
  type InlinePriority,
} from '@pyric/rules/internal/rtdb-runtime';
import { SDK_VERSION } from '../../app/diagnostics.js';
import { validateUpdatePaths } from '../writable-path.js';
import { pathSegments, setOwnProperty, type JsonValue } from './data-tree.js';

export type { InlinePriority } from '@pyric/rules/internal/rtdb-runtime';
export { errorPrefix } from '@pyric/rules/internal/rtdb-runtime';

const RULES_SDK_VERSION_STRING: string = RULES_SDK_VERSION;
const RULES_ASSERT_PREFIX = `Firebase Database (${RULES_SDK_VERSION}) INTERNAL ASSERT FAILED:`;
const PYRIC_ASSERT_PREFIX = `Firebase Database (${SDK_VERSION}) INTERNAL ASSERT FAILED:`;

function rewriteRulesSdkVersion(error: unknown): never {
  if (
    RULES_SDK_VERSION_STRING !== SDK_VERSION
    && error instanceof Error
    && error.message.startsWith(RULES_ASSERT_PREFIX)
  ) {
    error.message = `${PYRIC_ASSERT_PREFIX}${error.message.slice(RULES_ASSERT_PREFIX.length)}`;
  }
  throw error;
}

/**
 * Wrapper around `@pyric/rules`'s `inlinePriorities` that keeps the SDK version
 * in thrown RTDB assertion messages aligned with `pyric`'s `SDK_VERSION` when
 * `@pyric/rules` is pinned to an earlier release.
 */
export function inlinePriorities(value: unknown): InlinePriority[] {
  try {
    return rulesInlinePriorities(value);
  } catch (error) {
    rewriteRulesSdkVersion(error);
  }
}

/**
 * Wrapper around `@pyric/rules`'s `writePriority` that rewrites any
 * `inlinePriorities` assertion prefix to match `pyric`'s `SDK_VERSION`.
 */
export function writePriority(
  value: unknown,
  argument: string | number | null,
): ReturnType<typeof rulesWritePriority> {
  try {
    return rulesWritePriority(value, argument);
  } catch (error) {
    rewriteRulesSdkVersion(error);
  }
}

export interface NormalizeNodeOptions {
  /**
   * Drop own `__proto__` object keys during normalization. Client PUT-based
   * writes (`set`, `setWithPriority`, `push`, `runTransaction`,
   * `onDisconnect.set`) serialize through `@firebase/database`'s
   * `ChildrenNode.val()`, which drops own `__proto__` keys inside object
   * payloads before reaching the server (observation r52 case 3). MERGE-based
   * writes (`update`, `onDisconnect.update`), snapshots, and admin seeds keep
   * them intact.
   */
  readonly dropOwnProto?: boolean;
}

/**
 * Own-property-safe RTDB node normalization: arrays become integer-keyed
 * objects, `-0` normalizes to `0`, `.value` wrappers unwrap, `.priority`
 * strips out, and `null`/empty subtrees prune away. Uses `setOwnProperty` so
 * an own `__proto__` key is preserved without mutating `Object.prototype`
 * unless `options.dropOwnProto` is `true`.
 */
export function normalizeNode(value: unknown, options?: NormalizeNodeOptions): JsonValue {
  if (value === null || value === undefined) return null;
  if (value === 0) return 0;
  if (typeof value !== 'object') return value as JsonValue;

  if (Array.isArray(value)) {
    const out: Record<string, JsonValue> = {};
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) continue;
      const child = normalizeNode(value[i], options);
      if (child === null) continue;
      out[String(i)] = child;
    }
    return Object.keys(out).length === 0 ? null : out;
  }

  if (Object.hasOwn(value as object, '.value')) {
    return normalizeNode((value as Record<string, unknown>)['.value'], options);
  }
  const dropOwnProto = options?.dropOwnProto === true;
  const out: Record<string, JsonValue> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === '.priority') continue;
    if (dropOwnProto && key === '__proto__') continue;
    if (key === '.sv') {
      setOwnProperty(out, key, child as JsonValue);
      continue;
    }
    const normalized = normalizeNode(child, options);
    if (normalized === null) continue;
    setOwnProperty(out, key, normalized);
  }
  return Object.keys(out).length === 0 ? null : out;
}

function withOwnPriority(node: unknown, priority: string | number): unknown {
  if (typeof node === 'object' && node !== null && !Array.isArray(node)) {
    return { ...node, '.priority': priority };
  }
  return { '.value': node, '.priority': priority };
}

/**
 * Own-property-safe variant of `withPriorities`: attaches non-null `.priority`
 * metadata onto surviving nodes using `Object.hasOwn` and `setOwnProperty` so
 * paths containing `__proto__`, `prototype`, or `constructor` stay intact.
 */
export function withPriorities(value: JsonValue, entries: readonly InlinePriority[]): JsonValue {
  const present = entries.filter((entry) => entry.priority !== null);
  if (present.length === 0 || value === null) return value;
  let root: unknown = structuredClone(value);
  for (const { segments, priority } of present) {
    if (segments.length === 0) {
      root = withOwnPriority(root, priority!);
      continue;
    }
    let parent: unknown = root;
    for (const segment of segments.slice(0, -1)) {
      const isNode =
        typeof parent === 'object'
        && parent !== null
        && !Array.isArray(parent)
        && !Object.hasOwn(parent, '.value')
        && Object.hasOwn(parent, segment);
      parent = isNode ? (parent as Record<string, unknown>)[segment] : undefined;
    }
    const last = segments[segments.length - 1]!;
    if (typeof parent !== 'object' || parent === null || !Object.hasOwn(parent, last)) continue;
    const container = parent as Record<string, unknown>;
    if (container[last] === null) continue;
    setOwnProperty(container, last, withOwnPriority(container[last], priority!));
  }
  return root as JsonValue;
}

/**
 * Matches `@firebase/util`'s `assertionError` prefix (`CONSTANTS.SDK_VERSION`
 * in modular `firebase` / `firebase-admin` is `'${JSCORE_VERSION}'`).
 */
const ASSERT_FAILED_PREFIX = 'Firebase Database (${JSCORE_VERSION}) INTERNAL ASSERT FAILED: ';
const INVALID_TRANSACTION_PRIORITY_ERROR =
  `${ASSERT_FAILED_PREFIX}Invalid priority returned by transaction. Priority must be a valid string, finite number, server value, or null.`;

interface WriteValidationOptions {
  readonly checkServerValues?: boolean;
  readonly checkInlinePriorities?: boolean;
}

function assertValidServerValueObject(container: Record<string, unknown>): void {
  const op = container['.sv'];
  if (typeof op === 'string') {
    if (op !== 'timestamp') {
      throw new Error(`${ASSERT_FAILED_PREFIX}Unexpected server value: ${op}`);
    }
    return;
  }
  if (typeof op === 'object') {
    if (op === null) {
      (op as unknown as { hasOwnProperty: (key: string) => boolean }).hasOwnProperty('increment');
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(op, 'increment')) {
      throw new Error(`${ASSERT_FAILED_PREFIX}Unexpected server value: ${JSON.stringify(op, null, 2)}`);
    }
    const delta = (op as Record<string, unknown>).increment;
    if (typeof delta !== 'number') {
      throw new Error(`${ASSERT_FAILED_PREFIX}Unexpected increment value: ${String(delta)}`);
    }
    return;
  }
  throw new Error(`${ASSERT_FAILED_PREFIX}Unexpected server value: ${JSON.stringify(container, null, 2)}`);
}

/**
 * Validate every `{ '.sv': ... }` server-value marker in `value`, matching
 * `@firebase/database`'s `resolveDeferredLeafValue` (`ServerValues.ts`).
 */
function assertValidServerValues(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (i in value) assertValidServerValues(value[i]);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, '.sv')) {
    assertValidServerValueObject(record);
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === '.sv') continue;
    assertValidServerValues(child);
  }
}

function assertValidInlinePriorities(value: unknown, skipRoot = false): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (i in value) assertValidInlinePriorities(value[i], false);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  if (!skipRoot && Object.hasOwn(record, '.priority')) {
    const prio = record['.priority'];
    if (!isValidPriority(prio)) {
      throw new Error(`${ASSERT_FAILED_PREFIX}Invalid priority type found: ${typeof prio}`);
    }
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === '.priority' || key === '.sv') continue;
    assertValidInlinePriorities(child, false);
  }
}

function validateWriteWithPrefix(
  value: unknown,
  path: string,
  prefix: string,
  options?: WriteValidationOptions,
): void {
  validateFirebaseData(value, pathSegments(path), prefix);
  if (options?.checkInlinePriorities === true) {
    assertValidInlinePriorities(value, false);
  }
  if (options?.checkServerValues === true) {
    assertValidServerValues(value);
  }
}

/**
 * Validate `value` against RTDB's SDK write rules (`validateFirebaseData`),
 * naming `fnName` (`set`, `update`, `push`, etc.) in any thrown error.
 */
export function validateWriteFor(
  fnName: string,
  value: unknown,
  path: string,
  options?: WriteValidationOptions,
): void {
  const argName = fnName === 'update' || fnName.endsWith('.update') ? 'values' : 'value';
  validateWriteWithPrefix(value, path, errorPrefix(fnName, argName), options);
}

export function validateWrite(
  value: unknown,
  path: string,
  prefix?: string,
  options?: WriteValidationOptions,
): void {
  if (prefix === undefined) {
    validateWriteFor('set', value, path, options);
    return;
  }
  validateWriteWithPrefix(value, path, prefix, options);
}

/** The start of the SDK's error for a refused transaction result. */
export const TRANSACTION_ERROR_PREFIX = 'transaction failed: Data returned ';

const PRIORITY_RULE = 'must be a valid Firebase priority (a string, finite number, server value, or null).';

/** Whether the SDK accepts `value` as a priority: null, a string, a finite
 *  number, or a server value (`isValidPriority`). */
function isValidPriority(value: unknown): boolean {
  if (value === null || typeof value === 'string') return true;
  if (typeof value === 'number') return !isInvalidJSONNumber(value);
  return typeof value === 'object' && Object.hasOwn(value, '.sv');
}

export function validatePriorityArg(
  fnName: string,
  priority: unknown,
  options?: Pick<WriteValidationOptions, 'checkServerValues'>,
): void {
  const prefix = errorPrefix(fnName, 'priority');
  if (isInvalidJSONNumber(priority)) {
    throw new Error(`${prefix}is ${String(priority)}, but ${PRIORITY_RULE}`);
  }
  if (!isValidPriority(priority)) {
    throw new Error(`${prefix}${PRIORITY_RULE}`);
  }
  if (options?.checkServerValues === true) {
    assertValidServerValues(priority);
  }
}

export function validateTransactionCandidate(proposed: unknown, path: string): void {
  let normPath = path;
  if (path === '/') {
    normPath = '';
  }
  validateWrite(proposed, normPath, TRANSACTION_ERROR_PREFIX, {
    checkInlinePriorities: false,
    checkServerValues: false,
  });
  if (
    typeof proposed === 'object'
    && proposed !== null
    && !Array.isArray(proposed)
    && Object.hasOwn(proposed, '.priority')
  ) {
    const ownPrio = (proposed as Record<string, unknown>)['.priority'];
    if (!isValidPriority(ownPrio)) {
      throw new Error(INVALID_TRANSACTION_PRIORITY_ERROR);
    }
  }
  assertValidInlinePriorities(proposed, true);
  assertValidServerValues(proposed);
}

/**
 * Validate `update()` values as the SDK does before sending them
 * (`validateFirebaseMergeDataArg`): an object, each value valid at its path,
 * a valid priority under each key ending in `.priority`, then valid and
 * non-overlapping keys, followed by inline-priority and server-value checks.
 */
export function validateUpdate(
  values: unknown,
  path: string,
  fnName = 'update',
  options?: WriteValidationOptions,
): Record<string, unknown> {
  const prefix = errorPrefix(fnName, 'values');
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error(`${prefix} must be an object containing the children to replace.`);
  }
  const patch = values as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    const keySegments = pathSegments(key);
    validateFirebaseData(value, [...pathSegments(path), ...keySegments], prefix);
    const isPriorityKey = keySegments[keySegments.length - 1] === '.priority';
    if (isPriorityKey && !isValidPriority(value)) {
      throw new Error(
        `${prefix}contains an invalid value for '/${keySegments.join('/')}', which ${PRIORITY_RULE}`,
      );
    }
  }
  validateUpdatePaths(patch, pathSegments, fnName);
  if (options?.checkInlinePriorities === true) {
    for (const [key, value] of Object.entries(patch)) {
      const keySegments = pathSegments(key);
      if (keySegments[keySegments.length - 1] === '.priority') continue;
      assertValidInlinePriorities(value, false);
    }
  }
  if (options?.checkServerValues === true) {
    for (const value of Object.values(patch)) {
      assertValidServerValues(value);
    }
  }
  return patch;
}

/**
 * Validate then normalize a resolved write value into RTDB's storage
 * shape. Returns the storable `JsonValue` (or `null` if the value prunes
 * to nothing -- i.e. it's a delete). Mirrors `nodeFromJSON` collapse:
 *
 *   - arrays -> integer-keyed objects, holes / null / undefined elements
 *     dropped;
 *   - `null` children dropped;
 *   - empty objects (after pruning) -> `null`.
 *
 * Leaf primitives (string / number / boolean) pass through unchanged --
 * including at the root (DB-B13: `set(ref(db), 'hello')` is legal).
 */
export function normalizeWrite(
  value: unknown,
  pathPrefix: string,
  prefix = errorPrefix('set', 'value'),
  options?: NormalizeNodeOptions,
): JsonValue {
  validateWrite(value, pathPrefix, prefix);
  return normalizeNode(value, options);
}

/**
 * Read-side array coercion. RTDB renders an integer-keyed object back as
 * an array on `DataSnapshot.val()` when all keys are non-negative
 * integers and the max key is `< 2 * numKeys` (a density heuristic that
 * avoids materializing a giant sparse array). Mirrors `ChildrenNode.val`
 * (`ChildrenNode.ts:196-230`). Recurses into children.
 *
 * Only the indexes that hold a value are assigned, so a missing index is
 * an array hole, not `null`: upstream copies `array[key] = obj[key]` for
 * the present keys only (RT-6, #1371).
 */
export function coerceArrays(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    // Already an array (shouldn't occur in stored data, but be defensive).
    return value.map((v) => coerceArrays(v));
  }
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(value as Record<string, JsonValue>)) {
    setOwnProperty(out, k, coerceArrays(v));
  }
  return asSdkArray(out) ?? out;
}

const INTEGER_KEY = /^(0|[1-9]\d*)$/;

/**
 * `children` as the array `val()` renders, or `null` when the SDK keeps
 * them an object: some key is not an integer, or the largest is not below
 * twice the key count. Children are copied as they are, without recursing.
 */
export function asSdkArray(children: Record<string, JsonValue>): JsonValue[] | null {
  const keys = Object.keys(children);
  if (keys.length === 0) return null;
  let maxKey = 0;
  for (const key of keys) {
    if (!INTEGER_KEY.test(key)) return null;
    maxKey = Math.max(maxKey, Number(key));
  }
  if (maxKey >= 2 * keys.length) return null;
  const array: JsonValue[] = [];
  for (const key of keys) array[Number(key)] = children[key];
  return array;
}
