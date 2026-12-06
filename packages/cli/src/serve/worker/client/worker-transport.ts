/**
 * Shared browser worker-port opener for `@pyric/cli/serve/worker`.
 *
 * Supports `SharedWorker` (cross-tab shared sandbox), dedicated Web `Worker`
 * (single-tab isolated sandbox, and automatic fallback for browsers without
 * `SharedWorker` or where `SharedWorker` is blocked), and an optional
 * caller-supplied in-process `fallbackPort` under `transport: 'auto'`.
 * Adapts dedicated `Worker` instances to {@link ClientPort} and terminates the
 * worker on `port.close()`.
 */

import type { InboundMessage, OutboundMessage } from '../protocol.js';
import { wirePort } from './core.js';
import type { ClientPort } from './handles.js';
import { setPortHostUrl } from './protocol-version.js';

export type WorkerTransportMode = 'auto' | 'shared' | 'dedicated';
export type WorkerScriptType = 'classic' | 'module';

type TransportTier = 'shared' | 'dedicated' | 'in-process';

export interface WorkerTransportOptions {
  /** Select `SharedWorker`, dedicated `Worker`, or automatic fallback (default `'auto'`). */
  transport?: WorkerTransportMode;
  /** Worker script format passed to `SharedWorker` / `Worker` (default `'classic'`). */
  workerType?: WorkerScriptType;
  /** Invoked when the underlying worker fires an `error` event. */
  onError?: (error: Error) => void;
  /**
   * Optional third-tier fallback port factory consulted under `transport: 'auto'`
   * when both `SharedWorker` and dedicated `Worker` are unavailable or fail
   * before completing the first inbound message handshake.
   */
  readonly fallbackPort?: () => ClientPort;
}

const DEFAULT_WORKER_NAME = 'pyric-shared-worker';
const MAX_PRE_HANDSHAKE_BUFFER = 256;

const autoFallbackProxies = new WeakSet<ClientPort>();
const rawPortToAutoProxy = new WeakMap<ClientPort, ClientPort>();

interface WorkerErrorEventLike {
  readonly message?: string;
}

interface SharedWorkerLike {
  readonly port: ClientPort;
  addEventListener?(type: 'error', listener: (event: WorkerErrorEventLike) => void): void;
  removeEventListener?(type: 'error', listener: (event: WorkerErrorEventLike) => void): void;
}

interface DedicatedWorkerLike {
  onmessage: ((event: MessageEvent<OutboundMessage>) => void) | null;
  postMessage(message: InboundMessage): void;
  terminate(): void;
  addEventListener?(type: 'error', listener: (event: WorkerErrorEventLike) => void): void;
  removeEventListener?(type: 'error', listener: (event: WorkerErrorEventLike) => void): void;
}

interface OpenedTier {
  readonly tier: TransportTier;
  readonly port: ClientPort;
  attachError(listener: (error: Error) => void): void;
  detachError(): void;
  teardown(): void;
}

