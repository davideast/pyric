/**
 * Dispatcher-agnostic worker scope binder and port-lifecycle tracker.
 *
 * Accepts the message dispatcher, inbound validator, and port-cleanup callback
 * as parameters so both the full SharedWorker host (`worker-scope.ts`) and the
 * lean main-thread leader host share one validation, epoch/retirement,
 * per-client ordering queue, and close-lifecycle pipeline without pulling the
 * full tool-bridge dispatcher into lean browser bundles.
 */

import { fail, type HostCtx, type PortLike } from './host-context.js';
import {
  WORKER_PROTOCOL_VERSION,
  type InboundMessage,
  type OutboundMessage,
} from './protocol.js';
import { createWorkerRetirement, type WorkerRetirement } from './retirement.js';
import { createClientMessageQueue } from './client-message-queue.js';

/**
 * Tracks ports that close before asynchronous worker context initialization
 * finishes, preventing dead-port leaks and ensuring that port cleanup and
 * disconnect operations drain as soon as the context becomes available.
 */
export interface PortLifecycleManager {
  /** Record port closure. Cleans up immediately if context is ready, or defers until resolution. */
  onPortClosed(port: PortLike, currentCtx: HostCtx | null): void;
  /** Drain all deferred closed ports against the newly resolved context. */
  drainClosedPorts(ctx: HostCtx): void;
  /** Check whether a port has already closed before processing queued messages. */
  isPortClosed(port: PortLike): boolean;
}

export function createPortLifecycle(
  cleanupPort: (ctx: HostCtx, port: PortLike) => Promise<void>,
): PortLifecycleManager {
  const closedPorts = new WeakSet<PortLike>();
  const pendingClosedPorts = new Set<PortLike>();

  return {
    onPortClosed(port: PortLike, currentCtx: HostCtx | null): void {
      closedPorts.add(port);
      if (currentCtx !== null) {
        void cleanupPort(currentCtx, port).catch(() => undefined);
      } else {
        pendingClosedPorts.add(port);
      }
    },

    drainClosedPorts(ctx: HostCtx): void {
      if (pendingClosedPorts.size === 0) return;
      for (const port of pendingClosedPorts) {
        void cleanupPort(ctx, port).catch(() => undefined);
      }
      pendingClosedPorts.clear();
    },

    isPortClosed(port: PortLike): boolean {
      return closedPorts.has(port);
    },
  };
}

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

export interface AttachWorkerScopeOptions {
  readonly scope: WorkerGlobalScopeLike;
  readonly getCtx: () => Promise<HostCtx>;
  readonly currentCtx?: () => HostCtx | null;
  readonly workerEpoch?: string;
  readonly portLifecycle: PortLifecycleManager;
  readonly dispatchMessage: (ctx: HostCtx, port: PortLike, message: InboundMessage) => Promise<void>;
  readonly refuseInvalidMessage: (port: PortLike, message: unknown) => boolean;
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

/** Attach a worker-protocol dispatcher to a shared or dedicated worker scope. */
export function attachWorkerScope(
  options: AttachWorkerScopeOptions,
): AttachedWorkerHost {
  const { scope, portLifecycle, dispatchMessage, refuseInvalidMessage } = options;
  const workerEpoch = options.workerEpoch ?? 'dev';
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
          await dispatchMessage(ctx, port, message);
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
      const isRefused = refuseInvalidMessage(port, message);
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
    // Browsers don't reliably fire 'close' on MessagePort; subscriptions also
    // GC when the worker itself dies.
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
