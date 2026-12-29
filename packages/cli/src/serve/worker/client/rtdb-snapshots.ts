/** RTDB snapshot wire shape and Firebase-compatible client hydration. */
import type { RtdbDataSnapshot, RtdbRefHandle } from './handles.js';
import { executeQuery, setOwnProperty, valueChildren } from 'pyric/database/internal';
import { rtdbChild } from './rtdb-references.js';

export interface RtdbWireEntry {
  key: string;
  value?: unknown;
  priority?: string | number | null;
  exportValue?: unknown;
}

export interface RtdbWireSnapshot {
  value?: unknown;
  exists?: boolean;
  key?: string | null;
  priority?: string | number | null;
  exportValue?: unknown;
  entries?: RtdbWireEntry[];
  /** On a listener's first snapshot: the unspecified-index warning the page logs. */
  warning?: string;
}

function hasOwnChildProperty(container: object, segment: string): boolean {
  return Object.prototype.propertyIsEnumerable.call(container, segment);
}

export function valueAt(root: unknown, path: string): unknown {
  let current = root;
  for (const segment of path.split('/').filter(Boolean)) {
    if (current === null || typeof current !== 'object') return null;
    if (!hasOwnChildProperty(current, segment)) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  return current === undefined ? null : current;
}

function exportValueAt(root: unknown, path: string): unknown {
  let current = root;
  for (const segment of path.split('/').filter(Boolean)) {
    if (segment === '.priority' || segment === '.value') return null;
    if (current === null || typeof current !== 'object') return null;
    const record = current as Record<string, unknown>;
    const container = '.value' in record && Object.keys(record).every(
      (key) => key === '.value' || key === '.priority',
    ) ? record['.value'] : current;
    if (container === null || typeof container !== 'object') return null;
    if (!hasOwnChildProperty(container, segment)) return null;
    current = (container as Record<string, unknown>)[segment];
  }
  return current === undefined ? null : current;
}

function priorityFromExport(exported: unknown): string | number | null {
  if (exported === null || typeof exported !== 'object' || Array.isArray(exported)) return null;
  const candidate = (exported as Record<string, unknown>)['.priority'];
  return typeof candidate === 'string' || typeof candidate === 'number' ? candidate : null;
}

function directChildValue(root: unknown, key: string): unknown {
  if (root === null || typeof root !== 'object') return null;
  if (!hasOwnChildProperty(root, key)) return null;
  const child = (root as Record<string, unknown>)[key];
  return child === undefined ? null : child;
}

/**
 * Convert a priority-free SDK value back to RTDB export form by turning arrays
 * (including sparse arrays) into plain string-keyed objects. Returns the input
 * unchanged when a subtree contains no arrays.
 */
export function toExportWithoutPriorities(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const exported: Record<string, unknown> = {};
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) continue;
      const item = value[i];
      if (item === null || item === undefined) continue;
      setOwnProperty(exported, String(i), toExportWithoutPriorities(item));
    }
    return exported;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let exported: Record<string, unknown> | undefined;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const child = record[key];
    const converted = toExportWithoutPriorities(child);
    if (exported !== undefined) {
      setOwnProperty(exported, key, converted);
    } else if (converted !== child) {
      exported = {};
      for (let j = 0; j < i; j += 1) {
        const priorKey = keys[j]!;
        setOwnProperty(exported, priorKey, record[priorKey]);
      }
      setOwnProperty(exported, key, converted);
    }
  }
  return exported ?? value;
}

function derivedEntries(value: unknown, exportValue: unknown): RtdbWireEntry[] {
  const children = valueChildren(value);
  if (children.length === 0) return [];
  const rawChildren = Object.fromEntries(
    children.map((entry) => [entry.key, entry.value]),
  ) as Parameters<typeof executeQuery>[0];
  return executeQuery(
    rawChildren,
    { orderBy: null, bounds: [], limit: null },
    (key) => (exportValue !== undefined ? priorityFromExport(exportValueAt(exportValue, key)) : null),
  ).map((row) => ({
    key: row.key,
    value: row.value,
    priority: row.priority,
    exportValue: exportValue !== undefined ? (exportValueAt(exportValue, row.key) ?? row.value) : undefined,
  }));
}

