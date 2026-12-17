/**
 * Realtime Database tab-sync adapter — forwards committed RTDB mutations
 * (`set`, `update`, `remove`, `push`, `runTransaction`, `setWithPriority`,
 * `setPriority`) per named instance with hierarchical Lamport LWW convergence
 * across overlapping parent/child paths, and carries every active RTDB
 * instance tree in seed-aware late-join `state` replies.
 */

import type { SandboxCommitEvent } from '../types/events.js';
import type { LocalSandbox } from '../types/service.js';
import { getRtdbTabSyncBridge } from './bridges.js';
import {
  compareStamps,
  normalizeRtdbPath,
  rtdbStampKey,
  type TabSyncClock,
} from './clock.js';
import type {
  DatabaseStatePayload,
  RtdbCommitMessage,
  TabSyncGuard,
  WriteStamp,
} from './protocol.js';
import { overlayRtdbDescendants } from './rtdb-merge.js';

export interface RtdbTabSyncAdapter {
  hasLocalData(): boolean;
  stampInitialState(
    preAttachTargets: ReadonlyArray<{ readonly instance?: string; readonly path: string }>,
    initialLiveStamp?: WriteStamp,
  ): void;
  stampSeededTrees(): void;
  handleLocalCommit(event: SandboxCommitEvent): void;
  applyRemoteCommit(message: RtdbCommitMessage): void;
  captureState(includeEmpty?: boolean): DatabaseStatePayload | undefined;
  hydrateState(state: DatabaseStatePayload | undefined, replace: boolean): void;
}

function isPriorityLeafPath(path: string): boolean {
  const norm = normalizeRtdbPath(path);
  return norm === '/.priority' || norm.endsWith('/.priority');
}

function parentOfPriorityLeaf(path: string): string {
  const norm = normalizeRtdbPath(path);
  if (norm === '/.priority') return '/';
  return norm.slice(0, -'/.priority'.length) || '/';
}

