import { fieldPathKey } from '../update-fields.js';
import { isPlainObject } from '../value-resolver.js';
import {
  FirestoreCompatError,
  type AggregateField,
  type AggregateQuerySnapshot,
  type AggregateSpec,
  type DocumentData,
} from './types.js';

const MIN_AGGREGATIONS = 1;
const MAX_AGGREGATIONS = 5;

export function assertValidAggregationCount(spec: unknown): asserts spec is AggregateSpec {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new FirestoreCompatError({
      code: 'invalid-argument',
      message: 'StructuredAggregationQuery requires a plain object specification.',
    });
  }
  const aliases = Object.keys(spec);
  if (aliases.length < MIN_AGGREGATIONS) {
    throw new FirestoreCompatError({
      code: 'invalid-argument',
      message: 'StructuredAggregationQuery requires at least 1 aggregation, got 0.',
    });
  }
  if (aliases.length > MAX_AGGREGATIONS) {
    throw new FirestoreCompatError({
      code: 'invalid-argument',
      message: `StructuredAggregationQuery allows a maximum of ${MAX_AGGREGATIONS} aggregations per query, got ${aliases.length}.`,
    });
  }
  for (const alias of aliases) {
    const entry = (spec as Record<string, unknown>)[alias];
    if (entry === null || typeof entry !== 'object') {
      throw new FirestoreCompatError({ code: 'invalid-argument', message: `Invalid aggregation for alias "${alias}".` });
    }
    const kind = (entry as { kind?: unknown }).kind;
    if (kind === 'count') continue;
    if (kind !== 'sum' && kind !== 'average') {
      throw new FirestoreCompatError({ code: 'invalid-argument', message: `Unsupported aggregation kind for alias "${alias}".` });
    }
    const typed = entry as Extract<AggregateField, { kind: 'sum' | 'average' }>;
    const segments = resolveAggregateSegments(typed.field, typed.path);
    if (segments.length === 0 || segments.some((seg) => typeof seg !== 'string' || seg.length === 0)) {
      throw new FirestoreCompatError({ code: 'invalid-argument', message: `Invalid field path for aggregation "${alias}".` });
    }
  }
}

function resolveAggregateSegments(
  fieldPath: string | { _internalPath?: { segments?: readonly string[] } } | undefined,
  pathSegments?: readonly string[],
): readonly string[] {
  if (Array.isArray(pathSegments)) return pathSegments;
  if (typeof fieldPath === 'string') {
    if (fieldPath.includes('.')) return fieldPath.split('.');
    return [fieldPath];
  }
  const segments = fieldPath?._internalPath?.segments;
  return Array.isArray(segments) ? segments : [];
}

/**
 * Distinct field-path keys aggregated by sum/average in `spec` (empty for
 * count-only). Used to scope rows to indexable documents and to drive
 * composite-index requirement checks.
 */
export function aggregateSpecFieldKeys(spec: AggregateSpec): string[] {
  const keys = new Set<string>();
  for (const entry of Object.values(spec)) {
    if (entry !== undefined && (entry.kind === 'sum' || entry.kind === 'average')) {
      keys.add(fieldPathKey(resolveAggregateSegments(entry.field, entry.path)));
    }
  }
  return [...keys];
}

/**
 * Read a (possibly nested or literal-dot) field path from a document for
 * `sum` and `average` aggregations. Descends only through plain map values so
 * `Timestamp`/`GeoPoint`/etc. internals are not treated as nested fields.
 */
function aggregateFieldValue(
  data: DocumentData,
  fieldPath: string | { _internalPath?: { segments?: readonly string[] } },
  pathSegments?: readonly string[],
): unknown {
  const segments = resolveAggregateSegments(fieldPath, pathSegments);
  if (segments.length === 0) return undefined;
  let cursor: unknown = data;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    if (i > 0 && !isPlainObject(cursor)) return undefined;
    if (!Object.hasOwn(cursor, seg)) return undefined;
    cursor = (cursor as DocumentData)[seg];
  }
  return cursor;
}

/**
 * Compute one aggregate over index-scoped query rows. Non-numeric values are
 * skipped for sum/average (while non-finite numbers such as NaN and Infinity
 * propagate per IEEE-754); empty inputs yield `0` for count/sum and `null` for
 * average.
 */
export function computeAggregate(
  field: AggregateField,
  rows: readonly { data: DocumentData }[],
): number | null {
  if (field.kind === 'count') return rows.length;
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    const value = aggregateFieldValue(row.data, field.field, field.path);
    if (typeof value === 'number') {
      sum += value;
      count += 1;
    } else if (typeof value === 'bigint') {
      sum += Number(value);
      count += 1;
    }
  }
  if (field.kind === 'sum') return sum;
  if (count === 0) return null;
  return sum / count;
}

/**
 * Aggregations execute over sparse index entries, so only documents carrying
 * every aggregated sum/average field participate — including for `count()`
 * paired with field aggregations and for multi-field aggregates.
 */
export function executeAggregateSpec(
  spec: AggregateSpec,
  rows: readonly { path: string; data: DocumentData }[],
): AggregateQuerySnapshot {
  const valueFields = Object.values(spec).filter(
    (f): f is Extract<AggregateField, { kind: 'sum' | 'average' }> =>
      f !== undefined && (f.kind === 'sum' || f.kind === 'average'),
  );
  const scopedRows = valueFields.length === 0
    ? rows
    : rows.filter((row) =>
      valueFields.every((field) => aggregateFieldValue(row.data, field.field, field.path) !== undefined),
    );
  const data: Record<string, number | null> = {};
  for (const alias of Object.keys(spec)) {
    const entry = spec[alias];
    if (entry !== undefined) {
      data[alias] = computeAggregate(entry, scopedRows);
    }
  }
  return { data: () => data };
}
