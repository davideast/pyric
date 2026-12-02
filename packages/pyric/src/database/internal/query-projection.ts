import { jsonValuesEqual, type JsonValue } from '../sandbox/data-tree.js';
import type { Bound, OrderBy, QuerySpec } from '@pyric/rules/internal/rtdb-runtime';

export type { Bound, LimitKind, OrderBy, QuerySpec } from '@pyric/rules/internal/rtdb-runtime';

export type Priority = string | number | null;

/**
 * Compare two `JsonValue`s under RTDB's documented type-order rules.
 * Locked by the upstream contract (Firebase docs: null < false < true
 * < number < string < object). The sandbox's ordering only needs to
 * match against same-type-or-null/undefined.
 *
 * Returns -1 / 0 / 1.
 */
function compareValues(a: JsonValue, b: JsonValue): number {
  const areEqual = a === b;
  if (areEqual) return 0;
  // null sorts first.
  const isLeftNull = a === null;
  if (isLeftNull) return -1;
  const isRightNull = b === null;
  if (isRightNull) return 1;
  const ta = typeofRank(a);
  const tb = typeofRank(b);
  const haveDifferentTypes = ta !== tb;
  if (haveDifferentTypes) return ta - tb;
  // Same type — value comparison.
  const areNumbers = typeof a === 'number' && typeof b === 'number';
  if (areNumbers) {
    const isLower = a < b;
    if (isLower) return -1;
    const isHigher = a > b;
    return isHigher ? 1 : 0;
  }
  const areBooleans = typeof a === 'boolean' && typeof b === 'boolean';
  if (areBooleans) {
    const isLeftTrue = a === true;
    return isLeftTrue ? 1 : -1;
  }
  const areStrings = typeof a === 'string' && typeof b === 'string';
  if (areStrings) {
    const isLower = a < b;
    if (isLower) return -1;
    const isHigher = a > b;
    return isHigher ? 1 : 0;
  }
  // Objects/arrays are "greater" than primitives, but two object-valued
  // children are ORDER-EQUAL under RTDB's model — the tie is broken by
  // key, NOT by an invented JSON-string ordering (DB-B11; mirrors
  // `ChildrenNode.ts:386-400` where ChildrenNodes compare equal). Return
  // 0 so the caller's key tie-break takes over.
  return 0;
}

function typeofRank(v: JsonValue): number {
  // null = 0; boolean = 1; number = 2; string = 3; object/array = 4.
  const isNull = v === null;
  if (isNull) return 0;
  const isBoolean = typeof v === 'boolean';
  if (isBoolean) return 1;
  const isNumber = typeof v === 'number';
  if (isNumber) return 2;
  const isString = typeof v === 'string';
  if (isString) return 3;
  return 4;
}

/** Used to test for integer-looking strings. Mirrors `INTEGER_REGEXP_`
 *  (`core/util/util.ts:496`). */
const INTEGER_REGEXP = /^-?(0*)\d{1,10}$/;
const INTEGER_32_MIN = -2147483648;
const INTEGER_32_MAX = 2147483647;

/** If the string is a 32-bit integer, return it; else `null`. Mirrors
 *  `tryParseInt` (`core/util/util.ts:511-520`). */
function tryParseInt(str: string): number | null {
  const looksLikeInteger = INTEGER_REGEXP.test(str);
  if (looksLikeInteger) {
    const intVal = Number(str);
    const fitsIntegerKeyRange = intVal >= INTEGER_32_MIN && intVal <= INTEGER_32_MAX;
    if (fitsIntegerKeyRange) {
      return intVal;
    }
  }
  return null;
}

/**
 * Compare two Firebase key names under RTDB's `nameCompare` ordering:
 * integer-looking keys sort FIRST (numerically; ties broken by string
 * length so `"01"` follows `"1"`), then non-integer keys sort
 * lexicographically. Mirrors `nameCompare` (`core/util/util.ts:253-276`).
 *
 * This is RTDB's universal key order — it drives `orderByKey()`, the
 * tie-break for `orderByChild`/`orderByValue`, and the `key` argument of
 * `startAt(value, key)` / `endAt(value, key)` cursors. Plain
 * lexicographic compare (DB-B4) put `"10"` before `"2"`.
 */
export function nameCompare(a: string, b: string): number {
  const areEqual = a === b;
  if (areEqual) return 0;
  const aAsInt = tryParseInt(a);
  const bAsInt = tryParseInt(b);
  const isLeftInteger = aAsInt !== null;
  const isRightInteger = bAsInt !== null;
  if (isLeftInteger) {
    if (isRightInteger) {
      const difference = aAsInt - bAsInt;
      const haveSameInteger = difference === 0;
      return haveSameInteger ? a.length - b.length : difference;
    }
    // Integer keys sort before non-integer keys.
    return -1;
  } else if (isRightInteger) {
    return 1;
  }
  const comesBefore = a < b;
  return comesBefore ? -1 : 1;
}

function childPathSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

