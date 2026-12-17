/**
 * Per-sandbox seed vs. live-mutation tracking for seed-aware late-join adoption.
 *
 * Stored on `globalThis` via `Symbol.for(...)` (matching `bridges.ts`) so
 * independently imported service subpaths (`pyric/firestore`, `pyric/database`,
 * `pyric/auth`, `pyric/sandbox`) share the same per-sandbox state even before
 * `sandbox.enableTabSync()` is called.
 */

import type { LocalSandbox, Sandbox } from '../types/service.js';

export type TabSyncServiceKind = 'firestore' | 'rtdb' | 'auth';

const AUTH_SEED_SCOPE_KEY = Symbol.for('pyric.sandbox.tabSync.authSeedScope');
const AUTH_REMOTE_APPLY_SCOPE_KEY = Symbol.for('pyric.sandbox.tabSync.authRemoteApplyScope');
const LIVE_AUTH_SANDBOXES_KEY = Symbol.for('pyric.sandbox.tabSync.liveAuthSandboxes');
const SEED_LISTENERS_KEY = Symbol.for('pyric.sandbox.tabSync.seedListeners');

function hostRecord(): Record<symbol, unknown> {
  return globalThis as Record<symbol, unknown>;
}

function depthMap(key: symbol): WeakMap<object, number> {
  const host = hostRecord();
  const existing = host[key];
  if (existing instanceof WeakMap) {
    return existing as WeakMap<object, number>;
  }
  const created = new WeakMap<object, number>();
  host[key] = created;
  return created;
}

function liveAuthSet(): WeakSet<object> {
  const host = hostRecord();
  const existing = host[LIVE_AUTH_SANDBOXES_KEY];
  if (existing instanceof WeakSet) {
    return existing as WeakSet<object>;
  }
  const created = new WeakSet<object>();
  host[LIVE_AUTH_SANDBOXES_KEY] = created;
  return created;
}

function seedListenerMap(): WeakMap<object, Set<(service: TabSyncServiceKind) => void>> {
  const host = hostRecord();
  const existing = host[SEED_LISTENERS_KEY];
  if (existing instanceof WeakMap) {
    return existing as WeakMap<object, Set<(service: TabSyncServiceKind) => void>>;
  }
  const created = new WeakMap<object, Set<(service: TabSyncServiceKind) => void>>();
  host[SEED_LISTENERS_KEY] = created;
  return created;
}

/** Run `auth.sandbox.seedUsers(...)` inside a seed scope so tab sync does not treat it as a live mutation. */
export function runInAuthSeedScope<T>(sandbox: Sandbox, fn: () => T): T {
  const map = depthMap(AUTH_SEED_SCOPE_KEY);
  const next = (map.get(sandbox) ?? 0) + 1;
  map.set(sandbox, next);
  try {
    return fn();
  } finally {
    const remaining = (map.get(sandbox) ?? 1) - 1;
    if (remaining <= 0) map.delete(sandbox);
    else map.set(sandbox, remaining);
  }
}

export function isInAuthSeedScope(sandbox: Sandbox): boolean {
  return (depthMap(AUTH_SEED_SCOPE_KEY).get(sandbox) ?? 0) > 0;
}

/** Run Auth remote-apply / hydration inside a guard so it never flips pre-attach live-auth tracking. */
export function runInAuthRemoteApplyScope<T>(sandbox: Sandbox, fn: () => T): T {
  const map = depthMap(AUTH_REMOTE_APPLY_SCOPE_KEY);
  const next = (map.get(sandbox) ?? 0) + 1;
  map.set(sandbox, next);
  try {
    return fn();
  } finally {
    const remaining = (map.get(sandbox) ?? 1) - 1;
    if (remaining <= 0) map.delete(sandbox);
    else map.set(sandbox, remaining);
  }
}

export function isInAuthRemoteApplyScope(sandbox: Sandbox): boolean {
  return (depthMap(AUTH_REMOTE_APPLY_SCOPE_KEY).get(sandbox) ?? 0) > 0;
}

/** Record local Auth user-pool activity (live mutations mark `sandbox` before `enableTabSync()` attaches). */
export function recordAuthUserPoolActivity(sandbox: Sandbox, isSeed: boolean): void {
  if (isSeed || isInAuthRemoteApplyScope(sandbox)) return;
  liveAuthSet().add(sandbox);
}

export function hasPreAttachLiveAuthMutation(sandbox: Sandbox): boolean {
  return liveAuthSet().has(sandbox);
}

/** Subscribe to explicit startup seed notifications (`seedDocuments`, `databaseSandbox.setData`). */
export function onSandboxSeeded(
  sandbox: Sandbox,
  cb: (service: TabSyncServiceKind) => void,
): () => void {
  const map = seedListenerMap();
  let set = map.get(sandbox);
  if (!set) {
    set = new Set();
    map.set(sandbox, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) map.delete(sandbox);
  };
}

/** Notify active tab-sync adapters that `service` was seeded (never marks live mutation or broadcasts). */
export function notifySandboxSeeded(sandbox: Sandbox, service: TabSyncServiceKind): void {
  const set = seedListenerMap().get(sandbox);
  if (!set || set.size === 0) return;
  for (const cb of [...set]) {
    try {
      cb(service);
    } catch {
      // Observational — never break seeding flows.
    }
  }
}

export interface PreAttachLiveState {
  readonly hasLiveMutation: boolean;
  readonly firestorePaths: ReadonlyArray<{ readonly path: string; readonly databaseId?: string }>;
  readonly rtdbTargets: ReadonlyArray<{ readonly instance?: string; readonly path: string }>;
  readonly hasLiveAuth: boolean;
}

/**
 * Inspect `sandbox.history()` and pre-attach Auth tracking to determine
 * whether the sandbox already performed live mutations before `enableTabSync()`
 * attached, as opposed to holding only startup fixture seed data.
 */
export function detectPreAttachLiveState(sandbox: LocalSandbox): PreAttachLiveState {
  const firestorePaths: Array<{ path: string; databaseId?: string }> = [];
  const rtdbTargets: Array<{ instance?: string; path: string }> = [];

  for (const event of sandbox.history()) {
    if (event.kind === 'write') {
      const dbId = (event as { database?: string }).database;
      firestorePaths.push(dbId !== undefined ? { path: event.path, databaseId: dbId } : { path: event.path });
    } else if (event.kind === 'commit' && event.service === 'rtdb') {
      const path = event.path ?? '/';
      rtdbTargets.push(event.instance !== undefined ? { instance: event.instance, path } : { path });
    }
  }

  const hasLiveAuth = hasPreAttachLiveAuthMutation(sandbox);
  const hasLiveMutation =
    firestorePaths.length > 0 || rtdbTargets.length > 0 || hasLiveAuth;

  return {
    hasLiveMutation,
    firestorePaths,
    rtdbTargets,
    hasLiveAuth,
  };
}
