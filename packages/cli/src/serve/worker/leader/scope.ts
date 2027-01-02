/**
 * Main-thread `SharedWorkerGlobalScopeLike` shim backed by `BroadcastChannel`
 * virtual ports plus an in-process local link for the hosting page (and for
 * opaque-origin in-page fallback).
 *
 * Each connecting `clientId` owns at most one active logical `HostMessagePort`
 * tagged with a `sessionId`. A re-attach with a newer `sessionId` closes the
 * superseded port first so `attachWorkerScope` / `attachWorkerHost` drains its
 * subscriptions and ignores late frames from the old session.
 */

import type { InboundMessage, OutboundMessage } from '../protocol.js';
import type {
  HostMessagePort,
  SharedWorkerGlobalScopeLike,
} from '../worker-scope-binding.js';
import {
  LEADER_NAMESPACE,
  LEADER_PROTOCOL_VERSION,
  createSequenceGate,
  isLeaderEnvelope,
  makeDataEvent,
  type BroadcastChannelLike,
  type BroadcastMessageEventLike,
  type LeaderEnvelope,
  type LeaderIdentity,
  type SequenceGate,
} from './protocol.js';

/** In-process client endpoint paired with a virtual port on the local scope. */
export interface LocalLeaderLink {
  send(message: InboundMessage): void;
  setOnMessage(listener: ((message: OutboundMessage) => void) | null): void;
  close(): void;
}

export interface MainThreadWorkerScopeOptions extends LeaderIdentity {
  /** Omit in opaque-origin in-page fallback mode where only local links connect. */
  readonly channel?: BroadcastChannelLike;
  /** Maximum buffered out-of-order frames per client session before closing it. */
  readonly maxBufferedFrames?: number;
  /** Invoked once when `scope.close()` finishes tearing down the scope. */
  readonly onClose?: () => void;
  /** Invoked when posting to the channel fails or a client overflows ordering. */
  readonly onError?: (error: unknown) => void;
}

export interface MainThreadWorkerScope extends SharedWorkerGlobalScopeLike {
  readonly identity: LeaderIdentity;
  /** Start answering `discover`/`attach` frames and broadcast `leader-ready`. */
  announceReady(): void;
  /** Stop accepting new clients and broadcast `leader-leaving` once. */
  announceLeaving(): void;
  /** Attach an in-process client (the leader page itself or an in-page fallback). */
  connectLocal(clientId: string): LocalLeaderLink;
  /** Number of currently open virtual ports (remote and local). */
  activePortCount(): number;
  /** True once `close()` has been called. */
  isClosed(): boolean;
}

interface VirtualPortEntry {
  readonly sessionId: string;
  readonly port: HostMessagePort;
  readonly inboundGate: SequenceGate<InboundMessage> | null;
  readonly closeFromHost: () => void;
}

function createVirtualHostPort(
  emitOutbound: (message: OutboundMessage) => void,
  onClosed: () => void,
): {
  port: HostMessagePort;
  deliverInbound: (message: InboundMessage) => void;
  close: () => void;
} {
  let closed = false;
  let handler: ((event: MessageEvent<InboundMessage>) => void) | null = null;
  const pendingInbound: InboundMessage[] = [];
  const closeListeners = new Set<() => void>();

  const close = (): void => {
    if (closed) return;
    closed = true;
    pendingInbound.length = 0;
    handler = null;
    for (const listener of [...closeListeners]) {
      listener();
    }
    closeListeners.clear();
    onClosed();
  };

  const port: HostMessagePort = {
    get onmessage() {
      return handler;
    },
    set onmessage(next) {
      handler = next;
      if (next === null || closed || pendingInbound.length === 0) return;
      const queued = pendingInbound.splice(0);
      for (const message of queued) {
        if (closed || handler === null) break;
        handler(makeDataEvent(message));
      }
    },
    postMessage(message: OutboundMessage): void {
      if (closed) return;
      emitOutbound(message);
    },
    start(): void {
      // Virtual ports deliver as soon as `onmessage` is assigned.
    },
    close,
    addEventListener(type: string, listener: () => void): void {
      if (type !== 'close' || closed) return;
      closeListeners.add(listener);
    },
  };

  const deliverInbound = (message: InboundMessage): void => {
    if (closed) return;
    if (handler === null) {
      pendingInbound.push(message);
      return;
    }
    handler(makeDataEvent(message));
  };

  return { port, deliverInbound, close };
}

