/**
 * Propagation settle and bounded retry helpers for Storage oracle probes that
 * deploy fresh per-run security rulesets.
 *
 * Firebase Storage rules updates can propagate across backend servers over up
 * to ~60 seconds. A single passing canary upload can hit an updated server
 * while a subsequent seed call or rules-verdict probe lands on a stale server
 * and returns HTTP 403 (`storage/unauthorized`). Waiting for repeated
 * consecutive passing canary rounds across a full settle window prevents stale
 * servers from turning expected-allow test calls into false `DENY` verdicts,
 * while bounded retries on seed uploads and seed metadata reads absorb residual
 * transient 403s without hiding non-authorization failures.
 */
import { extractObservedErrorDetails } from './storage-probe-session.ts';

export const STORAGE_RULES_PROPAGATION_DEFAULTS = {
  initialDelayMs: 10_000,
  minSettleMs: 60_000,
  pollIntervalMs: 5_000,
  requiredConsecutivePasses: 5,
  maxWaitMs: 120_000,
  seedRetryMaxAttempts: 6,
  seedRetryDelayMs: 3_000,
} as const;

export interface StorageRulesPropagationOptions {
  /** Probe name included in timeout diagnostics. */
  label: string;
  /** Wait after rules deploy before the first canary round (default 10s). */
  initialDelayMs?: number;
  /** Minimum elapsed settle window before returning (default 60s). */
  minSettleMs?: number;
  /** Delay between canary rounds (default 5s). */
  pollIntervalMs?: number;
  /** Consecutive passing canary rounds required before proceeding (default 5). */
  requiredConsecutivePasses?: number;
  /** Maximum total elapsed time before timing out (default 120s). */
  maxWaitMs?: number;
  /** Injectable clock for fast deterministic unit tests. */
  now?: () => number;
  /** Injectable sleep for fast deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface StorageRulesPropagationSummary {
  attempts: number;
  consecutivePasses: number;
  unauthorizedFailures: number;
  elapsedMs: number;
}

export interface RetryStorageUnauthorizedOptions {
  /** Maximum total attempts including the initial call (default 6). */
  maxAttempts?: number;
  /** Delay before retrying after `storage/unauthorized` (default 3s). */
  retryDelayMs?: number;
  /** Injectable sleep for fast deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative finite number (received ${value})`);
  }
}

export function isStorageUnauthorizedError(err: unknown): boolean {
  return extractObservedErrorDetails(err).code === 'storage/unauthorized';
}

/**
 * Polls `checkCanary` until both:
 * 1. At least `requiredConsecutivePasses` consecutive rounds pass without
 *    `storage/unauthorized`, and
 * 2. At least `minSettleMs` have elapsed since waiting started.
 *
 * Any `storage/unauthorized` error resets the consecutive pass counter so a
 * late hit against a stale backend extends convergence. Non-authorization
 * errors are rethrown immediately.
 */
export async function waitForStorageRulesPropagation(
  checkCanary: () => Promise<void>,
  options: StorageRulesPropagationOptions,
): Promise<StorageRulesPropagationSummary> {
  const initialDelayMs =
    options.initialDelayMs ?? STORAGE_RULES_PROPAGATION_DEFAULTS.initialDelayMs;
  const minSettleMs = options.minSettleMs ?? STORAGE_RULES_PROPAGATION_DEFAULTS.minSettleMs;
  const pollIntervalMs =
    options.pollIntervalMs ?? STORAGE_RULES_PROPAGATION_DEFAULTS.pollIntervalMs;
  const requiredConsecutivePasses =
    options.requiredConsecutivePasses ??
    STORAGE_RULES_PROPAGATION_DEFAULTS.requiredConsecutivePasses;
  const maxWaitMs = options.maxWaitMs ?? STORAGE_RULES_PROPAGATION_DEFAULTS.maxWaitMs;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  assertNonNegativeFinite('initialDelayMs', initialDelayMs);
  assertNonNegativeFinite('minSettleMs', minSettleMs);
  assertNonNegativeFinite('pollIntervalMs', pollIntervalMs);
  assertNonNegativeFinite('maxWaitMs', maxWaitMs);
  if (!Number.isInteger(requiredConsecutivePasses) || requiredConsecutivePasses < 1) {
    throw new Error(
      `requiredConsecutivePasses must be a positive integer (received ${requiredConsecutivePasses})`,
    );
  }
  if (maxWaitMs < minSettleMs) {
    throw new Error(
      `maxWaitMs (${maxWaitMs}) must be greater than or equal to minSettleMs (${minSettleMs})`,
    );
  }

  const startedAt = now();
  if (initialDelayMs > 0) {
    await sleep(initialDelayMs);
  }

  let attempts = 0;
  let consecutivePasses = 0;
  let unauthorizedFailures = 0;
  let lastUnauthorizedErr: unknown = null;

  while (true) {
    attempts += 1;
    try {
      await checkCanary();
      consecutivePasses += 1;
    } catch (err) {
      if (!isStorageUnauthorizedError(err)) {
        throw err;
      }
      unauthorizedFailures += 1;
      lastUnauthorizedErr = err;
      consecutivePasses = 0;
    }

    const elapsedMs = now() - startedAt;
    if (consecutivePasses >= requiredConsecutivePasses && elapsedMs >= minSettleMs) {
      return {
        attempts,
        consecutivePasses,
        unauthorizedFailures,
        elapsedMs,
      };
    }

    if (elapsedMs >= maxWaitMs) {
      let detail = 'insufficient consecutive canary passes before deadline';
      if (lastUnauthorizedErr !== null) {
        const observed = extractObservedErrorDetails(lastUnauthorizedErr);
        detail = observed.message ?? String(lastUnauthorizedErr);
      }
      const message =
        `Timed out waiting for ${options.label} Storage rules propagation after ${elapsedMs}ms ` +
        `(${attempts} attempts, ${consecutivePasses}/${requiredConsecutivePasses} consecutive passes, ` +
        `${unauthorizedFailures} storage/unauthorized failures): ${detail}`;
      if (lastUnauthorizedErr !== null) {
        throw new Error(message, { cause: lastUnauthorizedErr });
      }
      throw new Error(message);
    }

    const remainingWait = maxWaitMs - elapsedMs;
    const waitMs = Math.min(pollIntervalMs, remainingWait);
    if (waitMs > 0) {
      await sleep(waitMs);
    } else {
      await sleep(0);
    }
  }
}

/**
 * Retries a seed upload, seed metadata read, or seed listing call on
 * `storage/unauthorized` up to a bounded number of attempts. Non-authorization
 * failures are rethrown immediately on the first attempt.
 */
export async function retryOnStorageUnauthorized<T>(
  operation: () => Promise<T>,
  options: RetryStorageUnauthorizedOptions = {},
): Promise<T> {
  const maxAttempts =
    options.maxAttempts ?? STORAGE_RULES_PROPAGATION_DEFAULTS.seedRetryMaxAttempts;
  const retryDelayMs =
    options.retryDelayMs ?? STORAGE_RULES_PROPAGATION_DEFAULTS.seedRetryDelayMs;
  const sleep = options.sleep ?? defaultSleep;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer (received ${maxAttempts})`);
  }
  assertNonNegativeFinite('retryDelayMs', retryDelayMs);

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await operation();
    } catch (err) {
      if (!isStorageUnauthorizedError(err) || attempt >= maxAttempts) {
        throw err;
      }
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs);
      }
    }
  }
}
