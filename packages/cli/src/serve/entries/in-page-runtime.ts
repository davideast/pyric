/**
 * `pyric dev` in-page runtime without top-level await.
 *
 * Service Workers reject top-level await anywhere in their module graph (#1070).
 * Served SDK entries (`firebase/firestore`, `firebase/storage`, `firebase/database`,
 * `firebase/functions`) import this module instead of `./runtime.js` so Service
 * Workers evaluate cleanly, while in-page apps without SharedWorker still wait
 * for rules, seed state, and persistence to initialize before running their
 * first operation ("first write raced ruleset" invariant).
 */
import {
  recordBackendOverBlob,
  serializeToBuckets,
  bundleRecords,
} from 'pyric/sandbox';
import { getApps } from 'pyric/app';
import { seedDocuments, setRules, snapshotDocuments } from 'pyric/sandbox/firestore';
import { rulesSourceRejection } from 'pyric/rules/internal';
import { getDatabase } from 'pyric/database';
import { heldDatabaseInstances } from 'pyric/database/internal';
import { installServedFirestoreRules } from '../firestore-rules-install.js';
import { awaitPendingStorageRules, installServedStorageRules } from '../storage-rules-install.js';
import { getAuth, sandbox as authOps, type SeedUser } from 'pyric/auth';
import { normalizeAdvertisedMaxFrameBytes } from '../../bridge/frame-limits.js';
import type { ConnectedBridge } from '../../bridge/client/bridge.js';
import {
  callTool as workerCallTool,
  relayWorkerOp,
  relayWorkerSub,
  relayWorkerDisconnect,
  subscribeEvents,
} from '../worker/client.js';
import { callWorkerMethod } from '../worker/client/method.js';
import { databaseInstanceCatalog } from '../../bridge/surface/database-instance-catalog.js';
import { useWorker, workerDb, useHosted } from './worker-runtime.js';
import { initPayload, initPayloadRequest, logInitPayloadFailure } from './init-payload.js';
export { initPayload } from './init-payload.js';
import { keepaliveSafe } from './keepalive.js';
import { onServiceUsed } from './service-use.js';
import { startPageBackend } from './page-backend-wait.js';
import { setupInPagePersistence } from './in-page-persistence.js';
import { setupInPageRulesEvents } from './in-page-rules-events.js';
import { toPageOriginWsUrl } from './bridge-url.js';
import { buildLiveSessionCaptureFixture } from '../session-capture-fixture.js';
import { avatarMintForPayload } from '../assets/avatar-url.js';
import {
  setupFirebaseActivityGuard,
  setupStreamedFirebaseActivityGuard,
} from '../activity-guard.js';
import { getPyricRuntimeStatus } from '../runtime/status.js';
export { sandbox } from './app-backend.js';
import { sandbox } from './app-backend.js';
import { databaseRules } from './page-database-rules.js';

export { databaseRules };

export interface ServeDiagnostics {
  sandboxReady: boolean;
  rulesDeployed: boolean;
  databaseRulesDeployed: boolean;
  storageRulesDeployed: boolean;
  rulesHash: string | null;
  databaseRulesHash: string | null;
  storageRulesHash: string | null;
  initError: string | null;
  bridgeConnected: boolean;
  seededDocs: number;
  persistEnabled: boolean;
  /** Epoch ms of the last successful state flush to the server. */
  lastFlushAt: number | null;
  /** True when another tab holds the writer lock -- this tab won't persist. */
  persistReadOnly: boolean;
  /** True when a `--seed` fixture was withheld because the sandbox already
   *  held restored/lived data (see the seed-docs block below). */
  seedSkipped: boolean;
}

declare global {
  // eslint-disable-next-line no-var
  var __pyricServe: ServeDiagnostics;
}

const diagnostics: ServeDiagnostics = (globalThis.__pyricServe ??= {
  sandboxReady: true,
  rulesDeployed: false,
  databaseRulesDeployed: false,
  storageRulesDeployed: false,
  rulesHash: null,
  databaseRulesHash: null,
  storageRulesHash: null,
  initError: null,
  bridgeConnected: false,
  seededDocs: 0,
  persistEnabled: false,
  lastFlushAt: null,
  persistReadOnly: false,
  seedSkipped: false,
});
const runtimeStatus = getPyricRuntimeStatus();

let activeBridge: ConnectedBridge | null = null;
let bridgeConnecting = false;
let bridgeDesired = false;
let workerRuntimeStarted = false;
let provenanceWired = false;
let inPageStart: Promise<void> | null = null;