/**
 * Create a {@link SharedWorkerGlobalScopeLike} that runs on a page's main thread.
 *
 * Intentionally omits a top-level `postMessage` property so
 * `isDedicatedWorkerScope(scope)` always classifies it as shared mode.
 */
export function createMainThreadWorkerScope(
  options: MainThreadWorkerScopeOptions,
): MainThreadWorkerScope {
  const identity: LeaderIdentity = {
    leaderId: options.leaderId,
    epoch: options.epoch,
    term: options.term,
  };
  const channel = options.channel;
  const ports = new Map<string, VirtualPortEntry>();
  let onconnect: ((event: MessageEvent) => void) | null = null;
  let listening = false;
  let ready = false;
  let leaving = false;
  let closed = false;
  let localCounter = 0;

  const postEnvelope = (envelope: LeaderEnvelope): void => {
    if (channel === undefined) return;
    try {
      channel.postMessage(envelope);
    } catch (error) {
      options.onError?.(error);
    }
  };

  const raiseConnect = (port: HostMessagePort): void => {
    if (onconnect === null) {
      throw new Error('Main-thread worker scope has no onconnect handler attached.');
    }
    // Native `new MessageEvent('connect', { ports })` rejects non-MessagePort
    // objects; `attachWorkerScope` reads only `event.ports[0]`.
    onconnect({ ports: [port] } as unknown as MessageEvent);
  };

  const postReady = (): void => {
    postEnvelope({
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'leader-ready',
      leaderId: identity.leaderId,
      epoch: identity.epoch,
      term: identity.term,
    });
  };

  const postAttachAck = (clientId: string, sessionId: string): void => {
    postEnvelope({
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'attach-ack',
      leaderId: identity.leaderId,
      epoch: identity.epoch,
      term: identity.term,
      clientId,
      sessionId,
    });
  };

  const closeExisting = (clientId: string): void => {
    const previous = ports.get(clientId);
    if (previous === undefined) return;
    ports.delete(clientId);
    previous.inboundGate?.clear();
    previous.closeFromHost();
  };

  const attachRemote = (clientId: string, sessionId: string): void => {
    if (closed || leaving) return;
    const existing = ports.get(clientId);
    if (existing !== undefined && existing.sessionId === sessionId) {
      postAttachAck(clientId, sessionId);
      return;
    }
    closeExisting(clientId);

    let outSeq = 0;
    let entry: VirtualPortEntry | null = null;
    const virtual = createVirtualHostPort(
      (message) => {
        if (closed) return;
        outSeq += 1;
        postEnvelope({
          v: LEADER_PROTOCOL_VERSION,
          ns: LEADER_NAMESPACE,
          kind: 'to-client',
          leaderId: identity.leaderId,
          clientId,
          sessionId,
          seq: outSeq,
          message,
        });
      },
      () => {
        if (entry !== null && ports.get(clientId) === entry) {
          ports.delete(clientId);
        }
      },
    );

    const inboundGate = createSequenceGate<InboundMessage>(
      (message) => virtual.deliverInbound(message),
      {
        maxBuffered: options.maxBufferedFrames,
        onOverflow: () => {
          options.onError?.(
            new Error(`Leader host closed client '${clientId}' after inbound sequence overflow.`),
          );
          virtual.close();
        },
      },
    );

    entry = {
      sessionId,
      port: virtual.port,
      inboundGate,
      closeFromHost: virtual.close,
    };
    if (onconnect === null) {
      throw new Error('Main-thread worker scope has no onconnect handler attached.');
    }
    ports.set(clientId, entry);
    postAttachAck(clientId, sessionId);
    raiseConnect(virtual.port);
  };

  const onChannelMessage = (event: BroadcastMessageEventLike): void => {
    if (closed || !ready) return;
    const envelope = event.data;
    if (!isLeaderEnvelope(envelope)) return;

    if (envelope.kind === 'discover') {
      if (!leaving) postReady();
      return;
    }
    if (envelope.leaderId !== identity.leaderId) return;

    if (envelope.kind === 'attach') {
      attachRemote(envelope.clientId, envelope.sessionId);
      return;
    }
    if (envelope.kind === 'to-host') {
      const entry = ports.get(envelope.clientId);
      if (entry === undefined || entry.sessionId !== envelope.sessionId) return;
      entry.inboundGate?.push(envelope.seq, envelope.message);
      return;
    }
    if (envelope.kind === 'detach') {
      const entry = ports.get(envelope.clientId);
      if (entry === undefined || entry.sessionId !== envelope.sessionId) return;
      closeExisting(envelope.clientId);
    }
  };

  const announceLeaving = (): void => {
    if (leaving) return;
    leaving = true;
    postEnvelope({
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'leader-leaving',
      leaderId: identity.leaderId,
      epoch: identity.epoch,
      term: identity.term,
    });
  };

  const close = (): void => {
    if (closed) return;
    announceLeaving();
    closed = true;
    ready = false;
    if (listening && channel !== undefined) {
      channel.removeEventListener('message', onChannelMessage);
      listening = false;
    }
    const entries = [...ports.values()];
    ports.clear();
    for (const entry of entries) {
      entry.inboundGate?.clear();
      entry.closeFromHost();
    }
    options.onClose?.();
  };

  const connectLocal = (clientId: string): LocalLeaderLink => {
    if (closed || leaving) {
      throw new Error('Cannot attach a local client to a closing main-thread worker scope.');
    }
    closeExisting(clientId);
    localCounter += 1;
    const sessionId = `local-${localCounter}`;
    let clientClosed = false;
    let clientListener: ((message: OutboundMessage) => void) | null = null;
    let entry: VirtualPortEntry | null = null;

    const virtual = createVirtualHostPort(
      (message) => {
        if (clientClosed) return;
        const cloned = structuredClone(message);
        // Check only `clientClosed` on delivery so replies and `runtime-reload`
        // posted immediately before `scope.close()` still drain in FIFO order.
        queueMicrotask(() => {
          if (clientClosed) return;
          clientListener?.(cloned);
        });
      },
      () => {
        if (entry !== null && ports.get(clientId) === entry) {
          ports.delete(clientId);
        }
      },
    );

    entry = {
      sessionId,
      port: virtual.port,
      inboundGate: null,
      closeFromHost: virtual.close,
    };
    ports.set(clientId, entry);
    raiseConnect(virtual.port);

    return {
      send(message: InboundMessage): void {
        if (clientClosed || closed) return;
        const cloned = structuredClone(message);
        queueMicrotask(() => {
          if (clientClosed || closed) return;
          virtual.deliverInbound(cloned);
        });
      },
      setOnMessage(listener): void {
        clientListener = listener;
      },
      close(): void {
        if (clientClosed) return;
        clientClosed = true;
        clientListener = null;
        virtual.close();
      },
    };
  };

  return {
    identity,
    get onconnect() {
      return onconnect;
    },
    set onconnect(next) {
      onconnect = next;
    },
    announceReady(): void {
      if (closed || leaving) return;
      if (onconnect === null) {
        throw new Error('Main-thread worker scope has no onconnect handler attached.');
      }
      if (!listening && channel !== undefined) {
        channel.addEventListener('message', onChannelMessage);
        listening = true;
      }
      ready = true;
      postReady();
    },
    announceLeaving,
    connectLocal,
    activePortCount(): number {
      return ports.size;
    },
    isClosed(): boolean {
      return closed;
    },
    close,
  };
}
