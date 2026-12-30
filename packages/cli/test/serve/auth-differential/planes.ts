/**
 * Execution planes for the Auth differential runner:
 *
 * - `sandbox` (Arm A): in-process `initializeSandbox()` + `createAppForSandbox`
 *   with `pyric/auth`, deterministic frozen sandbox clock, admin user/revocation
 *   operations, and `exportStateBundle` -> `importStateBundle` round-trip check.
 * - `hosted` (Arm B): real `@pyric/cli` `startServe({ hosted: true, bridge: true })`
 *   HTTP + WebSocket server under Node, driving the served `register/client/auth.js`
 *   client over loopback HTTP + WebSocket alongside `connectRemoteSandbox` for
 *   admin user/revocation RPCs and `exportState` -> `importStateBundle` check.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPrivateJobTmpDir,
  removePrivateJobTmpDir,
} from '../../../../../scripts/lib/private-job-tmpdir.ts';
import {
  normalizeAdminUserRecord,
  type AdminUserSnapshot,
  type AuthSurface,
  type PlaneSession,
} from './interpreter.js';
import { BASE_CLOCK_MS, PROJECT_ID } from './sequence.js';

export type PlaneName = 'sandbox' | 'hosted';

export interface PlanePool {
  openSession(): Promise<PlaneSession>;
  dispose(): Promise<void>;
}

const microtick = (): Promise<void> => new Promise((resolve) => queueMicrotask(resolve));
const macrotick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export async function openSandboxPool(): Promise<PlanePool> {
  const { initializeSandbox, getClock } = await import('pyric/sandbox');
  const { authAccountsFor } = await import('pyric/sandbox/internal');
  const { createAppForSandbox } = await import('pyric/app/internal');
  const { deleteApp } = await import('pyric/app');
  const { exportStateBundle, importStateBundle } = await import('../../../src/serve/worker/host/state-transfer.js');
  const auth = await import('pyric/auth');

  let seqCounter = 0;

  return {
    async openSession(): Promise<PlaneSession> {
      const sandbox = initializeSandbox();
      const clock = getClock(sandbox);
      clock.set(BASE_CLOCK_MS);
      const app = createAppForSandbox(sandbox, { projectId: PROJECT_ID }, `auth-diff-sbx-${++seqCounter}`);
      const authHandle = auth.getAuth(app);

      return {
        auth: auth as unknown as AuthSurface,
        app,
        async adminUpdateUser(uid, patch): Promise<void> {
          auth.sandbox.updateUser(authHandle, uid, patch);
        },
        async adminRevokeRefreshTokens(uid): Promise<void> {
          const accounts = authAccountsFor(sandbox);
          const standing = accounts?.standing(uid) ?? { kind: 'unrecorded' };
          const hasRecord = accounts !== undefined && (standing.kind === 'active' || standing.kind === 'disabled');
          if (!hasRecord) {
            throw Object.assign(
              new Error('There is no user record corresponding to the provided identifier.'),
              { code: 'auth/user-not-found' },
            );
          }
          accounts.revokeRefreshTokens(uid);
        },
        async adminListUsers(): Promise<AdminUserSnapshot[]> {
          return auth.sandbox
            .listUsers(authHandle)
            .map((rec) => normalizeAdminUserRecord(rec as unknown as Record<string, unknown>));
        },
        async verifyBundleRoundTrip(): Promise<AdminUserSnapshot[]> {
          const bundle = await exportStateBundle(sandbox);
          const fresh = initializeSandbox();
          try {
            getClock(fresh).set(clock.now());
            await importStateBundle(fresh, bundle);
            const freshAuth = auth.getAuth(fresh);
            return auth.sandbox
              .listUsers(freshAuth)
              .map((rec) => normalizeAdminUserRecord(rec as unknown as Record<string, unknown>));
          } finally {
            fresh.dispose();
          }
        },
        async advanceClock(deltaMs: number): Promise<void> {
          clock.advance(deltaMs);
        },
        async settle(hasActiveListeners = true): Promise<void> {
          if (!hasActiveListeners) return;
          for (let i = 0; i < 4; i++) {
            await microtick();
          }
          await macrotick();
        },
        async close(): Promise<void> {
          await deleteApp(app);
          sandbox.dispose();
        },
      };
    },
    async dispose(): Promise<void> {
      // No shared server resources in the in-process pool.
    },
  };
}

export async function openHostedPool(): Promise<PlanePool> {
  const projectDir = createPrivateJobTmpDir('auth-diff-h');
  mkdirSync(join(projectDir, 'public'), { recursive: true });
  writeFileSync(
    join(projectDir, 'firebase.json'),
    JSON.stringify({ hosting: { public: 'public' } }),
  );
  writeFileSync(
    join(projectDir, '.firebaserc'),
    JSON.stringify({ projects: { default: PROJECT_ID } }),
  );
  writeFileSync(
    join(projectDir, 'public', 'index.html'),
    '<!doctype html><html><head></head><body>auth-diff</body></html>',
  );

  // Disable hosted default avatar minting so bare accounts keep `photoURL: null`,
  // matching in-process `pyric/auth`.
  process.env.PYRIC_AVATARS = '0';

  const { startServe } = await import('../../../src/cli/serve.js');
  const { silentServeLogger } = await import('../../../src/serve/server.js');
  const { connectRemoteSandbox } = await import('../../../src/remote/index.js');
  const { initializeSandbox, getClock } = await import('pyric/sandbox');
  const { importStateBundle } = await import('../../../src/serve/worker/host/state-transfer.js');
  const pyricAuth = await import('pyric/auth');

  const runtime = await startServe({
    cwd: projectDir,
    port: 0,
    host: '127.0.0.1',
    hosted: true,
    bridge: true,
    watch: false,
    capture: false,
    disableAuditLog: true,
    logger: silentServeLogger(),
  });

  let clientApp: typeof import('../../../src/register/client/app.js');
  let clientAuth: typeof import('../../../src/register/client/auth.js');
  let appClient: typeof import('../../../src/serve/entries/app-client.js');
  let workerCore: typeof import('../../../src/serve/worker/client/core.js');
  let remote: Awaited<ReturnType<typeof connectRemoteSandbox>>;

  try {
    process.env.PYRIC_SANDBOX = `remote:${runtime.handle.url}`;
    process.env.PYRIC_LIVE_PROJECT_ROOT = projectDir;

    clientApp = await import('../../../src/register/client/app.js');
    clientAuth = await import('../../../src/register/client/auth.js');
    appClient = await import('../../../src/serve/entries/app-client.js');
    workerCore = await import('../../../src/serve/worker/client/core.js');

    remote = await connectRemoteSandbox({
      url: runtime.handle.url,
      sessionToken: runtime.sessionToken,
      projectId: PROJECT_ID,
    });
  } catch (err) {
    try {
      await Promise.resolve(runtime.handle.stop());
    } catch {
      // Ignore stop errors while unwinding failed setup.
    }
    removePrivateJobTmpDir(projectDir);
    throw err;
  }

  let appSeq = 0;
  let settlePing = 0;

  return {
    async openSession(): Promise<PlaneSession> {
      const resetOutcome = (await remote.channel.op({ method: 'resetAll' })) as { errors?: string[] };
      if (Array.isArray(resetOutcome?.errors) && resetOutcome.errors.length > 0) {
        throw new Error(`Hosted resetAll reported errors: ${resetOutcome.errors.join('; ')}`);
      }
      if (!runtime.hostedSandbox) {
        throw new Error('Hosted runtime did not expose hostedSandbox for deterministic clock control.');
      }
      const hostClock = getClock(runtime.hostedSandbox);
      hostClock.set(BASE_CLOCK_MS);

      const app = clientApp.initializeApp({ projectId: PROJECT_ID }, `auth-diff-hosted-${++appSeq}`);
      const clientPort = appClient.workerClientForApp(app).port;

      return {
        auth: clientAuth as unknown as AuthSurface,
        app,
        async adminUpdateUser(uid, patch): Promise<void> {
          await remote.channel.op({
            method: 'auth.adminUpdateUser',
            uid,
            request: patch as unknown as Record<string, unknown>,
          });
        },
        async adminRevokeRefreshTokens(uid): Promise<void> {
          await remote.channel.op({
            method: 'auth.adminRevokeRefreshTokens',
            uid,
          });
        },
        async adminListUsers(): Promise<AdminUserSnapshot[]> {
          const raw = (await remote.channel.op({ method: 'auth.listUsers' })) as Array<Record<string, unknown>>;
          return raw.map((rec) => normalizeAdminUserRecord(rec));
        },
        async verifyBundleRoundTrip(): Promise<AdminUserSnapshot[]> {
          const exported = (await remote.channel.op({ method: 'exportState' })) as { bundle: string };
          const fresh = initializeSandbox();
          try {
            getClock(fresh).set(hostClock.now());
            await importStateBundle(fresh, exported.bundle);
            const freshAuth = pyricAuth.getAuth(fresh);
            return pyricAuth.sandbox
              .listUsers(freshAuth)
              .map((rec) => normalizeAdminUserRecord(rec as unknown as Record<string, unknown>));
          } finally {
            fresh.dispose();
          }
        },
        async advanceClock(deltaMs: number): Promise<void> {
          hostClock.advance(deltaMs);
          await workerCore.rpc(clientPort, {
            t: 'op',
            id: `clock-sync-${++settlePing}`,
            method: 'sandbox.clock',
          } as never);
        },
        async settle(hasActiveListeners = true): Promise<void> {
          if (!hasActiveListeners) return;
          await workerCore.rpc(clientPort, {
            t: 'op',
            id: `settle-${++settlePing}`,
            method: 'sandbox.clock',
          } as never);
          await macrotick();
          await microtick();
        },
        async close(): Promise<void> {
          await clientApp.deleteApp(app);
          await macrotick();
        },
      };
    },
    async dispose(): Promise<void> {
      try {
        await Promise.resolve(remote.close());
      } catch {
        // Ignore close errors during worker teardown.
      }
      try {
        await Promise.resolve(runtime.handle.stop());
      } catch {
        // Ignore stop errors during worker teardown.
      }
      removePrivateJobTmpDir(projectDir);
    },
  };
}

export function openPlanePool(name: PlaneName): Promise<PlanePool> {
  if (name === 'sandbox') {
    return openSandboxPool();
  }
  return openHostedPool();
}
