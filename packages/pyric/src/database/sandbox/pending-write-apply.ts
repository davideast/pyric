import type { BackendState } from './backend-state.js';
import { joinPath, pathSegments, setOwnProperty, type JsonValue } from './data-tree.js';
import { errorPrefix, normalizeWrite, writePriority, type InlinePriority } from './normalize.js';
import { validateNestedPriorities, validatePriority } from './priority-state.js';
import type { Priority } from './query.js';
import { resolveSentinels } from './sentinels.js';

function storeOptimisticNestedPriorities(
  state: BackendState,
  basePath: string,
  nested: readonly InlinePriority[],
): void {
  const baseSegs = pathSegments(basePath);
  for (const entry of nested) {
    const childPath = joinPath([...baseSegs, ...entry.segments]);
    let nextPriority: Priority = null;
    if (state.tree.read(childPath) !== null) {
      nextPriority = entry.priority;
    }
    state.priorities.set(childPath, nextPriority);
  }
}

export function applyOptimisticSet(
  state: BackendState,
  path: string,
  value: JsonValue,
  priority: Priority,
  prioritySupplied: boolean,
  now: number,
): string[] {
  const resolvedInput = resolveSentinels(value, now, state.rulesSnapshotAt(path));
  let normPath = path;
  if (path === '/') {
    normPath = '';
  }
  const resolved = normalizeWrite(resolvedInput, normPath, undefined, { dropOwnProto: true });
  const resolvedArgPriority = resolveSentinels(priority, now, state.priorities.get(path)) as Priority;
  validatePriority(resolvedArgPriority);
  let basePrio: Priority = null;
  if (prioritySupplied) {
    basePrio = resolvedArgPriority;
  }
  const written = writePriority(resolvedInput, basePrio);
  validatePriority(written.priority);
  validateNestedPriorities(pathSegments(path), written.nested);
  state.tree.write(path, resolved);
  let effectivePriority: Priority = null;
  if (resolved !== null) {
    effectivePriority = written.priority;
  }
  state.priorities.replace(path, effectivePriority, (p) => state.tree.read(p) !== null);
  storeOptimisticNestedPriorities(state, path, written.nested);
  return [path];
}

export function applyOptimisticUpdate(
  state: BackendState,
  path: string,
  patch: Record<string, JsonValue>,
  now: number,
): string[] {
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    return [];
  }
  const multiPath = keys.some((key) => key.includes('/'));
  const dataExpanded: Record<string, JsonValue> = {};
  const priorityUpdates: Array<{ nodePath: string; priority: Priority }> = [];
  const inlineMap = new Map<string, InlinePriority[]>();
  const changedPaths: string[] = [];

  for (const [key, rawValue] of Object.entries(patch)) {
    const segs = [...pathSegments(path), ...pathSegments(key)];
    const absolute = joinPath(segs);
    if (segs.at(-1) === '.priority') {
      const nodePath = joinPath(segs.slice(0, -1));
      const priorPrio = state.priorities.get(nodePath);
      const resolvedInput = resolveSentinels(rawValue, now, priorPrio);
      const resolved = normalizeWrite(resolvedInput, absolute, errorPrefix('update', 'values'));
      validatePriority(resolved as Priority);
      priorityUpdates.push({ nodePath, priority: resolved as Priority });
      changedPaths.push(nodePath);
      continue;
    }
    const currentVal = state.rulesSnapshotAt(absolute);
    const resolvedInput = resolveSentinels(rawValue, now, currentVal);
    const resolved = normalizeWrite(resolvedInput, absolute, errorPrefix('update', 'values'));
    const written = writePriority(resolvedInput, null);
    validatePriority(written.priority);
    validateNestedPriorities(segs, written.nested);
    const priorities: InlinePriority[] = [];
    if (written.inline) {
      priorities.push({ segments: [], priority: written.priority });
    }
    priorities.push(...written.nested);
    dataExpanded[absolute] = resolved;
    inlineMap.set(absolute, priorities);
    changedPaths.push(absolute);
  }

  if (Object.keys(dataExpanded).length > 0) {
    if (multiPath) {
      state.tree.multiUpdate(dataExpanded);
    } else {
      const shallow: Record<string, JsonValue> = {};
      for (const [absolute, val] of Object.entries(dataExpanded)) {
        const last = pathSegments(absolute).at(-1);
        if (last !== undefined) {
          setOwnProperty(shallow, last, val);
        }
      }
      state.tree.shallowUpdate(path, shallow);
    }
  }
  const hasNode = (p: string): boolean => state.tree.read(p) !== null;
  state.priorities.applyUpdate(
    Object.entries(dataExpanded).map(([writePath, value]) => ({ path: writePath, value })),
    hasNode,
  );
  for (const [entryPath, entries] of inlineMap) {
    const own = entries.find((entry) => entry.segments.length === 0);
    if (own !== undefined) {
      let ownPrio: Priority = null;
      if (hasNode(entryPath)) {
        ownPrio = own.priority;
      }
      state.priorities.set(entryPath, ownPrio);
    }
    storeOptimisticNestedPriorities(
      state,
      entryPath,
      entries.filter((entry) => entry.segments.length > 0),
    );
  }
  for (const item of priorityUpdates) {
    let nextPrio: Priority = null;
    if (hasNode(item.nodePath)) {
      nextPrio = item.priority;
    }
    state.priorities.set(item.nodePath, nextPrio);
  }
  return Array.from(new Set(changedPaths));
}

export function applyOptimisticSetPriority(
  state: BackendState,
  path: string,
  priority: Priority,
  now: number,
): string[] {
  const resolved = resolveSentinels(priority, now, state.priorities.get(path)) as Priority;
  validatePriority(resolved);
  if (state.tree.read(path) === null) {
    return [];
  }
  state.priorities.set(path, resolved);
  return [path];
}
