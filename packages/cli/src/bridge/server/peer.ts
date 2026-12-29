/**
 * Bridge transport helpers shared by the bridge mounts.
 *
 * `attachPeer` adapts a `ws` WebSocket into either a registered sandbox PEER
 * (the browser-side `connectBridge` is the other end — first message
 * `hello`) or a worker-relay CONSUMER (the Node-side `connectRemoteSandbox`
 * — first message `attach`); `collectBody` buffers a Node request body into
 * parsed JSON for the stateless MCP transport.
 *
 * Both are consumed by `serve/bridge-mount.ts` (the `pyric dev --bridge` and
 * `pyric({ bridge })` mount) and `serve/namespace.ts` (capture route).
 * They live here — not inline in a plugin file — so retiring the standalone
 * bridge Vite plugin doesn't drag its consumers with it.
 */
import { randomUUID } from 'node:crypto';
import { FirebaseError } from 'pyric/app';
import { serializeError } from '../../serve/worker/protocol.js';
import type { WebSocket } from 'ws';
import { createBridge, type Bridge } from './bridge.js';
import {
  PEER_REPLACED_CLOSE_CODE,
  WORKER_SESSION_EXPIRED_CLOSE_CODE,
  PEER_REPLACED_CLOSE_REASON,
  type BridgeMessage,
  type RemoteSetLensAckFrame,
  type WorkerResFrame,
} from '../protocol.js';
import { cliVersion } from '../../pkg-version.js';
import type { WorkerSessionLease } from './worker-sessions.js';
import { parseBridgeMessage, requestEnvelopeError, requestProtocolError } from './request-envelope.js';
import { sendBridgeMessage } from './socket-message.js';
import { watchPeerLiveness } from './peer-liveness.js';
import { resolveConsumerDocEncoding, resolveConsumerRtdbEncoding, stampWorkerOpPayload, stampWorkerPortMessage, stampWorkerSubPayload } from './consumer-capabilities.js';

export interface AttachPeerOptions {
  /** The liveness window; defaults to `HOST_PEER_LIVENESS_TIMEOUT_MS`. Shortened only by tests. */
  livenessTimeoutMs?: number;
}

