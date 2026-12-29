/**
 * Transport-agnostic remote sandbox client core: request/subscription
 * correlation, operation budgets, event-loop hold accounting, and drop-fate
 * release.
 */
import type {
  AttachFromConsumer,
  BridgeMessage,
  WorkerOpPayload,
  WorkerSubPayload,
} from '../bridge/protocol.js';
import {
  DOC_VALUE_ENCODING_CAPABILITY,
  FUNCTIONS_RTDB_CHILD_DEVICE_LABEL,
  isBridgeMessage,
  NO_SANDBOX_ERROR_MESSAGE,
  RTDB_SNAPSHOT_ENCODING_CAPABILITY,
} from '../bridge/protocol.js';
import { deriveBridgeFrameLimits, normalizeAdvertisedMaxFrameBytes } from '../bridge/frame-limits.js';
import { createOperationBudget } from '../bridge/operation-budget.js';
import { hasValidReplyOutcome, snapshotError } from '../serve/worker/outbound-validation.js';
import type { ReleasedOp } from './held-calls.js';
import {
  DEFAULT_OP_TIMEOUT_MS,
  fateAtDrop,
  noTabError,
  remoteError,
  type RemoteSandboxCore,
  type RemoteTransport,
} from './types.js';
import { versionSkewGuidance as skewGuidance } from './version-skew.js';

/**
 * Transport-agnostic client core: correlation ids/subIds are minted HERE
 * (this leg's id space; the bridge re-mints for the peer leg), pending ops
 * carry a Node-side timeout above the bridge's 30s, and `{ __error }` snap
 * values are routed to the subscription's error handler.
 */
