/**
 * Dual-scope worker host binder shared by `entry.ts` and tests.
 *
 * Binds either a `SharedWorkerGlobalScope` (accepting one `MessagePort` per tab
 * via `onconnect`) or a `DedicatedWorkerGlobalScope` (wrapping `self` as a
 * single `PortLike`) through the exact same validation, epoch/retirement,
 * per-client ordering queue, `handleMessage`, and close-lifecycle pipeline.
 */

import { handleMessage } from './host/dispatch.js';
import { fail, type HostCtx, type PortLike } from './host-context.js';
import {
  WORKER_PROTOCOL_VERSION,
  type InboundMessage,
  type OutboundMessage,
} from './protocol.js';
import { refuseInvalidInboundMessage } from './inbound-validation.js';
import { createWorkerRetirement, type WorkerRetirement } from './retirement.js';
import {
  createPortLifecycleManager,
  type PortLifecycleManager,
} from './port-lifecycle.js';
import { createClientMessageQueue } from './client-message-queue.js';

export interface SharedWorkerGlobalScopeLike {
  onconnect: ((event: MessageEvent) => void) | null;
  close(): void;
}

export interface DedicatedWorkerGlobalScopeLike {
  onmessage: ((event: MessageEvent<InboundMessage>) => void) | null;
  postMessage(message: OutboundMessage): void;
  close(): void;
  addEventListener?(type: string, listener: () => void): void;
}

export type WorkerGlobalScopeLike =
  | SharedWorkerGlobalScopeLike
  | DedicatedWorkerGlobalScopeLike;

export interface HostMessagePort extends PortLike {
  onmessage: ((event: MessageEvent<InboundMessage>) => void) | null;
  start?(): void;
  close?(): void;
  addEventListener?(type: string, listener: () => void): void;
}

export interface AttachWorkerHostOptions {
  readonly scope: WorkerGlobalScopeLike;
  readonly getCtx: () => Promise<HostCtx>;
  readonly currentCtx?: () => HostCtx | null;
  readonly workerEpoch?: string;
  readonly portLifecycle?: PortLifecycleManager;
  readonly retirement?: WorkerRetirement;
  readonly onError?: (error: unknown, message: InboundMessage) => void;
}

export interface AttachedWorkerHost {
  readonly mode: 'shared' | 'dedicated';
  readonly portLifecycle: PortLifecycleManager;
  readonly retirement: WorkerRetirement;
  /** The bound scope port in dedicated mode; `null` in shared mode. */
  readonly port: HostMessagePort | null;
}

/**
 * Detect whether `scope` is a `DedicatedWorkerGlobalScope`.
 *
 * A `SharedWorkerGlobalScope` exposes `onconnect` and has no top-level
 * `postMessage`. Minimal test realms that stub `{ close() {} }` before
 * evaluating the worker bundle also resolve to shared mode because they omit
 * `postMessage`.
 */
export function isDedicatedWorkerScope(
  scope: WorkerGlobalScopeLike,
): scope is DedicatedWorkerGlobalScopeLike {
  return (
    !('onconnect' in scope) &&
    typeof (scope as { postMessage?: unknown }).postMessage === 'function'
  );
}

function createDedicatedScopePort(
  scope: DedicatedWorkerGlobalScopeLike,
): HostMessagePort {
  return {
    get onmessage() {
      return scope.onmessage;
    },
    set onmessage(handler) {
      scope.onmessage = handler;
    },
    postMessage(message: OutboundMessage) {
      scope.postMessage(message);
    },
    close() {
      scope.close();
    },
    addEventListener(type: string, listener: () => void) {
      scope.addEventListener?.(type, listener);
    },
  };
}

