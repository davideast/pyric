/**
 * Eager WebSocket connection to `pyric sandbox --bridge`: host discovery,
 * session-token handshake, attach negotiation, heartbeat liveness, and
 * clean teardown if the transport closes during the attach window (#1268).
 */
import { Socket } from 'node:net';
import { WebSocket } from 'ws';
import { hasValidAttachFields } from '../bridge/attach-validation.js';
import {
  bridgeFrameLimitMessage,
  bridgeRequestLimitError,
  normalizeAdvertisedMaxFrameBytes,
} from '../bridge/frame-limits.js';
import { encodeBridgeMessage } from '../bridge/frame-output.js';
import {
  isBridgeMessage,
  MAX_BRIDGE_FRAME_BYTES,
  STORAGE_BYTE_ROUTE_CAPABILITY,
} from '../bridge/protocol.js';
import {
  resolveLoopbackTlsTrustForTarget,
  resolveSessionTokenForTarget,
} from '../serve/local-session-token.js';
import type { RemoteByteRoute } from 'pyric/storage/internal';
import { createRemoteSandboxCore } from './core.js';
import { byteRouteAt, createRemoteSandboxHandle } from './handle.js';
import { watchHostLiveness, type HostLiveness } from './host-liveness.js';
import { honorsCertificatePin, isTrustedOrigin, tlsOptionsFor } from './loopback-tls.js';
import { resolveRemoteHost } from './resolve-host.js';
import {
  ATTACH_TIMEOUT_MS,
  CONNECTION_LOST,
  REFUSED_CODE,
  remoteError,
  type ConnectRemoteSandboxOptions,
  type RemoteSandbox,
} from './types.js';

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(remoteError('deadline-exceeded', message)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function waitForSocketOpen(ws: WebSocket, wsUrl: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      ws.off('open', onOpen);
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    const onOpen = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(remoteError('unavailable', `failed to connect to ${wsUrl}: ${err.message}`));
    };
    const onClose = (code: number): void => {
      cleanup();
      const refused = code === 1008;
      reject(
        remoteError(
          refused ? REFUSED_CODE : 'unavailable',
          refused
            ? 'remote sandbox connection closed by the host for a policy violation'
            : `remote sandbox connection closed before open to ${wsUrl} (code ${code})`,
        ),
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      try {
        ws.terminate();
      } catch {}
      reject(remoteError('deadline-exceeded', `timed out connecting to ${wsUrl}`));
    }, ATTACH_TIMEOUT_MS);
    ws.once('open', onOpen);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
}

/**
 * Discover the running `pyric sandbox --bridge`, attach to its bridge WS as a
 * worker-relay CONSUMER (never a peer — attaching cannot kick the browser
 * tab out of last-connection-wins), and return the typed remote handle.
 *
 * Fails fast when no serve is discoverable or no browser tab is connected —
 * there is deliberately no in-process fallback.
 */