export function createRemoteSandboxCore(
  transport: RemoteTransport,
  opts: {
    serveUrl: string;
    appOrigin?: string;
    opTimeoutMs?: number;
    maxFrameBytes?: number;
    clientInfo?: AttachFromConsumer['clientInfo'];
  },
): RemoteSandboxCore {
  const serveUrl = opts.serveUrl;
  const appOrigin = opts.appOrigin;
  const opTimeoutMs = opts.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;

  const operationBudget = createOperationBudget(deriveBridgeFrameLimits(opts.maxFrameBytes).maxQueuedOperationBytes);
  let opCounter = 0;
  let subCounter = 0;
  let disposed: string | null = null;
  let advertised: readonly string[] = [];

  const pending = new Map<string, ReleasedOp & { timer: ReturnType<typeof setTimeout> }>();
  const subs = new Map<
    string,
    { onSnap: (value: unknown) => void; onError?: (err: Error & { code: string }) => void }
  >();

  let readyResolve!: () => void;
  let readyReject!: (e: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // `ready` may legitimately go unobserved after dispose — never unhandled.
  ready.catch(() => {});

  /**
   * Version-skew guidance (integration-smoke fix). Set once when the
   * `attach-ack`'s `serveVersion` stamp is present AND differs from this
   * client's own @pyric/cli version: an old worker can accept a newer op
   * frame and die mid-handling, which surfaces as a bare timeout — so the
   * mismatch warns ONCE on stderr at attach, and op-timeout errors append
   * the same guidance. Old servers omit the stamp → stays null → silent.
   */
  let versionSkewGuidance: string | null = null;

  function send(msg: BridgeMessage): void {
    transport.send(msg);
  }

  /**
   * Event-loop hold accounting (exit-hang fix): ref the transport while ANY
   * op or subscription is outstanding, unref when the last one settles.
   * Transition-edged so the hooks fire once per busy/idle flip.
   */
  let holdingLoop = false;
  function updateLoopHold(): void {
    const busy = pending.size + subs.size > 0;
    const becameBusy = busy && !holdingLoop;
    const becameIdle = !busy && holdingLoop;
    if (becameBusy) {
      holdingLoop = true;
      transport.ref?.();
    } else if (becameIdle) {
      holdingLoop = false;
      transport.unref?.();
    }
  }

  function op(payload: WorkerOpPayload): Promise<unknown> {
    const disposalReason = disposed;
    const isDisposed = disposalReason !== null && disposalReason.length > 0;
    if (isDisposed) {
      return Promise.reject(remoteError('unavailable', disposalReason));
    }
    const id = `rop-${opCounter + 1}`;
    const message: BridgeMessage = { type: 'worker-op', id, op: payload };
    const reservation = operationBudget.reserve(message);
    const isRefused = !reservation.accepted;
    if (isRefused) {
      return Promise.reject(remoteError(reservation.error.code, reservation.error.message));
    }
    opCounter += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const isPending = pending.has(id);
        if (isPending) {
          pending.delete(id);
          updateLoopHold();
          const hasVersionGuidance = Boolean(versionSkewGuidance);
          reject(
            remoteError(
              'deadline-exceeded',
              `remote sandbox op timed out after ${opTimeoutMs}ms (op: ${payload.method}). Is pyric sandbox still running?` +
                // A version-skewed old worker accepts frames it cannot
                // handle and never responds — a timeout is its signature.
                (hasVersionGuidance ? ` ${versionSkewGuidance}` : ''),
            ),
          );
        }
      }, opTimeoutMs);
      pending.set(id, { payload, resolve, reject, timer });
      updateLoopHold();
      try {
        send(message);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        updateLoopHold();
        const isError = err instanceof Error;
        reject(
          remoteError(
            'unavailable',
            `failed to send op to serve: ${isError ? err.message : String(err)}`,
          ),
        );
      }
    }).finally(reservation.release);
  }

  function subscribe(
    sub: WorkerSubPayload,
    onSnap: (value: unknown) => void,
    onError?: (err: Error & { code: string }) => void,
  ): () => void {
    const disposalReason = disposed;
    const isDisposed = disposalReason !== null && disposalReason.length > 0;
    if (isDisposed) throw remoteError('unavailable', disposalReason);
    const subId = `rsub-${++subCounter}`;
    subs.set(subId, { onSnap, onError });
    updateLoopHold();
    send({ type: 'worker-sub', subId, sub });
    return () => {
      const wasUnregistered = !subs.delete(subId);
      if (wasUnregistered) return;
      updateLoopHold();
      const isConnected = !disposed;
      if (isConnected) {
        try {
          send({ type: 'worker-unsub', subId });
        } catch {}
      }
    };
  }

  function handleMessage(msg: BridgeMessage): void {
    const isUnknownMessage = !isBridgeMessage(msg);
    if (isUnknownMessage) return;
    switch (msg.type) {
      case 'attach-ack': {
        // Version-skew stamp: warn ONCE when the serve process runs a
        // different @pyric/cli version (absent stamp = old server = silent).
        const guidance = versionSkewGuidance === null
          ? skewGuidance(msg.serveVersion, 'Restart pyric sandbox and reload the browser tab.')
          : null;
        if (guidance !== null) {
          versionSkewGuidance = guidance;
          process.stderr.write(`pyric: ${versionSkewGuidance}\n`);
        }
        advertised = Array.isArray(msg.capabilities) ? msg.capabilities.filter(item => typeof item === 'string') : [];
        const advertisedLimit = normalizeAdvertisedMaxFrameBytes(msg.maxFrameBytes);
        if (advertisedLimit !== undefined) {
          operationBudget.setLimit(deriveBridgeFrameLimits(advertisedLimit).maxQueuedOperationBytes);
        }
        const hasPeer = msg.peerConnected;
        if (hasPeer) readyResolve();
        else readyReject(noTabError(serveUrl, appOrigin));
        return;
      }
      case 'worker-res': {
        const call = pending.get(msg.id);
        const isLateReply = call === undefined;
        if (isLateReply) return;
        clearTimeout(call.timer);
        pending.delete(msg.id);
        updateLoopHold();
        const hasInvalidOutcome = !hasValidReplyOutcome(msg);
        if (hasInvalidOutcome) {
          call.reject(remoteError('unavailable', 'The sandbox sent a malformed operation reply. The operation may have completed; check state before retrying.'));
          return;
        }
        const succeeded = msg.ok;
        if (succeeded) {
          call.resolve(msg.value);
        } else {
          const code = msg.error?.code ?? 'unknown';
          let message = msg.error?.message ?? 'unknown sandbox error';
          // Enrich the bridge's generic no-peer error with actionable guidance.
          const hasNoSandbox = message === NO_SANDBOX_ERROR_MESSAGE;
          const hasUnknownMethod = /^Unknown method:/.test(message);
          if (hasNoSandbox) {
            message = noTabError(serveUrl, appOrigin).message;
          } else if (hasUnknownMethod) {
            // Version skew: a live tab whose SharedWorker predates this op.
            // Other open pages of this origin keep the old worker alive.
            message +=
              '. The running sandbox may predate this feature. Restart pyric sandbox ' +
              'and close other open pages of this origin, then reload.';
          }
          call.reject(remoteError(code, message, msg.error?.denialContext, msg.error?.envelope));
        }
        return;
      }
      case 'worker-snap': {
        const sub = subs.get(msg.subId);
        const isUnsubscribed = sub === undefined;
        if (isUnsubscribed) return;
        const payload = snapshotError(msg);
        const hasListenerError = payload !== undefined;
        if (hasListenerError) {
          subs.delete(msg.subId);
          updateLoopHold();
          const isConnected = !disposed;
          if (isConnected) {
            try {
              send({ type: 'worker-unsub', subId: msg.subId });
            } catch {}
          }
          const err = remoteError(payload.code, payload.message, payload.denialContext, payload.envelope);
          const onError = sub.onError;
          const hasErrorHandler = onError !== undefined;
          if (hasErrorHandler) onError(err);
          else console.error('pyric remote sandbox: uncaught error in subscription:', err);
          return;
        }
        try {
          sub.onSnap(msg.value);
        } catch {
          // Consumer callback failures must not break the relay loop.
        }
        return;
      }
      case 'ping': {
        send({ type: 'pong', id: msg.id });
        return;
      }
      default:
        return;
    }
  }

  function dispose(reason?: string, code = 'unavailable'): void {
    const isDisposed = Boolean(disposed);
    if (isDisposed) return;
    disposed = reason ?? 'remote sandbox connection closed';
    const err = remoteError(code, disposed);
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      // A sent onDisconnect never settles, as on a drop: @firebase/database
      // ends a closed connection through repoInterrupt, which clears its
      // request callbacks. The presence sample leaves it without a handler.
      const isForgotten = fateAtDrop(call.payload) === 'forget';
      if (!isForgotten) call.reject(err);
    }
    pending.clear();
    subs.clear();
    updateLoopHold();
    readyReject(err); // no-op if already settled
  }

  function releaseInFlight(lostMessage: string): ReleasedOp[] {
    const isDisposed = Boolean(disposed);
    if (isDisposed) return [];
    disposed = lostMessage;
    const lost = remoteError('unavailable', lostMessage);
    const released: ReleasedOp[] = [];
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      const fate = fateAtDrop(call.payload);
      if (fate === 'resend') released.push({ payload: call.payload, resolve: call.resolve, reject: call.reject });
      else if (fate === 'disconnect') call.reject(new Error('disconnect'));
      else if (fate === 'fail') call.reject(lost);
      // 'forget': a sent onDisconnect never settles, as on Firebase.
    }
    pending.clear();
    subs.clear();
    updateLoopHold();
    readyReject(lost); // no-op if already settled
    return released;
  }

  /** Transport failure ends active listeners; explicit client close remains silent. */
  function fail(reason: string, code = 'unavailable'): void {
    const listeners = [...subs.values()];
    dispose(reason, code);
    const error = remoteError(code, reason);
    for (const listener of listeners) {
      try { listener.onError?.(error); } catch { /* One callback cannot retain other listeners. */ }
    }
  }

  const attachClientInfo: AttachFromConsumer['clientInfo'] =
    opts.clientInfo ??
    (process.env.PYRIC_FUNCTIONS_RTDB_CHILD === '1'
      ? { platform: 'node', deviceLabel: FUNCTIONS_RTDB_CHILD_DEVICE_LABEL }
      : undefined);

  return {
    handleMessage,
    fail,
    start: () =>
      send({
        type: 'attach', protocol: 1, capabilities: [DOC_VALUE_ENCODING_CAPABILITY, RTDB_SNAPSHOT_ENCODING_CAPABILITY],
        ...(attachClientInfo !== undefined ? { clientInfo: attachClientInfo } : {}),
      }),
    capabilities: () => advertised,
    ready,
    channel: { op, subscribe },
    dispose,
    releaseInFlight,
  };
}
