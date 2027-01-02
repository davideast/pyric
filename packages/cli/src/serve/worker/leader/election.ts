/**
 * Capability probing and Web Locks leader election for the main-thread host.
 *
 * The page holding the exclusive lock runs the sandbox host until it retires,
 * stops, enters the back-forward cache, or is unloaded (at which point the
 * browser releases the lock and the next waiting page takes over).
 */

import type { LockManagerLike } from './protocol.js';

export type LeaderFallbackReason =
  | 'missing-broadcast-channel'
  | 'missing-web-locks'
  | 'missing-indexeddb'
  | 'channel-unavailable'
  | 'locks-unavailable'
  | 'storage-unavailable';

export interface LeaderCapabilities {
  readonly hasBroadcastChannel: boolean;
  readonly hasWebLocks: boolean;
  readonly hasIndexedDb: boolean;
  readonly canElectLeader: boolean;
  readonly fallbackReason: LeaderFallbackReason | null;
}

export interface LeaderCapabilityOverrides {
  readonly hasBroadcastChannel?: boolean;
  readonly hasWebLocks?: boolean;
  readonly hasPersistence?: boolean;
}

function probeGlobalBroadcastChannel(): boolean {
  try {
    return typeof BroadcastChannel === 'function';
  } catch {
    return false;
  }
}

function probeGlobalWebLocks(): boolean {
  try {
    if (typeof navigator === 'undefined' || navigator === null) return false;
    const locks = navigator.locks;
    return locks !== undefined && locks !== null && typeof locks.request === 'function';
  } catch {
    return false;
  }
}

function probeGlobalIndexedDb(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
  } catch {
    return false;
  }
}

/**
 * Safely inspect whether this realm can participate in same-origin leader
 * election. Every probe catches `SecurityError` so opaque-origin frames never
 * throw during feature detection.
 */
export function detectLeaderCapabilities(
  overrides: LeaderCapabilityOverrides = {},
): LeaderCapabilities {
  const hasBroadcastChannel = overrides.hasBroadcastChannel ?? probeGlobalBroadcastChannel();
  const hasWebLocks = overrides.hasWebLocks ?? probeGlobalWebLocks();
  const hasIndexedDb = overrides.hasPersistence ?? probeGlobalIndexedDb();

  let fallbackReason: LeaderFallbackReason | null = null;
  if (!hasBroadcastChannel) {
    fallbackReason = 'missing-broadcast-channel';
  } else if (!hasWebLocks) {
    fallbackReason = 'missing-web-locks';
  } else if (!hasIndexedDb) {
    fallbackReason = 'missing-indexeddb';
  }

  return {
    hasBroadcastChannel,
    hasWebLocks,
    hasIndexedDb,
    canElectLeader: fallbackReason === null,
    fallbackReason,
  };
}

