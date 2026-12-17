/**
 * Tab-sync bridge for the Firebase Auth user pool.
 *
 * Replicates user-directory records (`usersByUid` / `usersByEmail`, deleted
 * uids, and token revocation timestamps) across same-origin pages while
 * keeping every page's signed-in session (`currentUser`) strictly isolated.
 */

import type { Sandbox } from 'pyric/sandbox';
import { registerAuthTabSyncBridge } from '../../sandbox/tab-sync/bridges.js';
import { runInAuthRemoteApplyScope } from '../../sandbox/tab-sync/seed-state.js';
import type {
  AuthSyncUser,
  AuthUsersDelta,
  AuthUsersStatePayload,
} from '../../sandbox/tab-sync/protocol.js';
import type { SandboxBackend, SeedUser } from '../sandbox-backend.js';
import type { AuthProjectStore } from './project-store.js';
import { unindexStoredUserEmail } from './tenant-isolation.js';

export interface AuthStoreBinding {
  readonly backend: SandboxBackend;
  readonly store: AuthProjectStore;
}

const bindingsBySandbox = new WeakMap<Sandbox, AuthStoreBinding>();

/** Record the sandbox's shared account-store binding (called once per sandbox on Auth init). */
export function recordAuthAccountStoreBinding(
  sandbox: Sandbox,
  backend: SandboxBackend,
  store: AuthProjectStore,
): void {
  if (!bindingsBySandbox.has(sandbox)) {
    bindingsBySandbox.set(sandbox, { backend, store });
  }
}

function notifyStoreUserSubscribers(store: AuthProjectStore): void {
  for (const subscriber of [...store.userDbSubscribers]) {
    try {
      subscriber();
    } catch {
      // Observational — swallow subscriber failures.
    }
  }
}

function snapshotAuthPool(
  binding: AuthStoreBinding,
  includeEmpty = false,
): AuthUsersStatePayload | undefined {
  const users = binding.backend.exportUsers() as AuthSyncUser[];
  const deletedUids = [...binding.store.deletedUids].sort();
  const tokensValidAfterMs: Record<string, number> = {};
  for (const uid of [...binding.store.tokensValidAfterMs.keys()].sort()) {
    const ms = binding.store.tokensValidAfterMs.get(uid);
    if (ms !== undefined) tokensValidAfterMs[uid] = ms;
  }
  const hasRevocations = Object.keys(tokensValidAfterMs).length > 0;
  if (users.length === 0 && deletedUids.length === 0 && !hasRevocations) {
    return includeEmpty ? { users: [] } : undefined;
  }
  return {
    users,
    ...(deletedUids.length > 0 ? { deletedUids } : {}),
    ...(hasRevocations ? { tokensValidAfterMs } : {}),
  };
}

function replaceUsersOnBinding(binding: AuthStoreBinding, state: AuthUsersStatePayload): void {
  const { backend, store } = binding;
  const incomingUids = new Set(state.users.map((u) => u.uid));

  for (const [uid, stored] of [...store.usersByUid.entries()]) {
    if (!incomingUids.has(uid)) {
      store.usersByUid.delete(uid);
      unindexStoredUserEmail(store.usersByEmail, stored);
      store.photoOriginByUid.delete(uid);
    }
  }
  store.deletedUids.clear();
  for (const uid of state.deletedUids ?? []) {
    if (!incomingUids.has(uid)) {
      store.deletedUids.add(uid);
    }
  }
  store.tokensValidAfterMs.clear();
  for (const [uid, ms] of Object.entries(state.tokensValidAfterMs ?? {})) {
    if (typeof ms === 'number' && Number.isFinite(ms)) {
      store.tokensValidAfterMs.set(uid, ms);
    }
  }

  if (state.users.length > 0) {
    backend.seedUsers(state.users as SeedUser[]);
  } else {
    notifyStoreUserSubscribers(store);
  }
}

function applyDeltaToBinding(binding: AuthStoreBinding, delta: AuthUsersDelta): void {
  const { backend, store } = binding;
  let mutatedWithoutSeed = false;

  for (const uid of delta.deletedUids ?? []) {
    const stored = store.usersByUid.get(uid);
    if (stored !== undefined) {
      store.usersByUid.delete(uid);
      unindexStoredUserEmail(store.usersByEmail, stored);
      store.photoOriginByUid.delete(uid);
      mutatedWithoutSeed = true;
    }
    if (!store.deletedUids.has(uid)) {
      store.deletedUids.add(uid);
      mutatedWithoutSeed = true;
    }
  }

  const upserted = delta.upserted ?? [];
  for (const user of upserted) {
    store.deletedUids.delete(user.uid);
  }

  for (const [uid, ms] of Object.entries(delta.revokedTokens ?? {})) {
    if (typeof ms === 'number' && Number.isFinite(ms)) {
      if (store.tokensValidAfterMs.get(uid) !== ms) {
        store.tokensValidAfterMs.set(uid, ms);
        mutatedWithoutSeed = true;
      }
    }
  }

  if (upserted.length > 0) {
    backend.seedUsers(upserted as SeedUser[]);
  } else if (mutatedWithoutSeed) {
    notifyStoreUserSubscribers(store);
  }
}

let authBridgeRegistered = false;

export function ensureAuthTabSyncBridgeRegistered(
  ensureBinding: (sandbox: Sandbox) => AuthStoreBinding,
): void {
  if (authBridgeRegistered) return;
  authBridgeRegistered = true;
  registerAuthTabSyncBridge({
    hasUsers(sandbox) {
      const binding = bindingsBySandbox.get(sandbox);
      return binding !== undefined && binding.store.usersByUid.size > 0;
    },
    snapshotUsers(sandbox, includeEmpty = false) {
      const binding = bindingsBySandbox.get(sandbox);
      if (binding === undefined) return undefined;
      return snapshotAuthPool(binding, includeEmpty);
    },
    applyRemoteDelta(sandbox, delta) {
      const binding = bindingsBySandbox.get(sandbox) ?? ensureBinding(sandbox);
      runInAuthRemoteApplyScope(sandbox, () => {
        applyDeltaToBinding(binding, delta);
      });
    },
    hydrateUsers(sandbox, state, replace = false) {
      const binding = bindingsBySandbox.get(sandbox) ?? ensureBinding(sandbox);
      runInAuthRemoteApplyScope(sandbox, () => {
        if (replace) {
          replaceUsersOnBinding(binding, state);
          return;
        }
        applyDeltaToBinding(binding, {
          upserted: state.users,
          deletedUids: state.deletedUids ?? [],
          ...(state.tokensValidAfterMs !== undefined
            ? { revokedTokens: state.tokensValidAfterMs }
            : {}),
        });
      });
    },
  });
}