async function connectBridgePeer(rawUrl: string, initialMaxFrameBytes?: number): Promise<ConnectedBridge | null> {
  if (useHosted) return null;
  const url = toPageOriginWsUrl(rawUrl, window.location);
  const { connectBridge } = await import('../../bridge/client/bridge.js');
  const wdb = workerDb;
  const hasWorkerBridge = useWorker && wdb !== null;
  let connected: ConnectedBridge;
  if (hasWorkerBridge) {
    const seededLimit = normalizeAdvertisedMaxFrameBytes(initialMaxFrameBytes);
    if (seededLimit !== undefined) wdb.port.maxFrameBytes = seededLimit;
    connected = connectBridge(sandbox, {
      url,
      onMaxFrameBytes: (bytes) => {
        wdb.port.maxFrameBytes = bytes;
      },
      dispatcher: (_sandbox, name, args, actAs, callerId) => workerCallTool(wdb, name, args, actAs, callerId),
      methodDispatcher: (_sandbox, key, args, allowProduction, identity, callerId) =>
        callWorkerMethod(wdb, key, args, allowProduction, identity, callerId),
      workerRelay: {
        op: (op, clientSessionId) => relayWorkerOp(wdb, op, clientSessionId),
        subscribe: (sub, onValue, clientSessionId) => relayWorkerSub(wdb, sub, onValue, clientSessionId),
        disconnect: (clientSessionId) => relayWorkerDisconnect(wdb, clientSessionId),
      },
    });
  } else {
    connected = connectBridge(sandbox, {
      url,
      methodDatabaseInstances: async () => {
        const defaultInstance = databaseRules.defaultName();
        return databaseInstanceCatalog({
          ...(defaultInstance === undefined ? {} : { defaultInstance }),
          named: heldDatabaseInstances(sandbox),
          pending: [],
        });
      },
    });
  }
  console.info('[pyric sandbox] sandbox registered with the MCP bridge at', url);
  return connected;
}

function activateInPageBridge(rawUrl: string): void {
  bridgeDesired = true;
  if (activeBridge !== null || bridgeConnecting) return;
  bridgeConnecting = true;
  void connectBridgePeer(rawUrl)
    .then((connected) => {
      bridgeConnecting = false;
      if (connected === null) return;
      if (!bridgeDesired) {
        connected.disconnect();
        return;
      }
      activeBridge = connected;
      diagnostics.bridgeConnected = true;
    })
    .catch((e: unknown) => {
      bridgeConnecting = false;
      runtimeStatus.reportError(e, 'runtime');
      const detail = e instanceof Error ? e.message : String(e);
      console.error('[pyric sandbox] bridge connect failed:', detail);
    });
}

function deactivateInPageBridge(): void {
  bridgeDesired = false;
  if (activeBridge !== null) {
    activeBridge.disconnect();
    activeBridge = null;
  }
  diagnostics.bridgeConnected = false;
}

function provenanceModeLabel(): string {
  if (useHosted) {
    return ' on the dev server (one backend for all tabs and server processes; rules/seed/persist owned by the dev server)';
  }
  if (useWorker) {
    return ' in a SharedWorker (one backend for all tabs; rules/seed/persist owned by the worker)';
  }
  const hasAnyRules =
    diagnostics.rulesDeployed || diagnostics.databaseRulesDeployed || diagnostics.storageRulesDeployed;
  if (hasAnyRules) return ' (project rules loaded)';
  return ' (no project rules)';
}

let provenanceHintShown = false;
function explainSandboxFrame(stackOrUrl: string | undefined): boolean {
  if (!stackOrUrl || !stackOrUrl.includes('/__pyric/sdk/')) return false;
  if (!provenanceHintShown) {
    provenanceHintShown = true;
    console.info(
      '[pyric sandbox] the error above originates in the Pyric sandbox shim serving firebase/*, ' +
        'not the real Firebase SDK -- behavior can differ where COMPAT coverage is incomplete.',
    );
  }
  return true;
}

function wireBrowserDiagnostics(): void {
  if (provenanceWired) return;
  provenanceWired = true;
  console.info(
    `[pyric sandbox] firebase/* on this page is served by the Pyric sandbox${provenanceModeLabel()} -- diagnostics: globalThis.__pyricServe`,
  );
  if (typeof window !== 'undefined') {
    window.addEventListener('error', (e) => {
      const frame = e.error instanceof Error ? (e.error.stack ?? e.filename) : e.filename;
      return explainSandboxFrame(frame);
    });
    window.addEventListener('unhandledrejection', (e) => {
      const stack = e.reason instanceof Error ? e.reason.stack : undefined;
      return explainSandboxFrame(stack);
    });
  }
}