export function attachPeer(
  bridge: ReturnType<typeof createBridge>,
  ws: WebSocket,
  allowSandboxPeer = true,
  options: AttachPeerOptions = {},
): void {
  let disconnect: (() => void) | null = null;
  /** Peer generation captured at registration — tags every inbound frame so
   *  a replaced tab's socket can't resolve the NEW peer's calls or deliver
   *  stale subscription snaps (see Bridge.peerGeneration). */
  let peerGen = 0;
  let helloed = false;
  let consumer: ConsumerSession | null = null;
  // A client that heartbeats and then goes silent, such as a page frozen in
  // the back-forward cache, is closed so the 'close' handler below runs.
  const liveness = watchPeerLiveness(() => ws.terminate(), options.livenessTimeoutMs);

  ws.on('message', (raw) => {
    const isClosingConnection = ws.readyState !== ws.OPEN;
    if (isClosingConnection) return;
    liveness.heard();
    const parsed = parseBridgeMessage(raw.toString());
    const isInvalidMessage = parsed.kind === 'invalid';
    if (isInvalidMessage) {
      ws.close(1002, parsed.reason);
      return;
    }
    const msg = parsed.message;
    const protocolError = requestProtocolError(msg);
    const hasProtocolError = protocolError !== undefined;
    if (hasProtocolError) {
      ws.close(1008, protocolError);
      return;
    }
    const envelopeError = requestEnvelopeError(msg);
    const hasEnvelopeError = envelopeError !== undefined;
    if (hasEnvelopeError) {
      ws.close(1002, envelopeError);
      return;
    }
    const isHeartbeat = msg.type === 'ping';
    if (isHeartbeat) liveness.start();
    const isAttach = msg.type === 'attach';
    if (isAttach) {
      // Worker-relay consumer (Node client). NOT a peer: attaching never
      // kicks the browser tab out of last-connection-wins.
      const isAlreadyAttached = helloed || consumer !== null;
      if (isAlreadyAttached) return;
      const ownsWorkerPort = msg.transport === 'worker-port';
      // The worker-port client is the web hosted client, which heartbeats.
      if (ownsWorkerPort) liveness.start();
      const requestedSessionId = ownsWorkerPort ? undefined : msg.clientSessionId ?? msg.sessionId;
      consumer = createConsumerSession(bridge, (out: BridgeMessage) => {
        try { sendBridgeMessage(ws, out, undefined, bridge.maxFrameBytes); } catch {}
      }, requestedSessionId);
      try {
        consumer.handleMessage(msg); // acks with attach-ack
      } catch (error) {
        consumer.dispose();
        const isExpiredSession = error instanceof FirebaseError && error.code === 'session-expired';
        const closeCode = isExpiredSession ? WORKER_SESSION_EXPIRED_CLOSE_CODE : 1008;
        ws.close(closeCode, 'Hosted session admission failed.');
      }
      return;
    }
    const currentConsumer = consumer;
    const hasConsumer = currentConsumer !== null;
    if (hasConsumer) {
      currentConsumer.handleMessage(msg);
      return;
    }
    const isHello = msg.type === 'hello';
    if (isHello) {
      const requiresNodeHost = !allowSandboxPeer;
      if (requiresNodeHost) {
        ws.close(1008, 'This bridge has an authoritative Node sandbox.');
        return;
      }
      if (helloed) return;
      helloed = true;
      const capabilities = msg.capabilities ?? [];
      disconnect = bridge.registerSandboxPeer(
        (out: BridgeMessage) => {
          try { sendBridgeMessage(ws, out, bridge.handleSandboxMessage, bridge.maxFrameBytes); } catch {}
        },
        msg.tools,
        msg.sandboxId,
        capabilities,
        // On replacement, close THIS socket: the browser side's onclose
        // handler tears down its relayed worker subscriptions, so a
        // replaced tab's SharedWorker listeners don't keep streaming
        // snaps the bridge drops as stale-generation until the tab closes.
        // The REPLACED close code tells that client to go STANDBY (health-
        // poll for a vacant slot) instead of re-helloing — an immediate
        // re-hello would kick the new peer right back, and two open tabs
        // would fight over the slot forever.
        () => {
          try {
            ws.close(PEER_REPLACED_CLOSE_CODE, PEER_REPLACED_CLOSE_REASON);
          } catch {}
        },
      );
      peerGen = bridge.peerGeneration();
      try {
        sendBridgeMessage(ws, { type: 'hello-ack', protocol: 1, bridgeVersion: bridge.version, maxFrameBytes: bridge.maxFrameBytes }, undefined, bridge.maxFrameBytes);
      } catch {
        // Socket died between hello and ack — the close handler unwinds.
      }
      bridge.broadcastConsumerPresence();
      return;
    }
    const isUnregistered = !helloed;
    if (isUnregistered) return;
    bridge.handleSandboxMessage(msg, peerGen);
  });

  ws.on('close', () => {
    liveness.stop();
    disconnect?.();
    disconnect = null;
    consumer?.detach();
    consumer = null;
  });
  ws.on('error', () => {});
}

// ── Worker-relay consumer session (transport-agnostic) ───────────────────

/**
 * One attached worker-relay consumer (the Node `connectRemoteSandbox`
 * client). Transport-agnostic — `attachPeer` adapts it onto a `ws` socket;
 * tests drive `handleMessage` directly.
 */
export interface ConsumerSession {
  /** The assigned client session ID for this consumer. */
  readonly clientSessionId: string;
  /** Handle one parsed message from the consumer. */
  handleMessage(msg: BridgeMessage): void;
  /** Detach transport-level subscriptions on temporary socket close without tombstoning the session. */
  detach(): void;
  /** Tear down every subscription this consumer registered. */
  dispose(): void;
}

/**
 * Create a consumer session over `send`. Correlation ids/subIds on this leg
 * are CONSUMER-minted and echoed verbatim; the bridge core mints its own ids
 * for the peer leg (`dispatchWorkerOp` / `subscribeWorker`), so the two legs'
 * id spaces never mix.
 */