function errorNameOf(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

/** True when a browser rejects Web Locks or storage due to an opaque/restricted origin. */
export function isRestrictedOriginError(error: unknown): boolean {
  const name = errorNameOf(error);
  return name === 'SecurityError' || name === 'NotSupportedError' || name === 'NotAllowedError';
}

function isAbortError(error: unknown): boolean {
  return errorNameOf(error) === 'AbortError';
}

/** Lifecycle handle returned by the elected host while it holds the Web Lock. */
export interface LeaderLease {
  /** Synchronously announce departure and stop accepting new clients. */
  beginLeaving(): void;
  /** Drain accepted work, flush persistence, close the scope, and dispose state. */
  retire(): Promise<void>;
}

export interface LeaderElectionOptions {
  readonly lockName: string;
  readonly locks: LockManagerLike;
  /** Boot the leader host once the exclusive lock is granted. */
  readonly onElected: (signal: AbortSignal) => Promise<LeaderLease>;
  /** Invoked when the lock is released after holding leadership. */
  readonly onSteppedDown?: () => void;
  /** Invoked when Web Locks refuses the realm (for example, an opaque origin). */
  readonly onUnavailable?: (reason: LeaderFallbackReason, error: unknown) => void;
  /** Invoked when booting or retiring a leader throws a non-abort error. */
  readonly onError?: (error: unknown) => void;
  /** Base retry delay after a failed leader boot (default 100 ms). */
  readonly retryDelayMs?: number;
}

export interface LeaderElectionHandle {
  isLeader(): boolean;
  /** Gracefully drain and release the lock, then re-queue as a candidate. */
  retire(): Promise<void>;
  /** Release leadership (or cancel a pending wait) without re-queueing until `resume()`. */
  pause(): Promise<void>;
  /** Re-enter the election queue after `pause()` (for example on `pageshow`). */
  resume(): void;
  /** Permanently leave the election, draining if currently leader. */
  stop(): Promise<void>;
}

interface ActiveTenure {
  readonly abort: AbortController;
  readonly release: () => void;
  readonly done: Promise<void>;
  lease: LeaderLease | null;
  retiring: Promise<void> | null;
}

/** Start contending for an exclusive Web Lock to host the shared sandbox. */
export function startLeaderElection(options: LeaderElectionOptions): LeaderElectionHandle {
  const baseRetryMs = options.retryDelayMs ?? 100;
  let stopped = false;
  let paused = false;
  let requesting = false;
  let failureCount = 0;
  let waitAbort: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let active: ActiveTenure | null = null;

  const clearRetry = (): void => {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  };

  const canContend = (): boolean => !stopped && !paused && !requesting && active === null;

  const scheduleContend = (delayMs: number): void => {
    clearRetry();
    if (stopped || paused) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      contend();
    }, delayMs);
  };

  const retireTenure = (tenure: ActiveTenure, announceImmediately: boolean): Promise<void> => {
    if (announceImmediately) {
      tenure.lease?.beginLeaving();
    }
    if (tenure.retiring !== null) return tenure.retiring;
    tenure.abort.abort();
    const lease = tenure.lease;
    if (lease === null) {
      // Still booting; the lock callback observes `tenure.abort.signal.aborted`,
      // disposes any completed lease, and resolves `tenure.done`.
      tenure.retiring = tenure.done;
      return tenure.retiring;
    }
    tenure.retiring = (async () => {
      try {
        await lease.retire();
      } catch (error) {
        options.onError?.(error);
      } finally {
        tenure.release();
      }
      await tenure.done;
    })();
    return tenure.retiring;
  };

  const contend = (): void => {
    if (!canContend()) return;
    requesting = true;
    const controller = new AbortController();
    waitAbort = controller;
    let bootFailed = false;
    let unavailable = false;

    const handleLock = async (lock: unknown): Promise<void> => {
      if (waitAbort === controller) waitAbort = null;
      if (lock === null || stopped || paused) return;

      let resolveHold!: () => void;
      const hold = new Promise<void>((resolve) => {
        resolveHold = resolve;
      });
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const tenure: ActiveTenure = {
        abort: new AbortController(),
        release: resolveHold,
        done,
        lease: null,
        retiring: null,
      };
      active = tenure;
      let becameLeader = false;

      try {
        const lease = await options.onElected(tenure.abort.signal);
        if (tenure.abort.signal.aborted || stopped || paused) {
          try {
            await lease.retire();
          } catch (error) {
            options.onError?.(error);
          }
          return;
        }
        tenure.lease = lease;
        becameLeader = true;
        failureCount = 0;
        await hold;
      } catch (error) {
        if (isRestrictedOriginError(error)) {
          unavailable = true;
          stopped = true;
          options.onUnavailable?.('storage-unavailable', error);
          return;
        }
        if (!isAbortError(error) && !tenure.abort.signal.aborted) {
          bootFailed = true;
          failureCount += 1;
          options.onError?.(error);
        }
      } finally {
        if (active === tenure) active = null;
        if (becameLeader) options.onSteppedDown?.();
        resolveDone();
      }
    };

    let requestPromise: Promise<void>;
    try {
      requestPromise = Promise.resolve(
        options.locks.request(
          options.lockName,
          { mode: 'exclusive', signal: controller.signal },
          handleLock,
        ),
      );
    } catch (error) {
      requestPromise = Promise.reject(error);
    }

    void requestPromise.then(
      () => {
        requesting = false;
        if (waitAbort === controller) waitAbort = null;
        if (unavailable || stopped || paused) return;
        if (bootFailed) {
          const delay = Math.min(2_000, baseRetryMs * 2 ** Math.min(failureCount - 1, 5));
          scheduleContend(delay);
          return;
        }
        // Yield one task before re-queueing so voluntary retirement lets queued
        // microtasks and any other waiter proceed cleanly.
        scheduleContend(0);
      },
      (error: unknown) => {
        requesting = false;
        if (waitAbort === controller) waitAbort = null;
        if (stopped || paused) return;
        if (isAbortError(error)) {
          scheduleContend(0);
          return;
        }
        if (isRestrictedOriginError(error)) {
          stopped = true;
          options.onUnavailable?.('locks-unavailable', error);
          return;
        }
        failureCount += 1;
        options.onError?.(error);
        const delay = Math.min(2_000, baseRetryMs * 2 ** Math.min(failureCount - 1, 5));
        scheduleContend(delay);
      },
    );
  };

  contend();

  return {
    isLeader(): boolean {
      return active !== null && active.lease !== null && active.retiring === null;
    },
    async retire(): Promise<void> {
      const tenure = active;
      if (tenure === null) return;
      await retireTenure(tenure, false);
    },
    async pause(): Promise<void> {
      if (stopped) return;
      paused = true;
      clearRetry();
      const pending = waitAbort;
      waitAbort = null;
      pending?.abort();
      const tenure = active;
      if (tenure !== null) {
        await retireTenure(tenure, true);
      }
    },
    resume(): void {
      if (stopped || !paused) return;
      paused = false;
      contend();
    },
    async stop(): Promise<void> {
      if (stopped) {
        if (active !== null) await active.done;
        return;
      }
      stopped = true;
      clearRetry();
      const pending = waitAbort;
      waitAbort = null;
      pending?.abort();
      const tenure = active;
      if (tenure !== null) {
        await retireTenure(tenure, false);
      }
    },
  };
}