function ensureWorkerPageRuntime(): void {
  if (workerRuntimeStarted) return;
  workerRuntimeStarted = true;
  if (typeof window === 'undefined') return;
  wireBrowserDiagnostics();
  void (async () => {
    let payload: Awaited<typeof initPayload>;
    try {
      payload = await initPayload;
    } catch (e) {
      logInitPayloadFailure(e);
      return;
    }
    const hostedActivityToken = payload?.activityToken ?? null;
    const hostedDb = workerDb;
    if (useHosted && hostedDb !== null && hostedActivityToken) {
      setupStreamedFirebaseActivityGuard(
        (callback) => subscribeEvents(hostedDb, callback),
        fetch,
        hostedActivityToken,
      );
    }
    try {
      const url = payload?.bridgeUrl ?? null;
      if (url) {
        const connected = await connectBridgePeer(url, payload?.maxFrameBytes);
        if (connected !== null) diagnostics.bridgeConnected = true;
      }
    } catch (e) {
      runtimeStatus.reportError(e, 'runtime');
      const detail = e instanceof Error ? e.message : String(e);
      console.error('[pyric sandbox] bridge connect failed:', detail);
    }
  })();
}

async function runInPageInit(): Promise<void> {
  sandbox.onEvent((event) => runtimeStatus.recordSandboxEvents([event]));
  let bridgeUrlFromPayload: string | null = null;
  let persistFromPayload = false;
  let activityTokenFromPayload: string | null = null;

  try {
    const payload = await initPayloadRequest;
    bridgeUrlFromPayload = payload.bridgeUrl;
    persistFromPayload = Boolean(payload.persist);
    activityTokenFromPayload = payload.activityToken ?? null;
    const avatarMint = avatarMintForPayload(payload.avatars);
    if (avatarMint) {
      authOps.setAvatarMint(getAuth(sandbox), avatarMint);
    }
    getDatabase(sandbox);
    if (payload.rules) {
      const rejection = rulesSourceRejection(payload.rules);
      if (rejection !== null) {
        throw new Error(`firestore.rules not loaded in the sandbox: Firestore ${rejection.message}`);
      }
      setRules(sandbox, payload.rules);
      diagnostics.rulesDeployed = true;
      diagnostics.rulesHash = payload.rulesHash;
    }
    for (const notice of installServedFirestoreRules(sandbox, payload)) {
      console.info(`[pyric sandbox] ${notice}`);
    }
    if (Object.keys(payload.firestoreDatabases?.rules ?? {}).length > 0) {
      diagnostics.rulesDeployed = true;
    }
    const databaseInstances = payload.databaseInstances ?? null;
    const defaultDbPolicy = payload.permissive ? 'allow' : 'deny';
    databaseRules.deploy(databaseInstances, defaultDbPolicy);
    diagnostics.databaseRulesDeployed = Boolean(payload.databaseRules);
    diagnostics.databaseRulesHash = payload.databaseRulesHash ?? null;
    for (const notice of installServedStorageRules(sandbox, payload)) {
      console.info(`[pyric sandbox] ${notice}`);
    }
    await awaitPendingStorageRules(sandbox);
    const deploysBucketRules = Object.keys(payload.storageBucketRules ?? {}).length > 0;
    if (payload.storageRules || deploysBucketRules) {
      diagnostics.storageRulesDeployed = true;
    }
    if (payload.storageRules) {
      diagnostics.storageRulesHash = payload.storageRulesHash;
    }
    if (payload.authUsers && payload.authUsers.length > 0) {
      authOps.seedUsers(getAuth(sandbox), payload.authUsers as unknown as SeedUser[]);
    }
    if (!payload.persist && payload.seedState) {
      const seedSnap = payload.seedState as {
        firestore?: Record<string, Record<string, unknown>>;
        services?: Record<string, unknown>;
      };
      const fixtureBundle = bundleRecords(
        serializeToBuckets(seedSnap.firestore ?? {}, seedSnap.services ?? {}, 0),
      );
      await sandbox.enablePersistence({
        key: 'pyric-serve-fixture',
        injectedBackend: recordBackendOverBlob({
          read: async () => fixtureBundle,
          write: async () => {},
          clear: async () => {},
        }),
      });
      const docs = (payload.seedState as { firestore?: Record<string, unknown> }).firestore;
      diagnostics.seededDocs = docs ? Object.keys(docs).length : 0;
    }
    if (payload.persist) {
      const rawBridgeUrl = payload.bridgeUrl;
      await setupInPagePersistence(sandbox, payload, diagnostics, {
        onWriterClaimed: () => {
          if (rawBridgeUrl) activateInPageBridge(rawBridgeUrl);
        },
        onWriterLost: () => {
          deactivateInPageBridge();
        },
      });
    }
    if (payload.capture) {
      const flushCapture = (): void => {
        const auth = getAuth(sandbox);
        const apps = getApps();
        const defaultApp = apps.find((app) => app.name === '[DEFAULT]') ?? apps[0];
        const bucket = defaultApp?.options.storageBucket;
        let defaultStorageBucket: string | undefined;
        if (typeof bucket === 'string' && bucket.length > 0) {
          defaultStorageBucket = bucket;
        }
        const captureInput: Parameters<typeof buildLiveSessionCaptureFixture>[0] = {
          sandbox,
          defaultInstance: databaseRules.defaultName(),
          authState: {
            users: authOps.exportUsers(auth),
            currentUser: auth.currentUser,
          },
        };
        if (defaultStorageBucket !== undefined) {
          captureInput.defaultStorageBucket = defaultStorageBucket;
        }
        const body = JSON.stringify(buildLiveSessionCaptureFixture(captureInput));
        const captureHeaders: Record<string, string> = {
          'content-type': 'application/json',
        };
        if (payload.sessionToken) {
          captureHeaders['x-pyric-session-token'] = payload.sessionToken;
        }
        fetch('/__pyric/capture', {
          method: 'POST',
          headers: captureHeaders,
          body,
          keepalive: keepaliveSafe(body),
        }).catch(() => {});
      };

      let captureTimer: ReturnType<typeof setTimeout> | null = null;
      sandbox.onEvent(() => {
        if (captureTimer !== null) clearTimeout(captureTimer);
        captureTimer = setTimeout(flushCapture, 400);
      });

      if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', () => {
          flushCapture();
        });
      }
    }
    if (payload.seed && Object.keys(payload.seed).length > 0) {
      const existing = Object.keys(snapshotDocuments(sandbox)).length > 0;
      if (existing) {
        diagnostics.seedSkipped = true;
        console.info(
          '[pyric sandbox] --seed skipped because the sandbox already has restored data. The fixture would ' +
            'have overwritten it. Use `--persist --fresh` to discard existing state and re-seed.',
        );
      } else {
        seedDocuments(sandbox, payload.seed);
        diagnostics.seededDocs = Object.keys(payload.seed).length;
      }
    }
  } catch (e) {
    diagnostics.initError = e instanceof Error ? e.message : String(e);
    runtimeStatus.reportError(e, 'runtime');
    console.error(
      '[pyric sandbox] init failed. The sandbox is running without your project rules:',
      diagnostics.initError,
    );
  }

  if (activityTokenFromPayload) {
    setupFirebaseActivityGuard(
      {
        history: () => sandbox.history(),
        subscribe: (listener) => sandbox.onEvent(listener),
      },
      fetch,
      activityTokenFromPayload,
    );
  }

  wireBrowserDiagnostics();

  if (bridgeUrlFromPayload && !persistFromPayload) {
    const ephemeralBridgeUrl = bridgeUrlFromPayload;
    onServiceUsed(() => activateInPageBridge(ephemeralBridgeUrl));
    const stopBridgeOnEvent = sandbox.onEvent(() => {
      stopBridgeOnEvent();
      activateInPageBridge(ephemeralBridgeUrl);
    });
  }

  if (typeof BroadcastChannel !== 'undefined') {
    sandbox.enableTabSync({
      channel: new BroadcastChannel('pyric:serve:tabsync'),
    });

    void import('./tab-sync-wiring.js').then(({ wireAuthTabSync }) => {
      wireAuthTabSync(
        getAuth(sandbox),
        authOps,
      );
    }, (e: unknown) => {
      runtimeStatus.reportError(e, 'runtime');
      const detail = e instanceof Error ? e.message : String(e);
      console.error('[pyric sandbox] auth tab sync failed:', detail);
    });
  }

  setupInPageRulesEvents(sandbox, databaseRules, diagnostics, (err) => {
    runtimeStatus.reportError(err, 'runtime');
  });

  globalThis.__PYRIC_PAGE_BACKEND_LOADED__ = true;
}

/**
 * Run (or await the single running) in-page runtime initialization without
 * top-level await. On the worker/hosted path, wires browser peer diagnostics
 * and returns at once.
 */
export function startInPageRuntime(): Promise<void> {
  if (useWorker) {
    ensureWorkerPageRuntime();
    return Promise.resolve();
  }
  if (inPageStart === null) {
    inPageStart = runInPageInit();
  }
  return inPageStart;
}

/**
 * Start runtime initialization eagerly from non-TLA entry modules when no
 * page script (`./page.ts`) already published `__PYRIC_PAGE_BACKEND__`.
 */
export function ensurePageRuntimeStarted(): void {
  if (useWorker) {
    ensureWorkerPageRuntime();
    return;
  }
  if (
    globalThis.__PYRIC_PAGE_BACKEND__ === undefined &&
    globalThis.__PYRIC_PAGE_BACKEND_LOADED__ !== true &&
    typeof fetch === 'function'
  ) {
    startPageBackend(startInPageRuntime());
  }
}
