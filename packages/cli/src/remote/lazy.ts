/**
 * Lazy, reconnecting remote sandbox handle (`remoteSandbox` /
 * `createLazyRemoteSandbox`) implementing ADR-0019 backoff, resubscription,
 * held-call flushing, and guards against attach/drop races (#1268).
 */
import type { WorkerSubPayload } from '../bridge/protocol.js';
import { connectRemoteSandbox } from './connect.js';
import { createRemoteSandboxHandle } from './handle.js';
import { createHeldCalls, type ReleasedOp } from './held-calls.js';
import {
  fateAtDrop,
  REFUSED_CODE,
  remoteError,
  type ConnectRemoteSandboxOptions,
  type LazyRemoteSandbox,
  type RemoteSandbox,
  type RemoteSandboxChannel,
} from './types.js';

/**
 * Synchronous construction, lazy connection — the ambient-init seam.
 *
 * `@pyric/cli/register` installs this behind the
 * `Symbol.for('pyric.remote.sandboxFactory')` global so `pyric-admin`'s bare
 * `initializeApp()` can mint a full branded handle without awaiting anything.
 * The wire connection (discovery → WS attach) happens on the FIRST op (or
 * `ready` access), so the existing fail-fast — "no browser tab is connected —
 * open <url>" — surfaces on first use instead of at construction. A failed
 * connect is NOT latched: the next op retries, matching the error's own
 * "…and retry" guidance. `connectRemoteSandbox` (eager) is unchanged.
 *
 * A connection the host drops (a hosted dev server restarting on the same
 * url) is a lost connection, not a stopped sandbox. The handle reconnects with
 * backoff and resubscribes live listeners. RTDB writes and reads in flight at
 * the drop are sent again after the listeners, with no deadline; other calls
 * in flight fail once with `unavailable`. A call issued while the connection
 * is lost waits up to 10 seconds from its issue for the reconnect and is then
 * sent once; past that it fails with `unavailable`, unsent. A host that
 * refuses this client (a policy close) is final: waiting calls fail with
 * `permission-denied`. `close()` fails every waiting call and sends none.
 */
export function remoteSandbox(options: ConnectRemoteSandboxOptions = {}): LazyRemoteSandbox {
  return createLazyRemoteSandbox(
    (onConnectionLost) => connectRemoteSandbox({ ...options, onConnectionLost }),
    options,
  );
}

/** Longest wait between reconnects. */
const RECONNECT_MAX_DELAY_MS = 5_000;

/** The wait before reconnect attempt `attempt` (from 0): ADR 0019's schedule, 250 ms doubling to 5 s, with jitter. */
function reconnectDelay(attempt: number): number {
  const base = Math.min(RECONNECT_MAX_DELAY_MS, 250 * 2 ** attempt);
  const jitter = Math.random() * Math.min(250, base / 10);
  return Math.min(RECONNECT_MAX_DELAY_MS, base + jitter);
}

/**
 * A listener on the lazy handle. `detach` is its subscription on the current
 * connection, if any; `last` is the value it last delivered, and `resumed`
 * marks the first value after a resubscription, which is not raised again
 * when it equals `last`.
 */
interface LazySubscription {
  sub: WorkerSubPayload;
  onSnap: (value: unknown) => void;
  onError?: (err: Error & { code: string }) => void;
  detach: (() => void) | null;
  last: { value: unknown } | null;
  resumed: boolean;
}