export function makeRtdbSnapshot(
  refHandle: RtdbRefHandle,
  value: unknown,
  exists?: boolean,
  priority: string | number | null = null,
  entries?: RtdbWireEntry[],
  exportValue?: unknown,
): RtdbDataSnapshot {
  const childValue = (path: string) => valueAt(value, path);
  const size = entries?.length ?? (
    value && typeof value === 'object'
      ? Object.keys(value as Record<string, unknown>).filter((key) => valueAt(value, key) !== null).length
      : 0
  );
  let cachedDefaultExport: unknown;
  let hasCachedDefaultExport = false;
  const resolvedExportValue = (): unknown => {
    if (exportValue !== undefined) return exportValue ?? null;
    if (!hasCachedDefaultExport) {
      cachedDefaultExport = toExportWithoutPriorities(value ?? null);
      hasCachedDefaultExport = true;
    }
    return cachedDefaultExport;
  };
  return {
    key: refHandle.key,
    size,
    priority,
    exists: () => exists ?? (value !== null && value !== undefined),
    val: () => value ?? null,
    child: (path) => {
      const direct = path.split('/').filter(Boolean);
      const entry = direct.length === 1
        ? entries?.find((candidate) => candidate.key === direct[0])
        : undefined;
      const nextExport = entry?.exportValue !== undefined
        ? entry.exportValue
        : exportValue !== undefined
          ? exportValueAt(exportValue, path)
          : undefined;
      return makeRtdbSnapshot(
        rtdbChild(refHandle, path),
        childValue(path),
        undefined,
        entry?.priority ?? priorityFromExport(nextExport),
        undefined,
        nextExport,
      );
    },
    hasChild: (path) => childValue(path) !== null && childValue(path) !== undefined,
    hasChildren: () => size > 0,
    exportVal: resolvedExportValue,
    toJSON: resolvedExportValue,
    forEach: (callback) => {
      // Without the host's ordered entries (a `child()` or iterated
      // snapshot), an array value still has children keyed by index (#1110),
      // ordered by RTDB priority then key from `exportValue`.
      const orderedEntries: RtdbWireEntry[] = entries ?? derivedEntries(value, exportValue);
      for (const entry of orderedEntries) {
        const entryValue = Object.hasOwn(entry, 'value') ? entry.value : directChildValue(value, entry.key);
        const entryExport = entry.exportValue !== undefined
          ? entry.exportValue
          : exportValue !== undefined
            ? exportValueAt(exportValue, entry.key)
            : undefined;
        if (callback(makeRtdbSnapshot(
          rtdbChild(refHandle, entry.key),
          entryValue,
          undefined,
          entry.priority ?? null,
          undefined,
          entryExport,
        )) === true) return true;
      }
      return false;
    },
    ref: refHandle,
  };
}

/**
 * `value` with each `null` array element turned back into a hole. The hosted
 * transport carries JSON, which writes a hole in `val()`'s sparse array as
 * `null`; RTDB never stores a `null` child, so every such `null` was a hole
 * (RT-6, #1371). A structured-clone port keeps holes, and this leaves them.
 */
export function restoreArrayHoles(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const restored: unknown[] = [];
    restored.length = value.length;
    value.forEach((element, index) => {
      if (element !== null) restored[index] = restoreArrayHoles(element);
    });
    return restored;
  }
  const restored: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) setOwnProperty(restored, key, restoreArrayHoles(child));
  return restored;
}

export function hydrateRtdbSnapshot(
  refHandle: RtdbRefHandle,
  wire: unknown,
): RtdbDataSnapshot {
  const payload = wire as RtdbWireSnapshot;
  const rootValue = restoreArrayHoles(payload.value ?? null);
  const entries = payload.entries?.map((entry) => ({
    ...entry,
    value: Object.hasOwn(entry, 'value') ? restoreArrayHoles(entry.value) : directChildValue(rootValue, entry.key),
  }));
  return makeRtdbSnapshot(
    refHandle,
    rootValue,
    payload.exists,
    payload.priority ?? null,
    entries,
    payload.exportValue,
  );
}