export function createRtdbTabSyncAdapter(
  sandbox: LocalSandbox,
  originId: string,
  guard: TabSyncGuard,
  clock: TabSyncClock,
  markLiveMutation: () => void,
  post: (msg: RtdbCommitMessage) => void,
): RtdbTabSyncAdapter {
  const stampSeededTrees = (): void => {
    const bridge = getRtdbTabSyncBridge();
    if (bridge === undefined) return;
    const state = bridge.snapshotState(sandbox, false);
    if (state === undefined) return;
    if (state.default !== undefined) {
      clock.recordSeedIfMissing(rtdbStampKey(undefined, '/'));
    }
    for (const name of Object.keys(state.instances ?? {})) {
      clock.recordSeedIfMissing(rtdbStampKey(name, '/'));
    }
  };

  return {
    hasLocalData(): boolean {
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return false;
      return bridge.snapshotState(sandbox, false) !== undefined;
    },

    stampInitialState(
      preAttachTargets: ReadonlyArray<{ readonly instance?: string; readonly path: string }>,
      initialLiveStamp?: WriteStamp,
    ): void {
      if (initialLiveStamp !== undefined) {
        for (const target of preAttachTargets) {
          clock.recordRtdbWrite(target.instance, target.path, initialLiveStamp);
        }
      }
      stampSeededTrees();
    },

    stampSeededTrees,

    handleLocalCommit(event: SandboxCommitEvent): void {
      if (event.service !== 'rtdb' || guard.isApplying()) return;
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return;
      const mutation = bridge.buildMutation(sandbox, event);
      if (mutation === null) return;

      markLiveMutation();
      const stamp = clock.next();
      if (mutation.method === 'setPriority') {
        clock.recordRtdbPriorityWrite(event.instance, mutation.path, stamp);
      } else if (mutation.method === 'update') {
        for (const absPath of Object.keys(mutation.entries)) {
          if (isPriorityLeafPath(absPath)) {
            clock.recordRtdbPriorityWrite(event.instance, parentOfPriorityLeaf(absPath), stamp);
          } else {
            clock.recordRtdbWrite(event.instance, absPath, stamp);
          }
        }
      } else {
        clock.recordRtdbWrite(event.instance, mutation.path, stamp);
      }

      const message: RtdbCommitMessage = {
        kind: 'rtdb-commit',
        origin: originId,
        stamp,
        ...(event.instance !== undefined ? { instance: event.instance } : {}),
        mutation,
      };
      post(message);
    },

    applyRemoteCommit(message: RtdbCommitMessage): void {
      // Advance Lamport clock BEFORE checking LWW acceptance.
      const stamp = clock.resolveIncoming(message.stamp, message.origin);
      if (!message.mutation || typeof message.mutation !== 'object') return;
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return;

      const { instance, mutation } = message;

      if (mutation.method === 'setPriority') {
        const effective = clock.effectiveRtdbPriorityStamp(instance, mutation.path);
        if (effective !== undefined && compareStamps(stamp, effective) <= 0) return;
        clock.recordRtdbPriorityWrite(instance, mutation.path, stamp);
        if (stamp.lamport > 0) markLiveMutation();
        guard.run(() => {
          bridge.applyMutation(sandbox, instance, mutation);
        });
        return;
      }

      if (mutation.method === 'update') {
        const winningEntries: Record<string, unknown> = {};
        const winningDataPaths: string[] = [];
        const winningPriorityPaths: string[] = [];
        const preservedPriorities: Array<{ path: string; priority: string | number | null }> = [];

        for (const [absPath, rawValue] of Object.entries(mutation.entries)) {
          if (isPriorityLeafPath(absPath)) {
            const nodePath = parentOfPriorityLeaf(absPath);
            const eff = clock.effectiveRtdbPriorityStamp(instance, nodePath);
            if (eff !== undefined && compareStamps(stamp, eff) <= 0) continue;
            winningEntries[absPath] = rawValue;
            winningPriorityPaths.push(nodePath);
            continue;
          }
          const eff = clock.effectiveRtdbStamp(instance, absPath);
          if (eff !== undefined && compareStamps(stamp, eff) <= 0) continue;
          const newerDescs = clock.findNewerRtdbDescendants(instance, absPath, stamp);
          const newerPrios = clock.findNewerRtdbPriorities(instance, absPath, stamp, newerDescs);
          const preserved = newerDescs.map((descPath) => ({
            path: descPath,
            value: bridge.readSubtree(sandbox, instance, descPath),
          }));
          for (const prioPath of newerPrios) {
            preservedPriorities.push({
              path: prioPath,
              priority: bridge.getPriority(sandbox, instance, prioPath),
            });
          }
          winningEntries[absPath] =
            preserved.length > 0
              ? overlayRtdbDescendants(absPath, rawValue, preserved)
              : rawValue;
          winningDataPaths.push(absPath);
        }

        if (winningDataPaths.length === 0 && winningPriorityPaths.length === 0) return;
        for (const dataPath of winningDataPaths) {
          clock.recordRtdbWrite(instance, dataPath, stamp);
        }
        for (const prioPath of winningPriorityPaths) {
          clock.recordRtdbPriorityWrite(instance, prioPath, stamp);
        }
        if (stamp.lamport > 0) markLiveMutation();
        guard.run(() => {
          bridge.applyMutation(sandbox, instance, { ...mutation, entries: winningEntries });
          for (const item of preservedPriorities) {
            bridge.applyMutation(sandbox, instance, {
              method: 'setPriority',
              path: item.path,
              priority: item.priority,
            });
          }
        });
        return;
      }

      // `set` | `remove` | `transaction`
      const effective = clock.effectiveRtdbStamp(instance, mutation.path);
      if (effective !== undefined && compareStamps(stamp, effective) <= 0) return;
      const newerDescs = clock.findNewerRtdbDescendants(instance, mutation.path, stamp);
      const newerPrios = clock.findNewerRtdbPriorities(instance, mutation.path, stamp, newerDescs);
      const preserved = newerDescs.map((descPath) => ({
        path: descPath,
        value: bridge.readSubtree(sandbox, instance, descPath),
      }));
      const preservedPriorities = newerPrios.map((prioPath) => ({
        path: prioPath,
        priority: bridge.getPriority(sandbox, instance, prioPath),
      }));
      const effectiveValue =
        preserved.length > 0
          ? overlayRtdbDescendants(mutation.path, mutation.value, preserved)
          : mutation.value;

      clock.recordRtdbWrite(instance, mutation.path, stamp);
      if (stamp.lamport > 0) markLiveMutation();
      guard.run(() => {
        bridge.applyMutation(sandbox, instance, { ...mutation, value: effectiveValue });
        for (const item of preservedPriorities) {
          bridge.applyMutation(sandbox, instance, {
            method: 'setPriority',
            path: item.path,
            priority: item.priority,
          });
        }
      });
    },

    captureState(includeEmpty = false): DatabaseStatePayload | undefined {
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return undefined;
      return bridge.snapshotState(sandbox, includeEmpty || clock.hasKeyWithPrefix('rtdb:'));
    },

    hydrateState(state: DatabaseStatePayload | undefined, replace: boolean): void {
      if (state === undefined) return;
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return;
      guard.run(() => {
        bridge.hydrateState(sandbox, state, replace);
      });
    },
  };
}
