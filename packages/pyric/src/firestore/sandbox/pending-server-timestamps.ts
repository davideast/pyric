/**
 * Captures pending `serverTimestamp()` field paths and prior values during a
 * local write echo so `DocumentSnapshot.data(options)` and `.get(path, options)`
 * honor `serverTimestamps: 'none' | 'estimate' | 'previous'` before settlement.
 */
import type { DocumentData } from './local-state.js';
import { translateReadData } from './admin-compat/read-translation.js';
import { isPlainObject } from '../plain-object.js';
import { registeredQueryValue } from './query-value-registry.js';
import { isUnescapedUserMap } from './unescaped-map.js';
import { fieldPathKeySegments, isFieldPathUpdate } from './update-fields.js';

export interface PendingServerTimestampEntry {
  readonly path: readonly string[];
  readonly previous: unknown;
}

const docPendingTimestamps = new WeakMap<object, readonly PendingServerTimestampEntry[]>();
const snapPendingTimestamps = new WeakMap<object, readonly PendingServerTimestampEntry[]>();

export function recordPendingServerTimestamps(
  docData: object | null | undefined,
  entries: readonly PendingServerTimestampEntry[],
): void {
  if (!docData || entries.length === 0) return;
  docPendingTimestamps.set(docData, entries);
}

export function pendingServerTimestampsFor(
  docData: object | null | undefined,
): readonly PendingServerTimestampEntry[] | undefined {
  if (!docData) return undefined;
  return docPendingTimestamps.get(docData);
}

export function recordSnapshotPendingServerTimestamps(
  snapshot: object | null | undefined,
  entries: readonly PendingServerTimestampEntry[] | undefined,
): void {
  if (!snapshot || !entries || entries.length === 0) return;
  snapPendingTimestamps.set(snapshot, entries);
}

export function snapshotPendingServerTimestamps(
  snapshot: object | null | undefined,
): readonly PendingServerTimestampEntry[] | undefined {
  if (!snapshot) return undefined;
  return snapPendingTimestamps.get(snapshot);
}

function isServerTimestampSentinel(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (isUnescapedUserMap(value)) return false;
  if (registeredQueryValue(value) !== undefined) return false;
  return (value as { __type?: unknown }).__type === 'serverTimestamp';
}

function readNestedField(source: Record<string, unknown> | undefined, path: readonly string[]): unknown {
  if (!source) return null;
  let current: unknown = source;
  for (const segment of path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment];
  }
  if (current === undefined) return null;
  return current;
}

function collectSentinelPaths(
  value: unknown,
  prefix: readonly string[],
  out: Array<readonly string[]>,
  seen: WeakSet<object>,
): void {
  if (value === null || value === undefined || typeof value !== 'object') return;
  if (registeredQueryValue(value) !== undefined) return;
  if (isServerTimestampSentinel(value)) {
    if (prefix.length > 0) out.push(prefix);
    return;
  }
  if (!isPlainObject(value)) return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    collectSentinelPaths(child, [...prefix, key], out, seen);
  }
  seen.delete(value);
}

export function capturePendingServerTimestamps(
  operation: { method: string; data?: DocumentData; merge?: unknown },
  priorDoc: DocumentData | null,
): readonly PendingServerTimestampEntry[] {
  const data = operation.data;
  if (!data || operation.method === 'delete') return [];
  const paths: Array<readonly string[]> = [];
  const seen = new WeakSet<object>();
  if (isFieldPathUpdate(operation)) {
    for (const [encodedKey, fieldVal] of Object.entries(data)) {
      const baseSegments = fieldPathKeySegments(encodedKey);
      collectSentinelPaths(fieldVal, baseSegments, paths, seen);
    }
  } else {
    collectSentinelPaths(data, [], paths, seen);
  }
  if (paths.length === 0) return [];
  let filteredPaths = paths;
  if (typeof operation.merge === 'object' && operation.merge !== null && 'mergeFields' in operation.merge) {
    const allowedMasks = (operation.merge as { mergeFields: readonly string[] }).mergeFields.map(fieldPathKeySegments);
    filteredPaths = paths.filter((candidate) =>
      allowedMasks.some((mask) =>
        mask.length <= candidate.length && mask.every((seg, idx) => candidate[idx] === seg),
      ),
    );
  }
  if (filteredPaths.length === 0) return [];
  let translatedPrior: Record<string, unknown> | undefined;
  if (priorDoc !== null) {
    translatedPrior = translateReadData(priorDoc);
  }
  return filteredPaths.map((path) => ({
    path,
    previous: readNestedField(translatedPrior, path),
  }));
}

