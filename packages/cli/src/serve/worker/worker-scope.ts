/**
 * Dual-scope worker host binder shared by `entry.ts` and tests.
 *
 * Binds either a `SharedWorkerGlobalScope` (accepting one `MessagePort` per tab
 * via `onconnect`) or a `DedicatedWorkerGlobalScope` (wrapping `self` as a
 * single `PortLike`) to the full `handleMessage` dispatcher through
 * `attachWorkerScope`.
 */

import { handleMessage } from './host/dispatch.js';
import type { HostCtx } from './host-context.js';
import type { InboundMessage } from './protocol.js';
import { refuseInvalidInboundMessage } from './inbound-validation.js';
import type { WorkerRetirement } from './retirement.js';
import {
  createPortLifecycleManager,
  type PortLifecycleManager,
} from './port-lifecycle.js';
import {
  attachWorkerScope,
  isDedicatedWorkerScope,
  type AttachedWorkerHost,
  type DedicatedWorkerGlobalScopeLike,
  type HostMessagePort,
  type SharedWorkerGlobalScopeLike,
  type WorkerGlobalScopeLike,
} from './worker-scope-binding.js';

export {
  isDedicatedWorkerScope,
  type AttachedWorkerHost,
  type DedicatedWorkerGlobalScopeLike,
  type HostMessagePort,
  type SharedWorkerGlobalScopeLike,
  type WorkerGlobalScopeLike,
};

export interface AttachWorkerHostOptions {
  readonly scope: WorkerGlobalScopeLike;
  readonly getCtx: () => Promise<HostCtx>;
  readonly currentCtx?: () => HostCtx | null;
  readonly workerEpoch?: string;
  readonly portLifecycle?: PortLifecycleManager;
  readonly retirement?: WorkerRetirement;
  readonly onError?: (error: unknown, message: InboundMessage) => void;
}

/** Attach the full worker host protocol handler to a shared or dedicated worker scope. */
export function attachWorkerHost(
  options: AttachWorkerHostOptions,
): AttachedWorkerHost {
  return attachWorkerScope({
    scope: options.scope,
    getCtx: options.getCtx,
    currentCtx: options.currentCtx,
    workerEpoch: options.workerEpoch,
    portLifecycle: options.portLifecycle ?? createPortLifecycleManager(),
    dispatchMessage: handleMessage,
    refuseInvalidMessage: refuseInvalidInboundMessage,
    retirement: options.retirement,
    onError: options.onError,
  });
}
