/**
 * Realtime Database tab-sync adapter — forwards committed RTDB mutations
 * (`set`, `update`, `remove`, `push`, `runTransaction`, `setWithPriority`,
 * `setPriority`) per named instance, applies remote mutations quietly with
 * full listener fan-out (`onValue` + `onChild*`), and carries every active
 * RTDB instance tree in late-join `state` replies.
 */

import type { SandboxCommitEvent } from '../types/events.js';
import type { LocalSandbox } from '../types/service.js';
import { getRtdbTabSyncBridge } from './bridges.js';
import type {
  DatabaseStatePayload,
  RtdbCommitMessage,
  TabSyncGuard,
} from './protocol.js';

export interface RtdbTabSyncAdapter {
  handleLocalCommit(event: SandboxCommitEvent): void;
  applyRemoteCommit(message: RtdbCommitMessage): void;
  captureState(): DatabaseStatePayload | undefined;
  hydrateState(state: DatabaseStatePayload | undefined): void;
}

export function createRtdbTabSyncAdapter(
  sandbox: LocalSandbox,
  originId: string,
  guard: TabSyncGuard,
  post: (msg: RtdbCommitMessage) => void,
): RtdbTabSyncAdapter {
  return {
    handleLocalCommit(event: SandboxCommitEvent): void {
      if (event.service !== 'rtdb' || guard.isApplying()) return;
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return;
      const mutation = bridge.buildMutation(sandbox, event);
      if (mutation === null) return;
      const message: RtdbCommitMessage = {
        kind: 'rtdb-commit',
        origin: originId,
        ...(event.instance !== undefined ? { instance: event.instance } : {}),
        mutation,
      };
      post(message);
    },

    applyRemoteCommit(message: RtdbCommitMessage): void {
      if (!message.mutation || typeof message.mutation !== 'object') return;
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return;
      guard.run(() => {
        bridge.applyMutation(sandbox, message.instance, message.mutation);
      });
    },

    captureState(): DatabaseStatePayload | undefined {
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return undefined;
      return bridge.snapshotState(sandbox);
    },

    hydrateState(state: DatabaseStatePayload | undefined): void {
      if (state === undefined) return;
      const bridge = getRtdbTabSyncBridge();
      if (bridge === undefined) return;
      guard.run(() => {
        bridge.hydrateState(sandbox, state);
      });
    },
  };
}