/** Normalize slash-padded `orderByChild` paths (e.g. `'/meta/rank/'` -> `'meta/rank'`). */
export function canonicalChildPath(path: string): string {
  return childPathSegments(path).join('/');
}

/**
 * Extract the value the ordering uses to compare a child. For
 * `orderByKey()` it's the key string; for `orderByValue()` the child's
 * raw value; for `orderByChild(path)` the nested field at `path`
 * (which may itself be missing → `null`).
 */
export function extractOrderValue(
  spec: OrderBy | null,
  key: string,
  value: JsonValue,
  priority: Priority = null,
): JsonValue {
  const o = spec ?? { kind: 'priority' as const };
  switch (o.kind) {
    case 'key':
      return key;
    case 'value':
      return value;
    case 'priority':
      return priority;
    case 'child': {
      const hasNoChildren = value === null || typeof value !== 'object' || Array.isArray(value);
      if (hasNoChildren) {
        return null;
      }
      // Path may be a slash-separated dotted path (`'profile/name'`).
      const segs = childPathSegments(o.path);
      let cur: JsonValue = value;
      for (const s of segs) {
        const hasNoDescendant =
          cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, s);
        if (hasNoDescendant) return null;
        cur = (cur as Record<string, JsonValue>)[s] ?? null;
      }
      return cur;
    }
  }
}

/**
 * Whether a child's indexed sort value changed between `before` and `after`
 * under `orderBy`, matching Firebase RTDB's `Index#indexedValueChanged`:
 * `PathIndex` (`orderByChild`) compares via `compareValues` (all non-leaf
 * objects compare equal `0`), `ValueIndex` uses structural equality plus
 * priority, and `PriorityIndex` compares priorities.
 */
export function indexedOrderValueChanged(
  orderBy: OrderBy | null,
  key: string,
  beforeValue: JsonValue,
  beforePriority: Priority,
  afterValue: JsonValue,
  afterPriority: Priority,
): boolean {
  const effective = orderBy ?? ({ kind: 'priority' } as const);
  if (effective.kind === 'key') return false;
  if (effective.kind === 'priority') {
    return beforePriority !== afterPriority;
  }
  const beforeIndexed = extractOrderValue(effective, key, beforeValue, beforePriority);
  const afterIndexed = extractOrderValue(effective, key, afterValue, afterPriority);
  if (effective.kind === 'child') {
    return compareValues(beforeIndexed, afterIndexed) !== 0;
  }
  if (!jsonValuesEqual(beforeIndexed, afterIndexed)) return true;
  return beforePriority !== afterPriority;
}

/** Result row — kept minimal so the snap-builder can render it cheaply. */
export interface QueryRow {
  key: string;
  value: JsonValue;
  priority: Priority;
}

export interface QueryReadResult {
  val: JsonValue;
  rows: QueryRow[];
}

/** True when a stored RTDB value is a non-null scalar leaf rather than a child map. */
export function isScalarLeafValue(value: unknown): value is string | number | boolean {
  return value !== null && value !== undefined && typeof value !== 'object';
}

/** True when the query reads the whole location: no limit and no range. */
export function loadsAllData(spec: QuerySpec): boolean {
  return spec.limit === null && spec.bounds.length === 0;
}

/**
 * Project the value a query snapshot exposes at `path` from the raw stored
 * value, the ordered/filtered `rows` produced by {@link executeQuery}, and the
 * active {@link QuerySpec}.
 *
 * Mirrors Firebase RTDB's `IndexedFilter` vs `RangedFilter`/`LimitedFilter`:
 * an unfiltered query (`loadsAllData(spec) === true`) preserves scalar leaf
 * values (`LeafNode#withIndex` returns `this`), whereas any bound or limit
 * replaces a scalar leaf with an empty snapshot (`null`).
 */
export function projectQueryValue(
  rawValue: JsonValue,
  rows: readonly QueryRow[],
  spec: QuerySpec,
): JsonValue {
  if (rows.length > 0) {
    return Object.fromEntries(rows.map(({ key, value }) => [key, value])) as JsonValue;
  }
  if (loadsAllData(spec) && isScalarLeafValue(rawValue)) {
    return rawValue;
  }
  return null;
}

/**
 * Execute a {@link QuerySpec} at `rawValue` and return both the ordered child
 * `rows` and the projected snapshot `val` (preserving scalar leaves when
 * {@link loadsAllData} is `true`).
 */
export function evaluateQueryRead(
  rawValue: JsonValue,
  spec: QuerySpec,
  priorityForKey: (key: string) => Priority = () => null,
): QueryReadResult {
  const rows = executeQuery(rawValue, spec, priorityForKey);
  const val = projectQueryValue(rawValue, rows, spec);
  return { val, rows };
}

/**
 * Run a {@link QuerySpec} against the data at a path. The caller passes
 * the raw value at the path (a `Record<string, JsonValue>` if it's a
 * collection, anything else → empty result).
 *
 * Returns an ordered, filtered, limited list of rows.
 */
