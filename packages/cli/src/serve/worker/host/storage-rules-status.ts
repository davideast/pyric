/**
 * SharedWorker / Hosted Node active Storage rules reflection and status tracking.
 *
 * Reads active Storage rules side-effect-free from the sandbox so `getActiveRules`
 * and `getRulesStatus` reflect per-bucket deploys from `applyServeInit`, hot
 * reload, hosted `deployRules`, `rules.set`, and checkpoint restore without
 * opening Storage on sandboxes that do not use it.
 */
import {
  DEFAULT_BUCKET,
  getBucketStorageRulesResolution,
  parseBucketSpec,
  rulesBucketName,
  storageBucketsWithRules,
} from 'pyric/storage/internal';
import {
  applyStorageRulesUpdate,
  type StorageRulesUpdate,
} from '../../storage-rules-install.js';
import type { ActiveRulesState, HostCtx } from '../host-context.js';
import { defaultBucketNames } from './storage.js';

function normalizeBucketSelector(bucket: string | undefined): string | undefined {
  if (bucket === undefined || bucket === '') return undefined;
  if (bucket.toLowerCase() === 'default') return undefined;
  const parsed = parseBucketSpec(bucket);
  return rulesBucketName(parsed, parsed);
}

function hostDefaultBuckets(ctx: HostCtx): string[] {
  const defaults: string[] = [];
  const configured = ctx.appOptions?.storageBucket;
  if (typeof configured === 'string' && configured.length > 0) {
    defaults.push(rulesBucketName(configured, configured));
  }
  for (const name of defaultBucketNames(ctx)) {
    if (name.length > 0) defaults.push(rulesBucketName(name, name));
  }
  return defaults;
}

function isDefaultBucket(ctx: HostCtx, bucket: string | undefined): boolean {
  if (bucket === undefined || bucket === DEFAULT_BUCKET) return true;
  return hostDefaultBuckets(ctx).includes(bucket);
}

function trackedEntry(ctx: HostCtx, bucket: string | undefined): ActiveRulesState | undefined {
  if (bucket === undefined) {
    for (const candidate of hostDefaultBuckets(ctx)) {
      const byName = ctx.storageBucketRules?.get(candidate);
      if (byName !== undefined) return byName;
    }
    return ctx.activeRules?.storage;
  }
  const byName = ctx.storageBucketRules?.get(bucket);
  if (byName !== undefined) return byName;
  return isDefaultBucket(ctx, bucket) ? ctx.activeRules?.storage : undefined;
}

function setTrackedEntry(
  ctx: HostCtx,
  bucket: string | undefined,
  state: ActiveRulesState | undefined,
): void {
  if (bucket === undefined) {
    if (state === undefined) {
      if (ctx.activeRules) delete ctx.activeRules.storage;
      return;
    }
    ctx.activeRules ??= {};
    ctx.activeRules.storage = state;
    return;
  }
  if (state === undefined) {
    ctx.storageBucketRules?.delete(bucket);
    return;
  }
  ctx.storageBucketRules ??= new Map();
  ctx.storageBucketRules.set(bucket, state);
}

function storageBucketKeyForWrite(
  ctx: HostCtx,
  normalized: string | undefined,
  defaultBuckets: readonly string[],
): string | undefined {
  if (normalized !== undefined) return normalized;
  const byName = new Set(storageBucketsWithRules(ctx.sandbox));
  for (const candidate of defaultBuckets) {
    if (byName.has(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Active Storage rules status for `bucket` (or the default bucket when omitted).
 * Returns `undefined` when the target bucket has no deployed rules and no
 * recorded deploy error.
 */
export function storageActiveRulesState(
  ctx: HostCtx,
  bucket?: string,
): ActiveRulesState | undefined {
  const normalized = normalizeBucketSelector(bucket);
  const defaultBuckets = hostDefaultBuckets(ctx);
  const resolution = getBucketStorageRulesResolution(ctx.sandbox, normalized, defaultBuckets);
  const tracked = trackedEntry(ctx, normalized);
  if (resolution !== null) {
    if (tracked !== undefined && tracked.source === resolution.source) {
      return tracked;
    }
    const next: ActiveRulesState = {
      source: resolution.source,
      lastKnownGood: resolution.source,
      updatedAt: Date.now(),
      status: 'active',
      messages: [],
    };
    setTrackedEntry(ctx, storageBucketKeyForWrite(ctx, normalized, defaultBuckets), next);
    return next;
  }
  if (tracked !== undefined && tracked.status === 'error' && tracked.source === undefined) {
    return tracked;
  }
  return undefined;
}

/** Record a successful Storage rules hot-reload or removal on `ctx`. */
export function recordStorageRulesUpdate(ctx: HostCtx, update: StorageRulesUpdate): void {
  if (update.target !== undefined) return;
  const bucket = update.bucket === undefined ? undefined : rulesBucketName(update.bucket, update.bucket);
  if (update.rules === null) {
    setTrackedEntry(ctx, bucket, undefined);
    return;
  }
  const previous = trackedEntry(ctx, bucket);
  const lastKnownGood =
    previous?.status === 'active'
      ? previous.source
      : (previous?.lastKnownGood ?? update.rules);
  setTrackedEntry(ctx, bucket, {
    source: update.rules,
    lastKnownGood,
    updatedAt: Date.now(),
    status: 'active',
    messages: [],
  });
}

/** Record a failed Storage rules deploy/reload while keeping the active source intact. */
export function recordStorageRulesFailure(
  ctx: HostCtx,
  update: StorageRulesUpdate,
  error: unknown,
): void {
  if (update.target !== undefined) return;
  const bucket = update.bucket === undefined ? undefined : rulesBucketName(update.bucket, update.bucket);
  const previous = trackedEntry(ctx, bucket);
  const current = getBucketStorageRulesResolution(ctx.sandbox, bucket, hostDefaultBuckets(ctx))?.source;
  const lastKnownGood =
    previous?.status === 'active'
      ? previous.source
      : (previous?.lastKnownGood ?? current);
  const text = error instanceof Error ? error.message : String(error);
  const errorState: ActiveRulesState = {
    source: current,
    updatedAt: Date.now(),
    status: 'error',
    messages: [{ severity: 'error', text }],
  };
  if (lastKnownGood !== undefined) {
    errorState.lastKnownGood = lastKnownGood;
  }
  setTrackedEntry(ctx, bucket, errorState);
}

/** Apply a Storage rules update to `ctx.sandbox` and record its status on `ctx`. */
export async function applyHostStorageRulesUpdate(
  ctx: HostCtx,
  update: StorageRulesUpdate,
): Promise<void> {
  try {
    await applyStorageRulesUpdate(ctx.sandbox, update);
    recordStorageRulesUpdate(ctx, update);
  } catch (error) {
    recordStorageRulesFailure(ctx, update, error);
    throw error;
  }
}
