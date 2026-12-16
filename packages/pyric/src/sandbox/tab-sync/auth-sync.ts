/**
 * Auth user-pool tab-sync adapter — mirrors account-directory mutations
 * (`createUser`, `updateUser`, `deleteUser`, `setCustomUserClaims`,
 * `createUserWithEmailAndPassword`, `signInAnonymously`, etc.) across
 * same-origin pages with per-uid Lamport LWW convergence while keeping each
 * page's active `currentUser` session strictly local and independent.
 *
 * Startup `auth.sandbox.seedUsers()` calls are stamped at `SEED_STAMP`
 * (`lamport: 0`), never flip `hasLiveMutation`, and never overwrite peers'
 * live (`lamport >= 1`) user-pool mutations.
 */

import type { LocalSandbox } from '../types/service.js';
import { getAuthTabSyncBridge, onAuthUsersChanged } from './bridges.js';
import {
  authRevokedStampKey,
  authUserStampKey,
  SEED_STAMP,
  type TabSyncClock,
} from './clock.js';
import type {
  AuthSyncUser,
  AuthUsersDelta,
  AuthUsersMessage,
  AuthUsersStatePayload,
  TabSyncGuard,
  WriteStamp,
} from './protocol.js';

export interface AuthTabSyncAdapter {
  hasLocalData(): boolean;
  stampInitialState(isLiveAuth: boolean, initialLiveStamp?: WriteStamp): void;
  applyRemoteUsers(message: AuthUsersMessage): void;
  captureState(includeEmpty?: boolean): AuthUsersStatePayload | undefined;
  hydrateState(state: AuthUsersStatePayload | undefined, replace: boolean): void;
  handleReset(): void;
  dispose(): void;
}

interface AuthBaseline {
  usersByUid: Map<string, string>;
  deletedUids: Set<string>;
  revokedTokens: Map<string, number>;
}

function emptyBaseline(): AuthBaseline {
  return {
    usersByUid: new Map(),
    deletedUids: new Set(),
    revokedTokens: new Map(),
  };
}

function snapshotToBaseline(state: AuthUsersStatePayload | undefined): AuthBaseline {
  const baseline = emptyBaseline();
  if (state === undefined) return baseline;
  for (const user of state.users) {
    baseline.usersByUid.set(user.uid, JSON.stringify(user));
  }
  for (const uid of state.deletedUids ?? []) {
    baseline.deletedUids.add(uid);
  }
  for (const [uid, ms] of Object.entries(state.tokensValidAfterMs ?? {})) {
    baseline.revokedTokens.set(uid, ms);
  }
  return baseline;
}

function computeAuthDelta(
  previous: AuthBaseline,
  current: AuthUsersStatePayload | undefined,
): AuthUsersDelta | null {
  const nextUsers = current?.users ?? [];
  const nextByUid = new Map<string, AuthSyncUser>();
  const upserted: AuthSyncUser[] = [];

  for (const user of nextUsers) {
    nextByUid.set(user.uid, user);
    const fingerprint = JSON.stringify(user);
    if (previous.usersByUid.get(user.uid) !== fingerprint) {
      upserted.push(user);
    }
  }

  const deletedSet = new Set<string>();
  for (const priorUid of previous.usersByUid.keys()) {
    if (!nextByUid.has(priorUid)) {
      deletedSet.add(priorUid);
    }
  }
  for (const deletedUid of current?.deletedUids ?? []) {
    if (!nextByUid.has(deletedUid) && !previous.deletedUids.has(deletedUid)) {
      deletedSet.add(deletedUid);
    }
  }

  const revokedTokens: Record<string, number> = {};
  for (const [uid, ms] of Object.entries(current?.tokensValidAfterMs ?? {})) {
    if (previous.revokedTokens.get(uid) !== ms) {
      revokedTokens[uid] = ms;
    }
  }

  const deletedUids = [...deletedSet];
  const hasRevocations = Object.keys(revokedTokens).length > 0;
  if (upserted.length === 0 && deletedUids.length === 0 && !hasRevocations) {
    return null;
  }
  return {
    upserted,
    deletedUids,
    ...(hasRevocations ? { revokedTokens } : {}),
  };
}

function recordDeltaStamps(clock: TabSyncClock, delta: AuthUsersDelta, stamp: WriteStamp): void {
  for (const user of delta.upserted) {
    clock.record(authUserStampKey(user.uid), stamp);
  }
  for (const uid of delta.deletedUids) {
    clock.record(authUserStampKey(uid), stamp);
  }
  for (const uid of Object.keys(delta.revokedTokens ?? {})) {
    clock.record(authRevokedStampKey(uid), stamp);
  }
}

function filterDeltaByStamp(
  clock: TabSyncClock,
  delta: AuthUsersDelta,
  stamp: WriteStamp,
): AuthUsersDelta | null {
  const upserted = (delta.upserted ?? []).filter((user) =>
    clock.shouldAccept(authUserStampKey(user.uid), stamp),
  );
  const deletedUids = (delta.deletedUids ?? []).filter((uid) =>
    clock.shouldAccept(authUserStampKey(uid), stamp),
  );
  const revokedTokens: Record<string, number> = {};
  for (const [uid, ms] of Object.entries(delta.revokedTokens ?? {})) {
    if (clock.shouldAccept(authRevokedStampKey(uid), stamp)) {
      revokedTokens[uid] = ms;
    }
  }
  const hasRevocations = Object.keys(revokedTokens).length > 0;
  if (upserted.length === 0 && deletedUids.length === 0 && !hasRevocations) {
    return null;
  }
  return {
    upserted,
    deletedUids,
    ...(hasRevocations ? { revokedTokens } : {}),
  };
}