function formatErrorDetail(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function resolveAutoCandidateTiers(hasFallbackPort: boolean): TransportTier[] {
  const tiers: TransportTier[] = [];
  if (typeof SharedWorker !== 'undefined') tiers.push('shared');
  if (typeof Worker !== 'undefined') tiers.push('dedicated');
  if (hasFallbackPort) tiers.push('in-process');
  if (tiers.length === 0) {
    throw new Error(
      'Neither SharedWorker nor Worker is available. ' +
      'Open this page over http:// (not file://) in a browser that supports Web Workers.',
    );
  }
  return tiers;
}

function assertExplicitConstructorAvailable(transport: 'shared' | 'dedicated'): void {
  if (transport === 'shared' && typeof SharedWorker === 'undefined') {
    throw new Error(
      'SharedWorker is not available. ' +
      'Open this page over http:// (not file://) and use a supported browser ' +
      '(Chrome 4+, Firefox 29+, Safari 16.4+), or use transport: "dedicated" / "auto".',
    );
  }
  if (transport === 'dedicated' && typeof Worker === 'undefined') {
    throw new Error(
      'Worker is not available. ' +
      'Open this page in a browser or runtime that supports dedicated Web Workers.',
    );
  }
}

function adaptDedicatedWorkerPort(
  worker: DedicatedWorkerLike,
  onClose?: () => void,
): ClientPort {
  let closed = false;
  const port = {
    onmessage: null as ((event: MessageEvent<OutboundMessage>) => void) | null,
    postMessage(message: InboundMessage): void {
      if (closed) return;
      worker.postMessage(message);
    },
    start(): void {
      // Dedicated Workers deliver messages without calling start().
    },
    close(): void {
      if (closed) return;
      closed = true;
      port.onmessage = null;
      worker.onmessage = null;
      onClose?.();
      worker.terminate();
    },
  } satisfies ClientPort;

  worker.onmessage = (event: MessageEvent<OutboundMessage>) => {
    if (closed) return;
    port.onmessage?.(event);
  };

  return port;
}

function createSharedWorkerTier(
  worker: SharedWorkerLike,
  workerUrl: string | URL,
): OpenedTier {
  const port = worker.port;
  let tornDown = false;
  let errorListener: ((event: WorkerErrorEventLike) => void) | undefined;

  const detachError = (): void => {
    if (errorListener !== undefined) {
      worker.removeEventListener?.('error', errorListener);
      errorListener = undefined;
    }
  };

  return {
    tier: 'shared',
    port,
    attachError(listener) {
      detachError();
      if (tornDown) return;
      errorListener = (event: WorkerErrorEventLike) => {
        if (tornDown) return;
        const detail = event.message || `failed to load ${String(workerUrl)}`;
        listener(new Error(`Pyric SharedWorker error: ${detail}`));
      };
      worker.addEventListener?.('error', errorListener);
    },
    detachError,
    teardown() {
      if (tornDown) return;
      tornDown = true;
      detachError();
      port.onmessage = null;
      port.close();
    },
  };
}

function createDedicatedWorkerTier(
  worker: DedicatedWorkerLike,
  workerUrl: string | URL,
): OpenedTier {
  let tornDown = false;
  let errorListener: ((event: WorkerErrorEventLike) => void) | undefined;

  const detachError = (): void => {
    if (errorListener !== undefined) {
      worker.removeEventListener?.('error', errorListener);
      errorListener = undefined;
    }
  };

  const port = adaptDedicatedWorkerPort(worker, () => {
    tornDown = true;
    detachError();
  });

  return {
    tier: 'dedicated',
    port,
    attachError(listener) {
      detachError();
      if (tornDown) return;
      errorListener = (event: WorkerErrorEventLike) => {
        if (tornDown) return;
        const detail = event.message || `failed to load ${String(workerUrl)}`;
        listener(new Error(`Pyric Worker error: ${detail}`));
      };
      worker.addEventListener?.('error', errorListener);
    },
    detachError,
    teardown() {
      if (tornDown) return;
      tornDown = true;
      detachError();
      port.close();
    },
  };
}

function createInProcessTier(port: ClientPort): OpenedTier {
  let tornDown = false;
  return {
    tier: 'in-process',
    port,
    attachError() {
      // Caller-supplied in-process ports do not emit browser worker error events.
    },
    detachError() {},
    teardown() {
      if (tornDown) return;
      tornDown = true;
      port.onmessage = null;
      port.close();
    },
  };
}

function createAutoFallbackPort(
  initial: OpenedTier,
  tiers: readonly TransportTier[],
  initialNextTierIndex: number,
  openTier: (tier: TransportTier) => OpenedTier,
  onError?: (error: Error) => void,
): ClientPort {
  let active: OpenedTier | null = null;
  let nextTierIndex = initialNextTierIndex;
  let handshakeComplete = false;
  let started = false;
  let closed = false;
  const outboundBuffer: InboundMessage[] = [];
  let pendingMessagingVisibility: ClientPort['messagingVisibility'];
  let hasMessagingVisibilityOverride = false;
  let pendingRestoreAuth: ClientPort['restoreAuth'];
  let hasRestoreAuthOverride = false;
  let pendingRestoreObservedListeners: ClientPort['restoreObservedListeners'];
  let hasRestoreObservedListenersOverride = false;

  const releaseActiveMapping = (tier: OpenedTier | null): void => {
    if (tier !== null && rawPortToAutoProxy.get(tier.port) === proxy) {
      rawPortToAutoProxy.delete(tier.port);
    }
  };

  const proxy: ClientPort = {
    onmessage: null,
    postMessage(message: InboundMessage): void {
      if (closed) return;
      if (
        !handshakeComplete &&
        nextTierIndex < tiers.length &&
        outboundBuffer.length < MAX_PRE_HANDSHAKE_BUFFER
      ) {
        outboundBuffer.push(message);
      }
      active?.port.postMessage(message);
    },
    start(): void {
      if (closed) return;
      started = true;
      active?.port.start();
    },
    close(): void {
      if (closed) return;
      closed = true;
      outboundBuffer.length = 0;
      proxy.onmessage = null;
      const current = active;
      active = null;
      releaseActiveMapping(current);
      current?.teardown();
    },
    get byteRoute() {
      return active?.port.byteRoute;
    },
    set byteRoute(value) {
      if (active !== null) active.port.byteRoute = value;
    },
    get byteRouteSettled() {
      const target = active?.port;
      const fn = target?.byteRouteSettled;
      return fn === undefined ? undefined : () => fn.call(target);
    },
    get observeConnection() {
      const target = active?.port;
      const fn = target?.observeConnection;
      return fn === undefined
        ? undefined
        : (listener: (connected: boolean) => void) => fn.call(target, listener);
    },
    get withdrawSubscription() {
      const target = active?.port;
      const fn = target?.withdrawSubscription;
      return fn === undefined ? undefined : (subId: string) => fn.call(target, subId);
    },
    get messagingVisibility() {
      return active?.port.messagingVisibility;
    },
    set messagingVisibility(value) {
      pendingMessagingVisibility = value;
      hasMessagingVisibilityOverride = true;
      if (active !== null) active.port.messagingVisibility = value;
    },
    get restoreAuth() {
      return active?.port.restoreAuth;
    },
    set restoreAuth(value) {
      pendingRestoreAuth = value;
      hasRestoreAuthOverride = true;
      if (active !== null) active.port.restoreAuth = value;
    },
    get restoreObservedListeners() {
      return active?.port.restoreObservedListeners;
    },
    set restoreObservedListeners(value) {
      pendingRestoreObservedListeners = value;
      hasRestoreObservedListenersOverride = true;
      if (active !== null) active.port.restoreObservedListeners = value;
    },
  };
  autoFallbackProxies.add(proxy);

  const openNextTier = (triggerError: Error): OpenedTier | null => {
    const failedTiers: TransportTier[] = [];
    let lastError: unknown = triggerError;
    while (nextTierIndex < tiers.length) {
      const tier = tiers[nextTierIndex++]!;
      try {
        return openTier(tier);
      } catch (error) {
        failedTiers.push(tier);
        lastError = error;
      }
    }
    outboundBuffer.length = 0;
    onError?.(
      new Error(
        `Pyric worker fallback failed (tried ${failedTiers.join(', ')}) after ${triggerError.message}: ${formatErrorDetail(lastError)}`,
        { cause: lastError },
      ),
    );
    return null;
  };

  const bindActiveTier = (opened: OpenedTier, replay: boolean): void => {
    active = opened;
    rawPortToAutoProxy.set(opened.port, proxy);
    if (hasMessagingVisibilityOverride) {
      opened.port.messagingVisibility = pendingMessagingVisibility;
    }
    if (hasRestoreAuthOverride) {
      opened.port.restoreAuth = pendingRestoreAuth;
    }
    if (hasRestoreObservedListenersOverride) {
      opened.port.restoreObservedListeners = pendingRestoreObservedListeners;
    }
    opened.port.onmessage = (event: MessageEvent<OutboundMessage>) => {
      if (closed || active !== opened) return;
      if (!handshakeComplete) {
        handshakeComplete = true;
        outboundBuffer.length = 0;
        if (onError === undefined) {
          opened.detachError();
        }
      }
      proxy.onmessage?.(event);
    };

    const hasRemainingFallback = nextTierIndex < tiers.length;
    if (hasRemainingFallback || onError !== undefined) {
      opened.attachError((error) => {
        if (closed || active !== opened) return;
        if (!handshakeComplete && nextTierIndex < tiers.length) {
          releaseActiveMapping(opened);
          opened.teardown();
          active = null;
          const fallback = openNextTier(error);
          if (fallback === null) return;
          bindActiveTier(fallback, true);
          return;
        }
        onError?.(error);
      });
    }

    if (closed || active !== opened) return;

    if (started) {
      opened.port.start();
    }

    if (replay) {
      const pending = [...outboundBuffer];
      if (!hasRemainingFallback) {
        outboundBuffer.length = 0;
      }
      for (const message of pending) {
        if (closed || active !== opened) return;
        opened.port.postMessage(message);
      }
    }
  };

  bindActiveTier(initial, false);
  return proxy;
}

function finishOpenPort(port: ClientPort, workerUrl: string | URL): ClientPort {
  setPortHostUrl(port, String(workerUrl));
  wirePort(port);
  port.start();
  return port;
}

/**
 * Open and wire a worker {@link ClientPort} for `workerUrl`.
 *
 * Under explicit `'shared'` or `'dedicated'` modes (or `'auto'` when no lower
 * fallback tier remains), returns `worker.port` or the dedicated-worker adapter
 * directly with zero proxy overhead. Under `'auto'` when lower fallback tiers
 * remain (`shared` -> `dedicated` -> `options.fallbackPort`), wraps the port in
 * a pre-handshake proxy that falls through on synchronous constructor errors
 * and pre-handshake async `error` events, replaying buffered outbound messages
 * in order onto the replacement tier.
 */
export function openWorkerPort(
  workerUrl: string | URL,
  name?: string,
  options: WorkerTransportOptions = {},
): ClientPort {
  const transport = options.transport ?? 'auto';
  const workerType = options.workerType ?? 'classic';
  const workerName = name ?? DEFAULT_WORKER_NAME;

  const openTier = (tier: TransportTier): OpenedTier => {
    if (tier === 'shared') {
      const worker = new SharedWorker(workerUrl, {
        type: workerType,
        name: workerName,
      }) as unknown as SharedWorkerLike;
      return createSharedWorkerTier(worker, workerUrl);
    }
    if (tier === 'dedicated') {
      const worker = new Worker(workerUrl, {
        type: workerType,
        name: workerName,
      }) as unknown as DedicatedWorkerLike;
      return createDedicatedWorkerTier(worker, workerUrl);
    }
    return createInProcessTier(options.fallbackPort!());
  };

  if (transport === 'shared' || transport === 'dedicated') {
    assertExplicitConstructorAvailable(transport);
    const opened = openTier(transport);
    if (options.onError !== undefined) {
      opened.attachError(options.onError);
    }
    return finishOpenPort(opened.port, workerUrl);
  }

  if (transport !== 'auto') {
    throw new Error(
      `Unsupported worker transport: ${String(transport)}. Expected 'auto', 'shared', or 'dedicated'.`,
    );
  }

  const tiers = resolveAutoCandidateTiers(options.fallbackPort !== undefined);
  const tried: TransportTier[] = [];
  let nextTierIndex = 0;
  let initial: OpenedTier | null = null;
  let lastError: unknown;

  while (nextTierIndex < tiers.length) {
    const tier = tiers[nextTierIndex++]!;
    tried.push(tier);
    try {
      initial = openTier(tier);
      break;
    } catch (error) {
      lastError = error;
    }
  }

  if (initial === null) {
    throw new Error(
      `Failed to open a Pyric worker transport (tried ${tried.join(', ')}): ${formatErrorDetail(lastError)}`,
      { cause: lastError },
    );
  }

  let port: ClientPort;
  if (autoFallbackProxies.has(initial.port)) {
    port = initial.port;
  } else {
    const existingProxy = rawPortToAutoProxy.get(initial.port);
    if (existingProxy !== undefined) {
      port = existingProxy;
    } else if (nextTierIndex < tiers.length) {
      port = createAutoFallbackPort(initial, tiers, nextTierIndex, openTier, options.onError);
    } else {
      if (options.onError !== undefined) {
        initial.attachError(options.onError);
      }
      port = initial.port;
    }
  }

  return finishOpenPort(port, workerUrl);
}
