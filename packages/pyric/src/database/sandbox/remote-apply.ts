/**
 * Quiet remote-apply helpers and tab-sync bridge for Realtime Database.
 *
 * Applies replicated mutations directly onto the local `RtdbBackend` for the
 * target instance without emitting new `operation` / `commit` / `mutation`
 * events (breaking BroadcastChannel echo loops), while running the full
 * `WritePlane.changed` pipeline so `onValue` and `onChild*` listeners fire in
 * Firebase's SyncTree order and remain gated by each listener's read rules.
 */

import type { Sandbox, SandboxCommitEvent } from 'pyric/sandbox';
import { databaseInstanceNamed } from '../../sandbox/internal/instances.js';
import { isEmptyRtdbTree } from '../../sandbox/internal/rtdb-envelope.js';
import { registerRtdbTabSyncBridge } from '../../sandbox/tab-sync/bridges.js';
import type { DatabaseStatePayload, RtdbSyncMutation } from '../../sandbox/tab-sync/protocol.js';
import type { BackendState } from './backend-state.js';
import type { RtdbBackend } from './backend.js';
import type { ChildListeners } from './child-listeners.js';
import { joinPath, pathSegments, type JsonValue } from './data-tree.js';
import { normalizeWrite, writePriority, type InlinePriority } from './normalize.js';
import type { Priority } from '../internal/query-projection.js';
import { validateNestedPriorities, validatePriority } from './priority-state.js';
import type { WritePlane } from './write-plane.js';
import { applyExpandedUpdateToState, storeNestedPriorities } from './write-plane-helpers.js';

export function applyRemoteSetOnState(
  state: BackendState,
  children: ChildListeners,
  writes: WritePlane,
  path: string,
  value: JsonValue,
): void {
  const priors = children.snapshotParents();
  const normPath = path === '/' ? '' : path;
  const resolved = normalizeWrite(value, normPath, undefined, { dropOwnProto: false });
  const written = writePriority(value, null);
  validatePriority(written.priority);
  validateNestedPriorities(pathSegments(path), written.nested);
  state.tree.write(path, resolved);
  state.priorities.replace(
    path,
    resolved === null ? null : written.priority,
    (p) => state.tree.read(p) !== null,
  );
  storeNestedPriorities(state, path, written.nested);
  writes.changed([path], priors);
  state.notifyWrite();
}

export function applyRemoteUpdateOnState(
  state: BackendState,
  children: ChildListeners,
  writes: WritePlane,
  path: string,
  entries: Readonly<Record<string, JsonValue>>,
  multiPath: boolean,
): void {
  const entryList = Object.entries(entries);
  if (entryList.length === 0) return;
  const priors = children.snapshotParents();
  const expanded: Record<string, JsonValue> = {};
  const inline = new Map<string, InlinePriority[]>();

  for (const [absPath, rawValue] of entryList) {
    const segs = pathSegments(absPath);
    if (segs.at(-1) === '.priority') {
      validatePriority(rawValue as Priority);
      expanded[absPath] = rawValue;
      inline.set(absPath, []);
      continue;
    }
    const normPath = absPath === '/' ? '' : absPath;
    const resolved = normalizeWrite(rawValue, normPath, undefined, { dropOwnProto: false });
    const written = writePriority(rawValue, null);
    validatePriority(written.priority);
    validateNestedPriorities(segs, written.nested);
    const priorities: InlinePriority[] = [];
    if (written.inline) priorities.push({ segments: [], priority: written.priority });
    priorities.push(...written.nested);
    expanded[absPath] = resolved;
    inline.set(absPath, priorities);
  }

  const changedPaths = applyExpandedUpdateToState(state, path, expanded, multiPath, inline);
  writes.changed(changedPaths, priors);
  state.notifyWrite();
}

export function applyRemoteSetPriorityOnState(
  state: BackendState,
  children: ChildListeners,
  writes: WritePlane,
  path: string,
  priority: Priority,
): void {
  validatePriority(priority);
  if (state.tree.read(path) === null) return;
  const priors = children.snapshotParents();
  state.priorities.set(path, priority);
  writes.changed([path], priors);
  state.notifyWrite();
}

