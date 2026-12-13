import { sandbox as authOps } from 'pyric/auth';
import { CAPTURE_BODY_LIMIT_BYTES } from '../capture-limits.js';
import { buildLiveSessionCaptureFixture } from '../session-capture-fixture.js';
import { ensureAuth, type HostCtx } from './host.js';
import { liveCallValues } from './host/observe.js';
import { defaultInstanceNameOf, rtdbInstance } from './host/rtdb-instances.js';

const CAPTURE_MAX_DELAY_MS = 2_000;
const CAPTURE_HEAVY_BODY_CHARS = 1024 * 1024;

export interface ServeCaptureOptions {
  fetch: typeof fetch;
  captureDebounceMs?: number;
  sessionToken?: string;
}

/**
 * Subscribe to sandbox events and push coalesced verify fixtures to
 * `POST /__pyric/capture`. Installs `ctx.captureFlush` and returns a disposer.
 */
export function attachServeCapture(ctx: HostCtx, options: ServeCaptureOptions): () => void {
  const doFetch = options.fetch;
  const captureIntervalMs = options.captureDebounceMs ?? 400;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let dirty = false;
  let dirtySince: number | undefined;
  let disposed = false;
  let backoffMs = 0;
  let captureEpoch = 0;
  let timerBackedOff = false;

  const recordBackoff = (epoch: number, bodyLength: number, oversized: boolean, elapsedMs: number): void => {
    if (epoch !== captureEpoch) return;
    if (oversized) {
      backoffMs = CAPTURE_MAX_DELAY_MS;
    } else if (bodyLength > CAPTURE_HEAVY_BODY_CHARS) {
      backoffMs = Math.min(CAPTURE_MAX_DELAY_MS, Math.ceil(elapsedMs * 5));
    } else {
      backoffMs = 0;
    }
  };

  const postCapture = async (): Promise<void> => {
    const epoch = captureEpoch;
    const startedAt = performance.now();
    const auth = ensureAuth(ctx);
    const defaultStorageBucket =
      typeof ctx.appOptions?.storageBucket === 'string' ? ctx.appOptions.storageBucket : undefined;
    const body = JSON.stringify(buildLiveSessionCaptureFixture({
      sandbox: ctx.sandbox,
      defaultDatabase: rtdbInstance(ctx).live,
      defaultInstance: defaultInstanceNameOf(ctx),
      ...(defaultStorageBucket !== undefined ? { defaultStorageBucket } : {}),
      authState: {
        users: authOps.exportUsers(auth),
        currentUser: ctx.sandbox.currentUser,
      },
      capturedBy: ctx.instanceId,
      observedCalls: Object.fromEntries(liveCallValues(ctx.sandbox)),
    }));
    // UTF-8 byte length is always >= JS string length, so this is a guaranteed 413.
    if (body.length > CAPTURE_BODY_LIMIT_BYTES) {
      recordBackoff(epoch, body.length, true, performance.now() - startedAt);
      return;
    }
    const captureHeaders: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (options.sessionToken) {
      captureHeaders['x-pyric-session-token'] = options.sessionToken;
    }
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), CAPTURE_MAX_DELAY_MS);
    let oversized = false;
    try {
      const response = await doFetch('/__pyric/capture', {
        method: 'POST',
        headers: captureHeaders,
        body,
        signal: controller.signal,
      }).catch(() => undefined);
      oversized = response?.status === 413;
      await response?.body?.cancel?.().catch(() => {});
    } finally {
      clearTimeout(deadline);
      recordBackoff(epoch, body.length, oversized, performance.now() - startedAt);
    }
  };

  const schedule = (): void => {
    if (disposed || timer !== null || inFlight !== null) return;
    // Under large sustained writes, widen the coalescing interval toward
    // `CAPTURE_MAX_DELAY_MS` while still honoring the D4 pending-age budget.
    const startedAt = dirtySince ?? performance.now();
    const remaining = startedAt + CAPTURE_MAX_DELAY_MS - performance.now();
    const interval = Math.max(captureIntervalMs, backoffMs);
    const delay = Math.max(0, Math.min(interval, remaining));
    timerBackedOff = backoffMs > captureIntervalMs;
    timer = setTimeout(() => { timer = null; timerBackedOff = false; void flush().catch(() => {}); }, delay);
  };

  const flush = async (): Promise<void> => {
    while (inFlight) await inFlight;
    if (disposed) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
      timerBackedOff = false;
    }
    dirty = false;
    dirtySince = undefined;
    inFlight = postCapture();
    try { await inFlight; }
    finally {
      inFlight = null;
      if (dirty) schedule();
    }
  };

  const unsub = ctx.sandbox.onEvent((event) => {
    if (event.kind === 'session_boundary') {
      captureEpoch += 1;
      backoffMs = 0;
      if (timer !== null && timerBackedOff) {
        clearTimeout(timer);
        timer = null;
        timerBackedOff = false;
        dirtySince = undefined;
      }
    }
    dirty = true;
    dirtySince ??= performance.now();
    schedule();
  });

  ctx.captureFlush = flush;
  return (): void => {
    disposed = true;
    if (timer) clearTimeout(timer);
    unsub();
    ctx.captureFlush = undefined;
  };
}