export async function connectRemoteSandbox(
  options: ConnectRemoteSandboxOptions = {},
): Promise<RemoteSandbox> {
  const cwd = options.cwd ?? process.cwd();

  // Two URLs on purpose: `serveUrl` is the CANONICAL display URL that lands in
  // "open <url>" guidance — it MUST match the origin serve's banner/auto-open
  // use (`http://localhost:<port>` for the default host), or a user following
  // the guidance opens a DIFFERENT browser origin (127.0.0.1 vs localhost →
  // separate SharedWorkers → split sandboxes). `wsBase` is connectivity: the
  // literal loopback family the health probe actually reached.
  const { serveUrl, wsBase, token: hostToken, maxFrameBytes: hostMaxFrameBytes } = await resolveRemoteHost({
    cwd,
    url: options.url,
    configuredUrl: options.configuredUrl,
    instanceId: options.instanceId,
    discover: options.discover,
    probe: options.probe,
    warn: options.warn,
  });

  let activeMaxFrameBytes = normalizeAdvertisedMaxFrameBytes(hostMaxFrameBytes) ?? MAX_BRIDGE_FRAME_BYTES;

  const wsUrl = `${wsBase.replace(/^http/, 'ws')}/__pyric/sandbox`;
  const resolvedToken = resolveSessionTokenForTarget({
    explicitToken: options.sessionToken ?? hostToken,
    url: wsBase,
    cwd,
  });
  // The trust covers its own origin only; a socket elsewhere verifies as usual.
  const candidateTrust =
    options.trust ??
    (wsUrl.startsWith('wss://') && honorsCertificatePin()
      ? resolveLoopbackTlsTrustForTarget({ cwd, url: wsBase })
      : undefined);
  const trust = candidateTrust !== undefined && isTrustedOrigin(candidateTrust, wsUrl) ? candidateTrust : undefined;
  const tls = trust === undefined ? {} : tlsOptionsFor(trust);
  const ws = new WebSocket(wsUrl, {
    maxPayload: activeMaxFrameBytes,
    ...tls,
    ...(resolvedToken !== undefined ? { headers: { 'x-pyric-session-token': resolvedToken } } : {}),
  });

  // Event-loop hold (exit-hang fix): `ws` exposes no ref/unref of its own —
  // reach the underlying net.Socket (present once connected). Unref'ing only
  // changes loop-exit accounting, never delivery: while ANY pending op or
  // live subscription holds a ref (the core's updateLoopHold), frames flow
  // normally; when idle, a finished script exits instead of hanging.
  const wsSocket = (): Socket | undefined => {
    const hasUnderlyingSocket = '_socket' in ws;
    if (hasUnderlyingSocket) {
      const socket = ws._socket;
      const isNetworkSocket = socket instanceof Socket;
      if (isNetworkSocket) return socket;
    }
    return;
  };

  let attached = false;
  let closedByClient = false;
  let lossReported = false;
  let transportClosed = false;
  let closeReason: string | undefined;
  let closeCode: string | undefined;

  const core = createRemoteSandboxCore(
    {
      send(msg) {
        const payload = encodeBridgeMessage(msg, activeMaxFrameBytes);
        const exceedsFrameLimit = payload === undefined;
        if (exceedsFrameLimit) {
          const error = bridgeRequestLimitError(activeMaxFrameBytes);
          // Deliver local refusal through the same owner that settles replies and releases work.
          const isOperation = msg.type === 'worker-op';
          if (isOperation) {
            core.handleMessage({ type: 'worker-res', id: msg.id, ok: false, error });
            return;
          }
          const isSubscription = msg.type === 'worker-sub';
          if (isSubscription) {
            core.handleMessage({ type: 'worker-snap', subId: msg.subId, value: { __error: error } });
            return;
          }
          throw remoteError(error.code, error.message);
        }
        ws.send(payload, (err) => {
          if (err) loseConnection(`remote sandbox connection failed: ${err.message}`);
        });
      },
      ref: () => wsSocket()?.ref(),
      unref: () => wsSocket()?.unref(),
    },
    { serveUrl, appOrigin: options.appOrigin, opTimeoutMs: options.opTimeoutMs, maxFrameBytes: activeMaxFrameBytes },
  );

  // A connection lost after the attach is handed to `onConnectionLost` once,
  // with listeners left quiet for its resubscription; one lost before the
  // attach, or with no such caller, ends the listeners as before.
  const loseConnection = (reason: string): void => {
    closeReason ??= reason;
    const onConnectionLost = options.onConnectionLost;
    const isReconnectable = attached && !closedByClient && onConnectionLost !== undefined;
    if (!isReconnectable) {
      core.fail(reason);
      return;
    }
    // RTDB writes and reads go to the caller to send again, as the SDK does;
    // every other op in flight fails once, unreplayed, since the host may
    // already have applied it.
    const resend = core.releaseInFlight(CONNECTION_LOST);
    if (lossReported) return;
    lossReported = true;
    onConnectionLost(reason, resend);
  };

  const applyReceiverMaxPayload = (maxPayload: number): void => {
    const receiver = (ws as unknown as { _receiver?: { _maxPayload?: number } })._receiver;
    if (receiver !== undefined && typeof receiver._maxPayload === 'number') {
      receiver._maxPayload = maxPayload;
    }
  };

  let liveness: HostLiveness | undefined;
  let silenceReason: string | undefined;
  ws.on('message', (raw) => {
    liveness?.heard();
    const rawBytes = Array.isArray(raw)
      ? raw.reduce((sum, part) => sum + part.byteLength, 0)
      : raw.byteLength;
    if (rawBytes > activeMaxFrameBytes) {
      const message = bridgeFrameLimitMessage(activeMaxFrameBytes);
      core.fail(message);
      ws.close(1009, message);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString());
    } catch {
      core.fail('The remote sandbox sent invalid JSON. Requests already sent may have completed; check state before retrying.');
      ws.close();
      return;
    }
    const msg = parsed;
    const isUnrecognizedFrame = !isBridgeMessage(msg);
    if (isUnrecognizedFrame) {
      core.fail('The remote sandbox sent an unrecognized reply envelope. Requests already sent may have completed; check state before retrying.');
      ws.close();
      return;
    }
    const hasInvalidResponseId = msg.type === 'worker-res' && typeof msg.id !== 'string';
    const hasInvalidSubscriptionId = msg.type === 'worker-snap' && typeof msg.subId !== 'string';
    const hasInvalidCorrelation = hasInvalidResponseId || hasInvalidSubscriptionId;
    if (hasInvalidCorrelation) {
      core.fail('The remote sandbox sent an invalid reply correlation. Requests already sent may have completed; check state before retrying.');
      ws.close();
      return;
    }
    const isUnsupportedProtocol = msg.type === 'attach-ack' && msg.protocol !== 1;
    if (isUnsupportedProtocol) {
      core.fail('The remote sandbox uses an unsupported bridge protocol. Expected version 1.');
      ws.close();
      return;
    }
    const hasMalformedAttachment = msg.type === 'attach-ack' && !hasValidAttachFields(msg);
    if (hasMalformedAttachment) {
      core.fail('The remote sandbox sent a malformed attachment acknowledgment.');
      ws.close();
      return;
    }
    if (msg.type === 'attach-ack') {
      const advertisedLimit = normalizeAdvertisedMaxFrameBytes(msg.maxFrameBytes);
      if (advertisedLimit !== undefined) {
        activeMaxFrameBytes = advertisedLimit;
        applyReceiverMaxPayload(advertisedLimit);
      }
    }
    core.handleMessage(msg);
  });

  ws.on('close', (code) => {
    liveness?.stop();
    transportClosed = true;
    // A policy close (1008) is the host refusing this client, not a restart:
    // it is final, as ADR 0019 rules, so retrying would only be refused again.
    // Its `permission-denied` code tells the lazy handle not to retry.
    const isPolicyClose = code === 1008;
    if (isPolicyClose) {
      closeCode = REFUSED_CODE;
      closeReason = 'remote sandbox connection closed by the host for a policy violation';
      core.fail(closeReason, REFUSED_CODE);
      return;
    }
    loseConnection(silenceReason ?? 'remote sandbox connection closed (serve stopped or connection lost)');
  });
  ws.on('error', (err) => {
    transportClosed = true;
    loseConnection(`remote sandbox connection failed: ${err.message}`);
  });

  await waitForSocketOpen(ws, wsUrl);
  // Idle default: an open-but-idle connection must not pin the event
  // loop (both the eager and lazy `remoteSandbox` paths come through
  // here). The core re-refs while ops/subs are outstanding.
  wsSocket()?.unref();

  core.start();
  try {
    await withTimeout(core.ready, ATTACH_TIMEOUT_MS, `timed out attaching to the bridge at ${wsUrl}`);
  } catch (err) {
    try {
      ws.terminate();
    } catch {}
    throw err;
  }

  // If the socket closed or entered CLOSING between `attach-ack` resolving
  // `core.ready` and this resumption, reject instead of returning a dead
  // handle whose close event already fired without invoking `onConnectionLost` (#1268).
  if (transportClosed || ws.readyState !== WebSocket.OPEN) {
    const code = closeCode ?? 'unavailable';
    const reason =
      closeReason ?? silenceReason ?? 'remote sandbox connection closed (serve stopped or connection lost)';
    core.fail(reason, code);
    try {
      ws.terminate();
    } catch {}
    throw remoteError(code, reason);
  }

  attached = true;
  // Pings go straight to the socket: they bypass the operation budget and
  // never ref it, so an idle script still exits. A silent host is a drop.
  const startHeartbeat = (): HostLiveness =>
    watchHostLiveness({
      send: (message) =>
        ws.send(JSON.stringify(message), (err) => {
          if (err) loseConnection(`remote sandbox connection failed: ${err.message}`);
        }),
      onSilent: (timeoutMs) => {
        silenceReason = `the remote sandbox sent nothing for ${timeoutMs / 1000}s`;
        ws.terminate();
      },
    });
  liveness = startHeartbeat();

  // A host with a byte route takes Storage bytes over HTTP, authorized by the
  // session token its init.json hands a local process.
  const offersByteRoute = core.capabilities().includes(STORAGE_BYTE_ROUTE_CAPABILITY);
  const byteRoute: RemoteByteRoute | undefined = offersByteRoute
    ? byteRouteAt(wsBase, trust, resolvedToken)
    : undefined;
  return createRemoteSandboxHandle({
    serveUrl,
    channel: { ...core.channel, byteRoute: async () => byteRoute },
    close() {
      closedByClient = true;
      liveness?.stop();
      core.dispose('remote sandbox connection closed by the client');
      try {
        ws.close();
      } catch {}
    },
  });
}