export interface RtdbRegistryAccess {
  existingRegistry(sandbox: Sandbox): {
    readonly defaultKey: string;
    entries(): IterableIterator<[string, RtdbBackend]>;
  } | undefined;
  getOrCreate(sandbox: Sandbox, instance?: ReturnType<typeof databaseInstanceNamed>): RtdbBackend;
}

function findBackend(
  access: RtdbRegistryAccess,
  sandbox: Sandbox,
  instance: string | undefined,
): RtdbBackend | undefined {
  const registry = access.existingRegistry(sandbox);
  if (registry === undefined) return undefined;
  const targetKey = instance === undefined ? registry.defaultKey : instance;
  for (const [key, backend] of registry.entries()) {
    if (key === targetKey) return backend;
  }
  return undefined;
}

function resolveUpdateAbsolutePaths(event: SandboxCommitEvent, basePath: string): string[] {
  const detail = event.detail;
  if (detail !== undefined && Array.isArray(detail.paths)) {
    return detail.paths.filter((p): p is string => typeof p === 'string');
  }
  if (detail !== undefined && Array.isArray(detail.keys)) {
    const baseSegs = pathSegments(basePath);
    return detail.keys
      .filter((k): k is string => typeof k === 'string')
      .map((key) => joinPath([...baseSegs, ...pathSegments(key)]));
  }
  if (event.data !== null && typeof event.data === 'object' && !Array.isArray(event.data)) {
    const baseSegs = pathSegments(basePath);
    return Object.keys(event.data as Record<string, unknown>).map((key) =>
      joinPath([...baseSegs, ...pathSegments(key)]),
    );
  }
  return [];
}

function buildMutation(
  access: RtdbRegistryAccess,
  sandbox: Sandbox,
  event: SandboxCommitEvent,
): RtdbSyncMutation | null {
  const backend = findBackend(access, sandbox, event.instance);
  const path = event.path ?? '/';

  if (event.method === 'set' || event.method === 'remove' || event.method === 'transaction') {
    const value =
      event.method === 'remove'
        ? null
        : backend !== undefined
          ? backend.readSubtreeWithPriorities(path)
          : ((event.nextState ?? null) as JsonValue);
    return {
      method: event.method,
      path,
      value: structuredClone(value),
      ...(event.groupId !== undefined ? { groupId: event.groupId } : {}),
      ...(event.groupKind !== undefined ? { groupKind: event.groupKind } : {}),
    };
  }

  if (event.method === 'setPriority') {
    return {
      method: 'setPriority',
      path,
      priority: (event.nextState ?? null) as Priority,
    };
  }

  if (event.method === 'update') {
    const absPaths = resolveUpdateAbsolutePaths(event, path);
    const entries: Record<string, unknown> = {};
    for (const absPath of absPaths) {
      const segs = pathSegments(absPath);
      if (segs.at(-1) === '.priority') {
        const nodePath = joinPath(segs.slice(0, -1));
        entries[absPath] = backend !== undefined ? backend.getPriority(nodePath) : null;
      } else {
        entries[absPath] =
          backend !== undefined ? structuredClone(backend.readSubtreeWithPriorities(absPath)) : null;
      }
    }
    if (Object.keys(entries).length === 0) return null;
    return {
      method: 'update',
      path,
      entries,
      multiPath: event.detail?.multiPath === true,
      ...(event.groupId !== undefined ? { groupId: event.groupId } : {}),
      ...(event.groupKind !== undefined ? { groupKind: event.groupKind } : {}),
    };
  }

  return null;
}