function collectResolvedLeafPaths(
  value: Record<string, unknown>,
  prefix: readonly string[],
  out: Array<readonly string[]>,
): void {
  const entries = Object.entries(value);
  if (entries.length === 0) {
    if (prefix.length > 0) out.push(prefix);
    return;
  }
  for (const [key, child] of entries) {
    const next = [...prefix, key];
    if (isPlainObject(child)) {
      collectResolvedLeafPaths(child, next, out);
    } else {
      out.push(next);
    }
  }
}

function pathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  const minLen = Math.min(left.length, right.length);
  for (let i = 0; i < minLen; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Advance a document's pending `serverTimestamp()` entries across sequential
 * local mutations (offline overlay or multi-op batch/transaction): keeps
 * untouched pending paths, unwraps chained or enclosing `serverTimestamp()`
 * writes to pre-pending values via previous-mode projection, and clears
 * overwritten or deleted paths.
 */
export function advancePendingServerTimestamps(
  prevEntries: readonly PendingServerTimestampEntry[],
  operation: { method: string; data?: DocumentData; merge?: unknown },
  priorDoc: DocumentData | null,
  resolvedData?: DocumentData,
): readonly PendingServerTimestampEntry[] {
  if (operation.method === 'delete') return [];
  let newEntries = capturePendingServerTimestamps(operation, priorDoc);
  if (newEntries.length > 0 && prevEntries.length > 0 && priorDoc !== null) {
    const projectedPrior = projectPendingServerTimestamps(translateReadData(priorDoc), prevEntries, 'previous');
    newEntries = newEntries.map((entry) => ({
      path: entry.path,
      previous: readNestedField(projectedPrior, entry.path),
    }));
  }
  const isMerge = operation.merge !== undefined && operation.merge !== false;
  if (!isFieldPathUpdate(operation) && !isMerge) {
    return newEntries;
  }
  if (prevEntries.length === 0) return newEntries;
  const writtenPaths: Array<readonly string[]> = [];
  if (isFieldPathUpdate(operation)) {
    for (const encodedKey of Object.keys(operation.data ?? {})) {
      writtenPaths.push(fieldPathKeySegments(encodedKey));
    }
  } else if (typeof operation.merge === 'object' && operation.merge !== null && 'mergeFields' in operation.merge) {
    for (const maskKey of (operation.merge as { mergeFields: readonly string[] }).mergeFields) {
      writtenPaths.push(fieldPathKeySegments(maskKey));
    }
  } else {
    const tree = resolvedData ?? operation.data;
    if (tree !== undefined) collectResolvedLeafPaths(tree, [], writtenPaths);
  }
  const surviving = prevEntries.filter(
    (entry) => !writtenPaths.some((written) => pathsOverlap(entry.path, written)),
  );
  return [...surviving, ...newEntries];
}

function writeClonedField(
  root: Record<string, unknown>,
  path: readonly string[],
  replacement: unknown,
): Record<string, unknown> {
  if (path.length === 0) return root;
  const head = path[0];
  if (head === undefined) return root;
  const clone: Record<string, unknown> = { ...root };
  if (path.length === 1) {
    Object.defineProperty(clone, head, {
      value: replacement,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return clone;
  }
  let existingChild: unknown;
  if (Object.hasOwn(clone, head)) {
    existingChild = clone[head];
  }
  let childRecord: Record<string, unknown> = {};
  if (isPlainObject(existingChild)) {
    childRecord = existingChild;
  }
  const updatedChild = writeClonedField(childRecord, path.slice(1), replacement);
  Object.defineProperty(clone, head, {
    value: updatedChild,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return clone;
}

export function projectPendingServerTimestamps(
  data: DocumentData | undefined,
  entries: readonly PendingServerTimestampEntry[] | undefined,
  mode: 'estimate' | 'previous' | 'none' | undefined,
): DocumentData | undefined {
  if (data === undefined || !entries || entries.length === 0) return data;
  if (mode === 'estimate') return data;
  let projected: Record<string, unknown> = data;
  for (const entry of entries) {
    let replacement: unknown = null;
    if (mode === 'previous') {
      replacement = entry.previous;
    }
    projected = writeClonedField(projected, entry.path, replacement);
  }
  return projected;
}