function isSameValue(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function deliverSnapshot(subscription: LazySubscription, value: unknown): void {
  const last = subscription.last;
  const isRepeat = subscription.resumed && last !== null && isSameValue(last.value, value);
  subscription.resumed = false;
  subscription.last = { value };
  if (isRepeat) return;
  subscription.onSnap(value);
}

function asRemoteError(err: unknown): Error & { code: string } {
  const hasCode = err instanceof Error && 'code' in err;
  if (hasCode) return err as Error & { code: string };
  return remoteError('unavailable', String(err));
}

/** The error every call gets once the lazy handle is closed. */
function closedByClientError(): Error & { code: string } {
  return remoteError('unavailable', 'remote sandbox connection closed by the client');
}

function resentCalls(count: number): string {
  if (count === 1) return ' 1 call in flight waits to be sent again.';
  return ` ${count} calls in flight wait to be sent again.`;
}

/** The one warning a drop logs, naming the calls in flight that wait to be sent again. */
function connectionLostWarning(reason: string, serveUrl: string, resent: number): string {
  const hasResent = resent > 0;
  if (!hasResent) {
    return `pyric: ${reason} at ${serveUrl}; calls wait up to 10 seconds for it, and live listeners reconnect when the host answers.`;
  }
  return (
    `pyric: ${reason} at ${serveUrl}; calls wait up to 10 seconds for it, calls in flight are sent again, ` +
    `and live listeners reconnect when the host answers.${resentCalls(resent)}`
  );
}

/**
 * The lazy wrapper with the connect function injected — the test seam
 * (tests inject a fake connect; production injects `connectRemoteSandbox`).
 * `connect` receives the callback its connection reports a loss through,
 * with the calls in flight to send again on the next connection.
 */
export function createLazyRemoteSandbox(
  connect: (onConnectionLost: (reason: string, resend?: ReleasedOp[]) => void) => Promise<RemoteSandbox>,
  options: { url?: string; configuredUrl?: string; warn?: (message: string) => void } = {},
): LazyRemoteSandbox {
  /** The connect in progress, or the one that attached. */
  let inner: Promise<RemoteSandbox> | null = null;
  /** The attached connection, while it lasts. */
  let current: RemoteSandbox | null = null;
  let everAttached = false;
  let lastAttemptFailure: string | undefined;
  let connection = 0;
  let closed = false;
  const subscriptions = new Set<LazySubscription>();
  const held = createHeldCalls({ lastAttempt: () => lastAttemptFailure });
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;

  function ensure(): Promise<RemoteSandbox> {
    if (closed) return Promise.reject(closedByClientError());
    if (!inner) {
      connection += 1;
      const id = connection;
      let lostBeforeAttach = false;
      const attempt = connect((reason, resend = []) => {
        lostBeforeAttach = true;
        connectionLost(id, reason, resend);
      }).then(
        (h) => attached(id, h, lostBeforeAttach),
        (err) => attemptFailed(id, err),
      );
      if (!lostBeforeAttach && id === connection) inner = attempt;
      return attempt;
    }
    return inner;
  }

  /** Subscriptions attach first, then held calls go: the ones in flight at the drop, then the rest in issue order. */
  function attached(id: number, h: RemoteSandbox, lostBeforeAttach: boolean): RemoteSandbox {
    if (closed) {
      h.close();
      throw closedByClientError();
    }
    // If this connection already reported a loss before `.then(attached)` ran
    // (or was superseded by a newer attempt), never install it as `current` or
    // flush held calls onto the dead handle (#1268).
    if (lostBeforeAttach || id !== connection) {
      if (id === connection) inner = null;
      try {
        h.close();
      } catch {}
      if (everAttached && !closed) scheduleReconnect();
      throw remoteError('unavailable', 'remote sandbox connection closed before attach completed');
    }
    cancelReconnect();
    // Discovery resolved the real URL — reflect it on the outer handle.
    (handle as { serveUrl: string }).serveUrl = h.serveUrl;
    reconnectAttempt = 0;
    lastAttemptFailure = undefined;
    everAttached = true;
    current = h;
    for (const subscription of subscriptions) attach(subscription, h);
    held.flush(h.channel);
    return h;
  }

  function attemptFailed(id: number, err: unknown): never {
    // Before the first attach the failure surfaces on this op, unlatched: the
    // remediation is "open <url> and retry", so the next op re-attempts. After
    // it, the failure is a host still restarting, and the schedule retries.
    if (id === connection) {
      inner = null;
      const error = asRemoteError(err);
      lastAttemptFailure = error.message;
      if (everAttached) retryAfter(error);
    }
    throw err;
  }

  /** Every failure is retried on the schedule except a host refusing this client, which is final. */
  function retryAfter(error: Error & { code: string }): void {
    const isRefused = error.code === REFUSED_CODE;
    if (isRefused) {
      refuse(error);
      return;
    }
    reconnectAttempt += 1;
    scheduleReconnect();
  }

  /** A host that refuses this client refuses every retry: held calls fail unsent, and waiting listeners end. */
  function refuse(error: Error & { code: string }): void {
    held.fail(error);
    for (const subscription of subscriptions) {
      if (subscription.detach === null) endSubscription(subscription, error);
    }
  }

  /** A listener error is terminal: the listener leaves the set and is not resubscribed. */
  function endSubscription(subscription: LazySubscription, err: Error & { code: string }): void {
    subscriptions.delete(subscription);
    subscription.detach = null;
    const onError = subscription.onError;
    if (onError) onError(err);
    else console.error('pyric remote sandbox: uncaught error in subscription:', err);
  }

  function attach(subscription: LazySubscription, h: RemoteSandbox): void {
    const isAttachable = subscriptions.has(subscription) && subscription.detach === null;
    if (!isAttachable) return;
    try {
      subscription.detach = h.channel.subscribe(
        subscription.sub,
        (value) => deliverSnapshot(subscription, value),
        (err) => endSubscription(subscription, err),
      );
    } catch (err) {
      // A connection that closed under this attach has already reported its
      // loss, and the reconnect resubscribes; any other refusal ends the listener.
      const wasConnectionLost = current !== h || closed;
      if (!wasConnectionLost) endSubscription(subscription, asRemoteError(err));
    }
  }

  function connectionLost(id: number, reason: string, resend: ReleasedOp[]): void {
    if (closed) {
      for (const call of resend) call.reject(closedByClientError());
      return;
    }
    const isCurrentConnection = id === connection;
    if (!isCurrentConnection) return;
    inner = null;
    current = null;
    // Before the first attach settles, fail fast without logging a drop or
    // starting a background reconnect loop; `attached` will reject the op.
    if (!everAttached) {
      for (const call of resend) call.reject(remoteError('unavailable', reason));
      return;
    }
    held.holdAgain(resend);
    // Once per drop, not per retry: a listener whose host never returns does
    // not wait silently, and a long outage does not flood the log.
    const message = connectionLostWarning(reason, handle.serveUrl, resend.length);
    if (options.warn) options.warn(message);
    else process.stderr.write(`${message}\n`);
    for (const subscription of subscriptions) {
      subscription.detach = null;
      subscription.resumed = true;
    }
    scheduleReconnect();
  }

  /** True after a drop, until the next attach. */
  function isLost(): boolean {
    return everAttached && current === null && !closed;
  }

  /**
   * Reconnect while a listener or a held call waits for one, on the schedule,
   * never ahead of it. The pending timer holds the event loop, as a live
   * listener does.
   */
  function scheduleReconnect(): void {
    const isScheduled = reconnectTimer !== null;
    const isConnecting = inner !== null;
    const hasWaitingListener = [...subscriptions].some((subscription) => subscription.detach === null);
    const hasHeldCall = held.size > 0;
    const hasWaitingWork = hasWaitingListener || hasHeldCall;
    const needsReconnect = !closed && !isScheduled && !isConnecting && hasWaitingWork;
    if (!needsReconnect) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      // A failure reschedules from attemptFailed.
      ensure().catch(() => {});
    }, reconnectDelay(reconnectAttempt));
  }

  function cancelReconnect(): void {
    if (reconnectTimer === null) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  /** A call issued after a drop waits for the next attach, up to the hold deadline. */
  function heldUntilReconnect<T>(call: Promise<T>): Promise<T> {
    scheduleReconnect();
    return call;
  }

  const channel: RemoteSandboxChannel = {
    op(payload) {
      const live = current;
      if (live) return live.channel.op(payload);
      if (isLost()) return heldUntilReconnect(held.hold(payload, Date.now()));
      return ensure().then((h) => h.channel.op(payload));
    },
    byteRoute() {
      if (isLost()) return heldUntilReconnect(held.holdByteRoute(Date.now()));
      return ensure().then((h) => h.channel.byteRoute?.());
    },
    subscribe(sub, onSnap, onError) {
      const subscription: LazySubscription = { sub, onSnap, onError, detach: null, last: null, resumed: false };
      subscriptions.add(subscription);
      if (isLost()) {
        // It attaches with the others when the host answers, with no deadline.
        scheduleReconnect();
      } else {
        ensure().then(
          (h) => attach(subscription, h),
          (err) => {
            // A listener made while no host answers fails fast, as an op does.
            const isLive = subscriptions.has(subscription);
            if (isLive) endSubscription(subscription, asRemoteError(err));
          },
        );
      }
      return () => {
        const wasLive = subscriptions.delete(subscription);
        if (!wasLive) return;
        subscription.detach?.();
        subscription.detach = null;
        const hasNoWaitingWork = subscriptions.size === 0 && held.size === 0;
        if (hasNoWaitingWork) cancelReconnect();
      };
    },
  };

  const handle = createRemoteSandboxHandle({
    channel,
    // Before discovery the URL is unknown; op-level errors always carry the
    // real URL (they come from the inner connect), and `serveUrl` is patched
    // to the discovered value as soon as the first connect succeeds.
    serveUrl: (options.url ?? options.configuredUrl)?.replace(/\/$/, '') ?? '<pyric sandbox url (pending discovery)>',
    close() {
      if (closed) return;
      closed = true;
      cancelReconnect();
      subscriptions.clear();
      // An onDisconnect held for the next connection is never sent, and never
      // settles, as the SDK leaves a queued one after repoInterrupt (#1723).
      held.close(closedByClientError(), (payload) => fateAtDrop(payload) === 'forget');
      const settled = inner;
      inner = null;
      current = null;
      if (settled) {
        settled.then(
          (h) => h.close(),
          () => {},
        );
      }
    },
  }) as RemoteSandbox & { ready: Promise<void> };

  // `ready` — the eager checker: accessing it starts the connection. Marked
  // handled (same pattern as the core's `ready`) so a mere existence check
  // (`handle.ready instanceof Promise`) never surfaces an unhandled rejection.
  Object.defineProperty(handle, 'ready', {
    get: (): Promise<void> => {
      const p = ensure().then(() => undefined);
      p.catch(() => {});
      return p;
    },
    enumerable: true,
    configurable: true,
  });

  return handle as LazyRemoteSandbox;
}