function snapshotAllInstances(
  access: RtdbRegistryAccess,
  sandbox: Sandbox,
  includeEmpty = false,
): DatabaseStatePayload | undefined {
  const registry = access.existingRegistry(sandbox);
  if (registry === undefined) return undefined;
  let defaultTree: JsonValue | undefined;
  let hasDefaultBackend = false;
  const instances: Record<string, unknown> = {};
  for (const [key, backend] of registry.entries()) {
    if (key === registry.defaultKey) {
      hasDefaultBackend = true;
      const tree = backend.snapshotState({ includePriorities: true });
      if (!isEmptyRtdbTree(tree)) defaultTree = tree;
      continue;
    }
    if (backend.isDormant()) continue;
    const tree = backend.snapshotState({ includePriorities: true });
    if (!isEmptyRtdbTree(tree)) instances[key] = tree;
  }
  const hasInstances = Object.keys(instances).length > 0;
  if (defaultTree === undefined && !hasInstances) {
    if (!includeEmpty || !hasDefaultBackend) return undefined;
    return { default: null };
  }
  return {
    ...(defaultTree !== undefined ? { default: defaultTree } : includeEmpty ? { default: null } : {}),
    ...(hasInstances ? { instances } : {}),
  };
}

function hydrateAllInstances(
  access: RtdbRegistryAccess,
  sandbox: Sandbox,
  state: DatabaseStatePayload,
  replace = false,
): void {
  const existingDefault = findBackend(access, sandbox, undefined);
  if (state.default !== undefined && !isEmptyRtdbTree(state.default as JsonValue)) {
    const alreadyPopulated =
      existingDefault !== undefined && !isEmptyRtdbTree(existingDefault.snapshotState());
    if (replace || !alreadyPopulated) {
      access.getOrCreate(sandbox).setData({ '/': state.default as JsonValue });
    }
  } else if (replace && existingDefault !== undefined && !isEmptyRtdbTree(existingDefault.snapshotState())) {
    existingDefault.setData({});
  }

  const incomingInstances = state.instances ?? {};
  if (replace) {
    const registry = access.existingRegistry(sandbox);
    if (registry !== undefined) {
      for (const [key, backend] of registry.entries()) {
        if (key === registry.defaultKey) continue;
        if (!Object.hasOwn(incomingInstances, key) && !isEmptyRtdbTree(backend.snapshotState())) {
          backend.setData({});
        }
      }
    }
  }

  for (const [name, tree] of Object.entries(incomingInstances)) {
    if (tree === undefined || isEmptyRtdbTree(tree as JsonValue)) {
      if (replace) {
        const existingNamed = findBackend(access, sandbox, name);
        if (existingNamed !== undefined && !isEmptyRtdbTree(existingNamed.snapshotState())) {
          existingNamed.setData({});
        }
      }
      continue;
    }
    const existingNamed = findBackend(access, sandbox, name);
    const alreadyPopulated =
      existingNamed !== undefined && !isEmptyRtdbTree(existingNamed.snapshotState());
    if (replace || !alreadyPopulated) {
      access.getOrCreate(sandbox, databaseInstanceNamed(name)).setData({ '/': tree as JsonValue });
    }
  }
}

let rtdbBridgeRegistered = false;

export function ensureRtdbTabSyncBridgeRegistered(access: RtdbRegistryAccess): void {
  if (rtdbBridgeRegistered) return;
  rtdbBridgeRegistered = true;
  registerRtdbTabSyncBridge({
    buildMutation: (sandbox, event) => buildMutation(access, sandbox, event),
    applyMutation: (sandbox, instance, mutation) => {
      const backend = access.getOrCreate(
        sandbox,
        instance === undefined ? undefined : databaseInstanceNamed(instance),
      );
      if (mutation.method === 'update') {
        backend.applyRemoteUpdate(
          mutation.path,
          mutation.entries as Record<string, JsonValue>,
          mutation.multiPath,
        );
      } else if (mutation.method === 'setPriority') {
        backend.applyRemoteSetPriority(mutation.path, mutation.priority);
      } else {
        backend.applyRemoteSet(mutation.path, (mutation.value ?? null) as JsonValue);
      }
    },
    readSubtree: (sandbox, instance, path) =>
      findBackend(access, sandbox, instance)?.readSubtreeWithPriorities(path) ?? null,
    getPriority: (sandbox, instance, path) =>
      findBackend(access, sandbox, instance)?.getPriority(path) ?? null,
    snapshotState: (sandbox, includeEmpty) => snapshotAllInstances(access, sandbox, includeEmpty),
    hydrateState: (sandbox, state, replace) => hydrateAllInstances(access, sandbox, state, replace),
  });
}
