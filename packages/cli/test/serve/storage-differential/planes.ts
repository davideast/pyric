/**
 * Execution planes for the Storage differential runner:
 *
 * - `sandbox` (Arm A): in-process `initializeSandbox()` + `createAppForSandbox`
 *   with `pyric/storage` and `pyric/auth`, deterministic frozen clock, admin
 *   cross-reads via `getAdminStorageSandbox`, and `exportStateBundle` ->
 *   `importStateBundle` round-trip verification.
 * - `hosted` (Arm B): real `@pyric/cli` `startServe({ hosted: true, bridge: true })`
 *   HTTP + WebSocket server under Node, driving the served `register/client/storage.js`
 *   and `register/client/auth.js` clients over loopback HTTP byte route + WebSocket
 *   bridge, client-plane `storage.updateMetadata` RPC, `connectRemoteSandbox`
 *   admin cross-reads, and `exportState` -> `importStateBundle` verification.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPrivateJobTmpDir,
  removePrivateJobTmpDir,
} from '../../../../../scripts/lib/private-job-tmpdir.ts';
import type { StoredObjectSnapshot } from './compare.js';
import {
  normalizeStoredObject,
  type AuthSurface,
  type PlaneSession,
  type StorageSurface,
} from './interpreter.js';
import {
  BASE_CLOCK_MS,
  DEFAULT_BUCKET_NAME,
  PROJECT_ID,
  type MetadataPatchSpec,
} from './sequence.js';

export type PlaneName = 'sandbox' | 'hosted';

export interface PlanePool {
  openSession(): Promise<PlaneSession>;
  dispose(): Promise<void>;
}

const macrotick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function readAdminTreeFromSandbox(
  sandbox: import('pyric/sandbox').LocalSandbox,
): Promise<StoredObjectSnapshot[]> {
  const { ref, listAll, getMetadata, getBytes } = await import('pyric/storage');
  const { getAdminStorageSandbox } = await import('pyric/storage/internal');
  const adminStorage = getAdminStorageSandbox(sandbox);

  const collectPaths = async (prefix: string): Promise<string[]> => {
    const res = await listAll(ref(adminStorage, prefix));
    const paths = res.items.map((item) => item.fullPath);
    for (const sub of res.prefixes) {
      paths.push(...(await collectPaths(sub.fullPath)));
    }
    return paths;
  };

  const paths = (await collectPaths('')).sort();
  const snapshots: StoredObjectSnapshot[] = [];
  for (const path of paths) {
    const r = ref(adminStorage, path);
    const meta = (await getMetadata(r)) as unknown as Record<string, unknown>;
    const ab = await getBytes(r);
    snapshots.push(normalizeStoredObject(meta, new Uint8Array(ab)));
  }
  return snapshots;
}

export async function openSandboxPool(): Promise<PlanePool> {
  const { initializeSandbox, getClock } = await import('pyric/sandbox');
  const { replaceStorageRules } = await import('pyric/storage/internal');
  const { createAppForSandbox } = await import('pyric/app/internal');
  const { deleteApp } = await import('pyric/app');
  const { exportStateBundle, importStateBundle } = await import('../../../src/serve/worker/host/state-transfer.js');
  const storage = await import('pyric/storage');
  const auth = await import('pyric/auth');

  let seqCounter = 0;

  return {
    async openSession(): Promise<PlaneSession> {
      const sandbox = initializeSandbox();
      const clock = getClock(sandbox);
      clock.set(BASE_CLOCK_MS);
      const app = createAppForSandbox(
        sandbox,
        { projectId: PROJECT_ID, storageBucket: DEFAULT_BUCKET_NAME },
        `st-diff-sbx-${++seqCounter}`,
      );

      return {
        storage: storage as unknown as StorageSurface,
        auth: auth as unknown as AuthSurface,
        app,
        async setRules(rulesSource: string): Promise<void> {
          await replaceStorageRules(sandbox, rulesSource);
        },
        async updateMetadata(
          storageHandle: unknown,
          path: string,
          patch: MetadataPatchSpec,
        ): Promise<Record<string, unknown>> {
          const targetRef = storage.ref(storageHandle as import('pyric/storage').FirebaseStorage, path);
          const updated = await storage.updateMetadata(
            targetRef,
            patch as unknown as import('pyric/storage').SettableMetadata,
          );
          return updated as unknown as Record<string, unknown>;
        },
        async readAdminObjects(): Promise<StoredObjectSnapshot[]> {
          return readAdminTreeFromSandbox(sandbox);
        },
        async verifyBundleRoundTrip(): Promise<StoredObjectSnapshot[]> {
          const bundle = await exportStateBundle(sandbox);
          const fresh = initializeSandbox();
          try {
            getClock(fresh).set(clock.now());
            await importStateBundle(fresh, bundle);
            return await readAdminTreeFromSandbox(fresh);
          } finally {
            fresh.dispose();
          }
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
  const projectDir = createPrivateJobTmpDir('st-diff-h');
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
    '<!doctype html><html><head></head><body>storage-diff</body></html>',
  );

  const { startServe } = await import('../../../src/cli/serve.js');
  const { silentServeLogger } = await import('../../../src/serve/server.js');
  const { connectRemoteSandbox } = await import('../../../src/remote/index.js');
  const { initializeSandbox, getClock } = await import('pyric/sandbox');
  const { replaceStorageRules } = await import('pyric/storage/internal');
  const { importStateBundle } = await import('../../../src/serve/worker/host/state-transfer.js');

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
  let clientStorage: typeof import('../../../src/register/client/storage.js');
  let clientAuth: typeof import('../../../src/register/client/auth.js');
  let appClient: typeof import('../../../src/serve/entries/app-client.js');
  let workerCore: typeof import('../../../src/serve/worker/client/core.js');
  let remote: Awaited<ReturnType<typeof connectRemoteSandbox>>;

  try {
    process.env.PYRIC_SANDBOX = `remote:${runtime.handle.url}`;
    process.env.PYRIC_LIVE_PROJECT_ROOT = projectDir;

    clientApp = await import('../../../src/register/client/app.js');
    clientStorage = await import('../../../src/register/client/storage.js');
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
  let opSeq = 0;

  async function readRemoteAdminTree(): Promise<StoredObjectSnapshot[]> {
    const collectPaths = async (prefix: string): Promise<string[]> => {
      const res = await remote.storage.listAll(prefix);
      const paths = res.items.map((item) => item.fullPath);
      for (const sub of res.prefixes) {
        paths.push(...(await collectPaths(sub.fullPath)));
      }
      return paths;
    };
    const paths = (await collectPaths('')).sort();
    const snapshots: StoredObjectSnapshot[] = [];
    for (const path of paths) {
      const meta = (await remote.storage.getMetadata(path)) as unknown as Record<string, unknown>;
      const bytes = await remote.storage.getBytes(path);
      snapshots.push(normalizeStoredObject(meta, new Uint8Array(bytes)));
    }
    return snapshots;
  }

  return {
    async openSession(): Promise<PlaneSession> {
      const resetOutcome = (await remote.channel.op({ method: 'resetAll' })) as { errors?: string[] };
      if (Array.isArray(resetOutcome?.errors) && resetOutcome.errors.length > 0) {
        throw new Error(`Hosted resetAll reported errors: ${resetOutcome.errors.join('; ')}`);
      }
      if (!runtime.hostedSandbox) {
        throw new Error('Hosted runtime did not expose hostedSandbox for Storage rules and clock setup.');
      }
      const hostClock = getClock(runtime.hostedSandbox);
      hostClock.set(BASE_CLOCK_MS);

      const app = clientApp.initializeApp(
        { projectId: PROJECT_ID, storageBucket: DEFAULT_BUCKET_NAME },
        `st-diff-hosted-${++appSeq}`,
      );
      const clientPort = appClient.workerClientForApp(app).port;

      return {
        storage: clientStorage as unknown as StorageSurface,
        auth: clientAuth as unknown as AuthSurface,
        app,
        async setRules(rulesSource: string): Promise<void> {
          await replaceStorageRules(runtime.hostedSandbox!, rulesSource);
        },
        async updateMetadata(
          _storageHandle: unknown,
          path: string,
          patch: MetadataPatchSpec,
        ): Promise<Record<string, unknown>> {
          const settable: Record<string, string | null> = {};
          if (patch.contentType !== undefined) settable.contentType = patch.contentType;
          if (patch.cacheControl !== undefined) settable.cacheControl = patch.cacheControl;
          if (patch.contentDisposition !== undefined) settable.contentDisposition = patch.contentDisposition;
          if (patch.contentLanguage !== undefined) settable.contentLanguage = patch.contentLanguage;
          const wirePatch: Record<string, unknown> = {};
          if (Object.keys(settable).length > 0) wirePatch.settable = settable;
          if (patch.customMetadata !== undefined) wirePatch.customMetadata = patch.customMetadata;
          return (await workerCore.rpc(clientPort, {
            t: 'op',
            id: `st-upd-${++opSeq}`,
            method: 'storage.updateMetadata',
            path,
            patch: wirePatch,
          } as never)) as Record<string, unknown>;
        },
        async readAdminObjects(): Promise<StoredObjectSnapshot[]> {
          return readRemoteAdminTree();
        },
        async verifyBundleRoundTrip(): Promise<StoredObjectSnapshot[]> {
          const exported = (await remote.channel.op({ method: 'exportState' })) as { bundle: string };
          const fresh = initializeSandbox();
          try {
            getClock(fresh).set(hostClock.now());
            await importStateBundle(fresh, exported.bundle);
            return await readAdminTreeFromSandbox(fresh);
          } finally {
            fresh.dispose();
          }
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