/** Attach the worker host protocol handler to a shared or dedicated worker scope. */
export function attachWorkerHost(
  options: AttachWorkerHostOptions,
): AttachedWorkerHost {
  const { scope } = options;
  const workerEpoch = options.workerEpoch ?? 'dev';
  const portLifecycle = options.portLifecycle ?? createPortLifecycleManager();
  let latestCtx: HostCtx | null = null;
  const resolveCtx = async (): Promise<HostCtx> => {
    const ctx = await options.getCtx();
    latestCtx = ctx;
    portLifecycle.drainClosedPorts(ctx);
    return ctx;
  };
  const currentCtx = options.currentCtx ?? (() => latestCtx);
  const retirement =
    options.retirement ??
    createWorkerRetirement({
      closeWorker: () => scope.close(),
      beforeAnnounce: async () => {
        await currentCtx()?.captureFlush?.();
      },
    });
  const onError =
    options.onError ??
    ((error: unknown, message: InboundMessage) => {
      console.error('[pyric worker] message handler error:', error, 'msg:', message);
    });

  const attachPort = (port: HostMessagePort): void => {
    port.start?.();
    retirement.connect(port);
    void resolveCtx().catch(() => undefined);

    const enqueue = createClientMessageQueue({
      async handle(message) {
        const wasClosed = portLifecycle.isPortClosed(port);
        if (wasClosed) return;
        try {
          const ctx = await resolveCtx();
          const closedDuringInit = portLifecycle.isPortClosed(port);
          if (closedDuringInit) return;
          await handleMessage(ctx, port, message);
        } catch (error) {
          onError(error, message);
          // A request whose handler threw, including a sandbox that failed to
          // start, still gets its reply, so the page does not wait on it.
          const canReply = 'id' in message && !portLifecycle.isPortClosed(port);
          if (canReply) fail(port, message.id, error);
        }
      },
      refuse(message, error) {
        port.postMessage({
          t: 'res',
          id: message.id,
          clientSessionId: message.clientSessionId,
          ok: false,
          error,
        });
      },
    });

    port.onmessage = (ev: MessageEvent<InboundMessage>) => {
      const message = ev.data;
      const isRefused = refuseInvalidInboundMessage(port, message);
      if (isRefused) return;
      const readsEpoch = message.t === 'op' && message.method === 'getRuntimeEpoch';
      if (readsEpoch) {
        port.postMessage({
          t: 'res',
          id: message.id,
          ok: true,
          value: {
            version: workerEpoch,
            workerProtocol: WORKER_PROTOCOL_VERSION,
          },
        });
        return;
      }
      const retiresWorker = message.t === 'op' && message.method === 'retireRuntime';
      if (retiresWorker) {
        void retirement.retire(port, message.id, message.targetEpoch);
        return;
      }
      const isRetiring = !retirement.accepting();
      if (isRetiring) {
        const hasRequestId = 'id' in message;
        if (hasRequestId) {
          port.postMessage({
            t: 'res',
            id: message.id,
            ok: false,
            error: {
              code: 'pyric/worker-retiring',
              message: 'The Pyric worker is restarting.',
            },
          });
        }
        return;
      }
      // A physical disconnect is a barrier across all this port's client queues.
      // Track every accepted task: the latest client's tail cannot represent them all.
      retirement.trackDetached(enqueue(message));
    };

    // Best-effort port cleanup on tab close/navigation.
    // Browsers don't reliably fire 'close' on MessagePort — handled as
    // best-effort; subscriptions also GC when the worker itself dies.
    port.addEventListener?.('close', () => {
      retirement.disconnect(port);
      portLifecycle.onPortClosed(port, currentCtx());
    });
  };

  if (isDedicatedWorkerScope(scope)) {
    const port = createDedicatedScopePort(scope);
    attachPort(port);
    return { mode: 'dedicated', portLifecycle, retirement, port };
  }

  scope.onconnect = (e: MessageEvent) => {
    const port = e.ports[0] as HostMessagePort | undefined;
    if (port === undefined) return;
    attachPort(port);
  };
  return { mode: 'shared', portLifecycle, retirement, port: null };
}