export function createAuthTabSyncAdapter(
  sandbox: LocalSandbox,
  originId: string,
  guard: TabSyncGuard,
  clock: TabSyncClock,
  markLiveMutation: () => void,
  post: (msg: AuthUsersMessage) => void,
): AuthTabSyncAdapter {
  let disposed = false;
  let baseline = snapshotToBaseline(getAuthTabSyncBridge()?.snapshotUsers(sandbox));

  const refreshBaseline = (): void => {
    baseline = snapshotToBaseline(getAuthTabSyncBridge()?.snapshotUsers(sandbox));
  };

  const unsubscribeUsers = onAuthUsersChanged(sandbox, (isSeed) => {
    if (disposed || guard.isApplying()) return;
    const bridge = getAuthTabSyncBridge();
    if (bridge === undefined) return;
    const current = bridge.snapshotUsers(sandbox);
    const delta = computeAuthDelta(baseline, current);
    baseline = snapshotToBaseline(current);
    if (delta === null) return;

    if (isSeed) {
      // Seeded users carry lamport = 0, never flip hasLiveMutation, and only
      // broadcast entries that do not already hold a live (lamport >= 1) stamp.
      const seedUpserted = delta.upserted.filter((user) => {
        const existing = clock.get(authUserStampKey(user.uid));
        return existing === undefined || existing.lamport === 0;
      });
      if (seedUpserted.length === 0) return;
      const seedDelta: AuthUsersDelta = { upserted: seedUpserted, deletedUids: [] };
      for (const user of seedUpserted) {
        clock.recordSeedIfMissing(authUserStampKey(user.uid));
      }
      post({ kind: 'auth-users', origin: originId, stamp: SEED_STAMP, seed: true, delta: seedDelta });
      return;
    }

    markLiveMutation();
    const stamp = clock.next();
    recordDeltaStamps(clock, delta, stamp);
    post({ kind: 'auth-users', origin: originId, stamp, delta });
  });

  return {
    hasLocalData(): boolean {
      const bridge = getAuthTabSyncBridge();
      return bridge !== undefined && bridge.hasUsers(sandbox);
    },

    stampInitialState(isLiveAuth: boolean, initialLiveStamp?: WriteStamp): void {
      const bridge = getAuthTabSyncBridge();
      const state = bridge?.snapshotUsers(sandbox);
      if (state === undefined) return;
      const stamp = isLiveAuth && initialLiveStamp !== undefined ? initialLiveStamp : SEED_STAMP;
      for (const user of state.users) {
        if (isLiveAuth) clock.record(authUserStampKey(user.uid), stamp);
        else clock.recordSeedIfMissing(authUserStampKey(user.uid));
      }
      for (const uid of state.deletedUids ?? []) {
        if (isLiveAuth) clock.record(authUserStampKey(uid), stamp);
        else clock.recordSeedIfMissing(authUserStampKey(uid));
      }
      for (const uid of Object.keys(state.tokensValidAfterMs ?? {})) {
        if (isLiveAuth) clock.record(authRevokedStampKey(uid), stamp);
        else clock.recordSeedIfMissing(authRevokedStampKey(uid));
      }
      baseline = snapshotToBaseline(state);
    },

    applyRemoteUsers(message: AuthUsersMessage): void {
      const isSeedMsg = message.seed === true && message.stamp?.lamport === 0;
      // Advance Lamport clock BEFORE checking per-key acceptance.
      const stamp = isSeedMsg ? SEED_STAMP : clock.resolveIncoming(message.stamp, message.origin);
      if (!message.delta || typeof message.delta !== 'object') return;
      const bridge = getAuthTabSyncBridge();
      if (bridge === undefined) return;

      const accepted = filterDeltaByStamp(clock, message.delta, stamp);
      if (accepted === null) return;

      recordDeltaStamps(clock, accepted, stamp);
      if (!isSeedMsg && stamp.lamport > 0) markLiveMutation();
      guard.run(() => {
        bridge.applyRemoteDelta(sandbox, accepted);
        refreshBaseline();
      });
    },

    captureState(includeEmpty = false): AuthUsersStatePayload | undefined {
      const bridge = getAuthTabSyncBridge();
      if (bridge === undefined) return undefined;
      return bridge.snapshotUsers(sandbox, includeEmpty || clock.hasKeyWithPrefix('auth:'));
    },

    hydrateState(state: AuthUsersStatePayload | undefined, replace: boolean): void {
      if (state === undefined) return;
      const hasContent =
        state.users.length > 0 ||
        (state.deletedUids !== undefined && state.deletedUids.length > 0) ||
        (state.tokensValidAfterMs !== undefined &&
          Object.keys(state.tokensValidAfterMs).length > 0);
      if (!replace && !hasContent) return;
      const bridge = getAuthTabSyncBridge();
      if (bridge === undefined) return;
      if (!replace && bridge.hasUsers(sandbox)) return;
      guard.run(() => {
        bridge.hydrateUsers(sandbox, state, replace);
        refreshBaseline();
      });
    },

    handleReset(): void {
      refreshBaseline();
    },

    dispose(): void {
      disposed = true;
      unsubscribeUsers();
    },
  };
}