export function createConsumerSession(
  bridge: Bridge,
  send: (msg: BridgeMessage) => void,
  initialSessionId?: string,
): ConsumerSession {
  let clientSessionId = initialSessionId ?? randomUUID();
  let disposed = false;
  let registered = false;
  let ownsWorkerPort = false;
  let workerSession: WorkerSessionLease | null = null;
  /** consumer subId → bridge-side unsubscribe. */
  const subs = new Map<string, () => void>();
  /** Tags the operations this socket dispatches. */
  const socketIdentity = {};
  let attachedFromPriorHost = false;
  let verifiedCurrentHost = false;
  let docValueEncoding = resolveConsumerDocEncoding(undefined);
  let rtdbSnapshotEncoding = resolveConsumerRtdbEncoding(undefined);
  /** Unregisters the reads this consumer's tab announced (`tab-tools.ts`). */
  let leaveTabTools: (() => void) | null = null;

  function stopTabTools(): void {
    leaveTabTools?.();
    leaveTabTools = null;
  }

  function detach(): void {
    stopTabTools();
    const retainedSession = workerSession;
    const hasRetainedSession = retainedSession !== null;
    if (hasRetainedSession) {
      disposed = true;
      retainedSession.detach();
      return;
    }
    const hasNoRegistration = !registered;
    if (hasNoRegistration) return;
    for (const unsubscribe of subs.values()) unsubscribe();
    subs.clear();
    // A client may already have re-attached this session on a new socket; this
    // socket's close then settles only its own operations, and runs no
    // onDisconnect operations the re-attached client registered (ADR-0019).
    const ownsSession = bridge.consumers.get(clientSessionId)?.send === send;
    if (ownsSession) {
      bridge.interruptConsumer(clientSessionId, socketIdentity);
      return;
    }
    bridge.detachConsumer(clientSessionId, socketIdentity);
  }

  function dispose(): void {
    disposed = true;
    stopTabTools();
    const retainedSession = workerSession;
    const hasRetainedSession = retainedSession !== null;
    if (hasRetainedSession) {
      retainedSession.close();
      return;
    }
    // A rejected attachment has not acquired ownership of this client ID.
    const hasNoRegistration = !registered;
    if (hasNoRegistration) return;
    for (const unsubscribe of subs.values()) unsubscribe();
    subs.clear();
    bridge.disconnectConsumer(clientSessionId);
    bridge.consumers.unregister(clientSessionId);
    bridge.broadcastConsumerPresence();
  }

  function handleMessage(msg: BridgeMessage): void {
    const isStaleConnection = workerSession !== null && !workerSession.isCurrent();
    if (isStaleConnection) return;
    if (disposed) {
      const isOperation = msg.type === 'worker-op';
      if (isOperation) {
        send({
          type: 'worker-res',
          id: msg.id,
          clientSessionId,
          ok: false,
          error: { code: 'app/app-deleted', message: 'Firebase App was deleted' },
        });
      }
      return;
    }
    bridge.consumers.touch(clientSessionId);
    switch (msg.type) {
      case 'attach': {
        const attachMsg = msg;
        docValueEncoding = resolveConsumerDocEncoding(attachMsg.capabilities);
        rtdbSnapshotEncoding = resolveConsumerRtdbEncoding(attachMsg.capabilities);
        ownsWorkerPort = attachMsg.transport === 'worker-port';
        if (ownsWorkerPort) {
          const hasHostIdentity = typeof attachMsg.hostInstanceId === 'string' && attachMsg.hostInstanceId.length > 0;
          const changedHost = hasHostIdentity && attachMsg.hostInstanceId !== bridge.instanceId;
          attachedFromPriorHost = changedHost;
          verifiedCurrentHost = hasHostIdentity && attachMsg.hostInstanceId === bridge.instanceId;
          let resumeToken = attachMsg.resumeToken;
          if (changedHost) resumeToken = undefined;
          workerSession = bridge.workerSessions.attach(resumeToken);
          clientSessionId = workerSession.clientSessionId;
        }
        const requestedClientId = attachMsg.clientSessionId;
        const requestedAlias = attachMsg.sessionId;
        const mayResumeClientId = !ownsWorkerPort && requestedClientId !== undefined;
        const mayResumeAlias = !ownsWorkerPort && requestedAlias !== undefined;
        if (mayResumeClientId) {
          clientSessionId = requestedClientId;
        } else if (mayResumeAlias) {
          clientSessionId = requestedAlias;
        }
        bridge.consumers.register({
          clientSessionId,
          platform: attachMsg.clientInfo?.platform ?? 'node',
          deviceLabel: attachMsg.clientInfo?.deviceLabel,
          connectedAt: Date.now(),
          lastSeen: Date.now(),
          activeLens: { mode: 'app-session' },
          send,
        });
        registered = true;
        send({
          type: 'attach-ack',
          protocol: 1,
          capabilities: bridge.peerCapabilities(),
          projectKey: bridge.projectKey,
          bridgeVersion: bridge.version,
          peerConnected: bridge.isSandboxConnected(),
          sandboxConnected: bridge.isSandboxConnected(),
          serveVersion: cliVersion(),
          clientSessionId,
          sessionId: clientSessionId,
          resumeToken: workerSession?.resumeToken,
          hostInstanceId: bridge.instanceId,
          maxFrameBytes: bridge.maxFrameBytes,
        });
        bridge.broadcastConsumerPresence();
        return;
      }
      case 'remote-set-lens': {
        const frame = msg;
        const result = bridge.consumers.setLens(frame.clientSessionId, frame.lens);
        bridge.broadcastConsumerPresence();
        const needsAcknowledgement = Boolean(frame.id);
        if (needsAcknowledgement) {
          const acknowledgement: RemoteSetLensAckFrame = {
            type: 'remote-set-lens-ack',
            id: frame.id,
            clientSessionId: frame.clientSessionId,
            ...result,
          };
          send(acknowledgement);
        }
        return;
      }
      case 'worker-op': {
        const opSessionId = clientSessionId;
        const opPayload = stampWorkerOpPayload(msg.op, docValueEncoding, rtdbSnapshotEncoding);
        bridge.dispatchWorkerOp(opPayload, opSessionId, socketIdentity).then(
          (value) => send({ type: 'worker-res', id: msg.id, clientSessionId: opSessionId, ok: true, value }),
          (
            err: Error & {
              code?: string;
              denialContext?: unknown;
              envelope?: unknown;
              aiEnvelope?: unknown;
            },
          ) => {
            const error: WorkerResFrame['error'] = { code: err.code ?? 'unknown', message: err.message };
            const hasDenialContext = err.denialContext !== undefined;
            if (hasDenialContext) error.denialContext = err.denialContext;
            const hasEnvelope = err.envelope !== undefined;
            if (hasEnvelope) error.envelope = err.envelope;
            const hasAiEnvelope = err.aiEnvelope !== undefined;
            if (hasAiEnvelope) error.aiEnvelope = err.aiEnvelope;
            send({
              type: 'worker-res',
              id: msg.id,
              clientSessionId: opSessionId,
              ok: false,
              error,
            });
          },
        );
        return;
      }
      case 'worker-message': {
        const usesLegacyRelay = !ownsWorkerPort;
        if (usesLegacyRelay) return;
        const deletesApp = msg.message.t === 'disconnect';
        if (deletesApp) workerSession?.retire();
        try {
          const forwarded = stampWorkerPortMessage(msg.message, {
            docValueEncoding,
            rtdbSnapshotEncoding,
            attachedFromPriorHost,
            verifiedCurrentHost,
          });
          bridge.forwardWorkerMessage(forwarded, clientSessionId);
        } catch (cause) {
          const error = serializeError(cause);
          const request = msg.message;
          const isSubscription = request.t === 'sub';
          const hasRequestId = 'id' in request;
          if (isSubscription) {
            send({
              type: 'worker-message-result', clientSessionId,
              message: { t: 'snap', subId: request.subId, value: { __error: error } },
            });
          } else if (hasRequestId) {
            send({
              type: 'worker-message-result', clientSessionId,
              message: { t: 'res', id: request.id, ok: false, error },
            });
          }
        }
        return;
      }
      case 'worker-sub': {
        const isAlreadySubscribed = subs.has(msg.subId);
        if (isAlreadySubscribed) return;
        const subSessionId = clientSessionId;
        const subPayload = stampWorkerSubPayload(msg.sub, docValueEncoding, rtdbSnapshotEncoding);
        const unsubscribe = bridge.subscribeWorker(
          subPayload,
          (value) => send({ type: 'worker-snap', subId: msg.subId, clientSessionId: subSessionId, value }),
          subSessionId,
        );
        subs.set(msg.subId, unsubscribe);
        return;
      }
      case 'worker-unsub': {
        const unsubscribe = subs.get(msg.subId);
        const isUnsubscribed = unsubscribe === undefined;
        if (isUnsubscribed) return;
        subs.delete(msg.subId);
        unsubscribe();
        return;
      }
      case 'worker-client-disconnect': {
        dispose();
        return;
      }
      case 'ping': {
        send({ type: 'pong', id: msg.id });
        return;
      }
      case 'hello': {
        // An attached tab announces the reads it answers; each announcement replaces the last.
        stopTabTools();
        leaveTabTools = bridge.tabTools.register(send, msg.tools);
        return;
      }
      case 'tool-result': {
        bridge.tabTools.receive(msg);
        return;
      }
      default:
        return; // peer-only or unknown frames — ignore
    }
  }

  return {
    get clientSessionId() {
      return clientSessionId;
    },
    handleMessage,
    detach,
    dispose,
  };
}

export {
  BODY_TOO_LARGE_CODE,
  isBodyTooLarge,
  answerAndClose,
  collectRawBody,
  collectBody,
} from './http-body.js';
