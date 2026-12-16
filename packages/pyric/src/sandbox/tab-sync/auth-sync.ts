/**
 * Auth user-pool tab-sync adapter — mirrors account-directory mutations
 * (`createUser`, `updateUser`, `deleteUser`, `setCustomUserClaims`,
 * `createUserWithEmailAndPassword`, `signInAnonymously`, etc.) across
 * same-origin pages while keeping each page's active `currentUser` session
 * strictly local and independent.
 */

import type { LocalSandbox } from '../types/service.js';
import { getAuthTabSyncBridge, onAuthUsersChanged } from './bridges.js';
import type {
  AuthSyncUser,
  AuthUsersDelta,
  AuthUsersMessage,
  AuthUsersStatePayload,
  TabSyncGuard,
} from './protocol.js';

export interface AuthTabSyncAdapter {
  applyRemoteUsers(message: AuthUsersMessage): void;
  captureState(): AuthUsersStatePayload | undefined;
  hydrateState(state: AuthUsersStatePayload | undefined): void;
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

export function createAuthTabSyncAdapter(
  sandbox: LocalSandbox,
  originId: string,
  guard: TabSyncGuard,
  post: (msg: AuthUsersMessage) => void,
): AuthTabSyncAdapter {
  let disposed = false;
  let baseline = snapshotToBaseline(getAuthTabSyncBridge()?.snapshotUsers(sandbox));

  const refreshBaseline = (): void => {
    baseline = snapshotToBaseline(getAuthTabSyncBridge()?.snapshotUsers(sandbox));
  };

  const unsubscribeUsers = onAuthUsersChanged(sandbox, () => {
    if (disposed || guard.isApplying()) return;
    const bridge = getAuthTabSyncBridge();
    if (bridge === undefined) return;
    const current = bridge.snapshotUsers(sandbox);
    const delta = computeAuthDelta(baseline, current);
    baseline = snapshotToBaseline(current);
    if (delta === null) return;
    post({ kind: 'auth-users', origin: originId, delta });
  });

  return {
    applyRemoteUsers(message: AuthUsersMessage): void {
      if (!message.delta || typeof message.delta !== 'object') return;
      const bridge = getAuthTabSyncBridge();
      if (bridge === undefined) return;
      guard.run(() => {
        bridge.applyRemoteDelta(sandbox, message.delta);
        refreshBaseline();
      });
    },

    captureState(): AuthUsersStatePayload | undefined {
      const bridge = getAuthTabSyncBridge();
      if (bridge === undefined) return undefined;
      return bridge.snapshotUsers(sandbox);
    },

    hydrateState(state: AuthUsersStatePayload | undefined): void {
      if (state === undefined) return;
      const hasContent =
        state.users.length > 0 ||
        (state.deletedUids !== undefined && state.deletedUids.length > 0) ||
        (state.tokensValidAfterMs !== undefined &&
          Object.keys(state.tokensValidAfterMs).length > 0);
      if (!hasContent) return;
      const bridge = getAuthTabSyncBridge();
      if (bridge === undefined) return;
      if (bridge.hasUsers(sandbox)) return;
      guard.run(() => {
        bridge.hydrateUsers(sandbox, state);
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