export function executeQuery(
  pathData: JsonValue,
  spec: QuerySpec,
  priorityForKey: (key: string) => Priority = () => null,
): QueryRow[] {
  // Scalar inputs have no child rows. Snapshot callers handle scalar values.
  const hasNoChildren = pathData === null || typeof pathData !== 'object' || Array.isArray(pathData);
  if (hasNoChildren) {
    return [];
  }
  const obj = pathData as Record<string, JsonValue>;
  // Enumerate immediate children only — RTDB's query model is one-level.
  let rows: QueryRow[] = Object.entries(obj).map(([key, value]) => ({
    key,
    value,
    priority: priorityForKey(key),
  }));

  // ─── 1. Order ─────────────────────────────────────────────────────
  const orderingByKey = spec.orderBy?.kind === 'key';
  rows.sort((a, b) => {
    if (orderingByKey) {
      // `orderByKey` compares keys under RTDB's nameCompare directly
      // (numeric-keys-first) — there's no separate tie-break.
      return nameCompare(a.key, b.key);
    }
    const va = extractOrderValue(spec.orderBy, a.key, a.value, a.priority);
    const vb = extractOrderValue(spec.orderBy, b.key, b.value, b.priority);
    const cmp = compareValues(va, vb);
    const haveDifferentOrderValues = cmp !== 0;
    if (haveDifferentOrderValues) return cmp;
    // Tie-break by key under nameCompare (RTDB's documented behavior —
    // orderByChild / orderByValue ties break by key, numeric-first).
    return nameCompare(a.key, b.key);
  });

  // ─── 2. Bounds ────────────────────────────────────────────────────
  for (const b of spec.bounds) {
    rows = rows.filter((row) => boundMatches(b, row, spec.orderBy));
  }

  // ─── 3. Limit ─────────────────────────────────────────────────────
  const limit = spec.limit;
  const hasLimit = limit !== null;
  if (hasLimit) {
    const n = limit.n;
    const takesFirst = limit.kind === 'limitToFirst';
    if (takesFirst) {
      rows = rows.slice(0, n);
    } else {
      const includesAllRows = n >= rows.length;
      if (includesAllRows) return rows;
      rows = rows.slice(rows.length - n);
    }
  }

  return rows;
}

/**
 * Does `row` pass the bound `b` under the active ordering?
 *
 * The bound's `value` is compared against the row's `extractOrderValue`.
 * The optional `key` arg (for `startAt(value, key)`) is a tie-breaker
 * for matching rows whose ordered-value equals `value` — the row passes
 * only if its key is also at-or-past the supplied key.
 */
function boundMatches(b: Bound, row: QueryRow, orderBy: OrderBy | null): boolean {
  const orderingByKey = orderBy?.kind === 'key';
  // Under `orderByKey`, the bound's `value` IS the comparison key and is
  // compared with nameCompare (numeric-first), NOT the value type-order.
  // Under value/child ordering, compare the ordered value, then break
  // ties on the key with nameCompare.
  let cmp: number;
  if (orderingByKey) {
    cmp = nameCompare(row.key, String(b.value));
  } else {
    const orderValue = extractOrderValue(orderBy, row.key, row.value, row.priority);
    cmp = compareValues(orderValue, b.value);
  }
  const keyCmp = (other: string): number => nameCompare(row.key, other);
  const isAfter = cmp > 0;
  const isBefore = cmp < 0;
  const differsFromBound = cmp !== 0;
  switch (b.kind) {
    case 'startAt': {
      if (isAfter) return true;
      if (isBefore) return false;
      // Equal: defer to optional key tie-breaker.
      const boundaryKey = b.key;
      const hasNoBoundaryKey = boundaryKey === undefined;
      return hasNoBoundaryKey || keyCmp(boundaryKey) >= 0;
    }
    case 'startAfter': {
      if (isAfter) return true;
      if (isBefore) return false;
      // Equal: row passes only if key strictly past the tie-breaker.
      const boundaryKey = b.key;
      const hasNoBoundaryKey = boundaryKey === undefined;
      if (hasNoBoundaryKey) return false;
      return keyCmp(boundaryKey) > 0;
    }
    case 'endAt': {
      if (isBefore) return true;
      if (isAfter) return false;
      const boundaryKey = b.key;
      const hasNoBoundaryKey = boundaryKey === undefined;
      return hasNoBoundaryKey || keyCmp(boundaryKey) <= 0;
    }
    case 'endBefore': {
      if (isBefore) return true;
      if (isAfter) return false;
      const boundaryKey = b.key;
      const hasNoBoundaryKey = boundaryKey === undefined;
      if (hasNoBoundaryKey) return false;
      return keyCmp(boundaryKey) < 0;
    }
    case 'equalTo': {
      if (differsFromBound) return false;
      const boundaryKey = b.key;
      const hasNoBoundaryKey = boundaryKey === undefined;
      return hasNoBoundaryKey || keyCmp(boundaryKey) === 0;
    }
  }
}
