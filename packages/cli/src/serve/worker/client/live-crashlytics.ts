/**
 * Live-mode local Crashlytics client runtime shared by both the Vite page plane
 * (`entries/observed-call-sender.ts`) and the Node register (`register/observed-call-sender.ts`)
 * when `@pyric/live` is explicitly opted into `telemetry: 'capture'`.
 *
 * Keeps zero Google egress: all telemetry ops stay on the local Pyric host connection
 * via `CrashlyticsClientTransport`.
 */
import type { FirebaseApp } from 'pyric/app';
import {
  all,
  breadcrumbs,
  documentLoads,
  fetchRequests,
  flush,
  lifecycleEvents,
  log,
  navigationTimings,
  recordError,
  routeChanges,
  userActions,
  webVitals,
  xhrRequests,
  type Crashlytics,
  type CrashlyticsOptions,
} from 'pyric/crashlytics';
import {
  assertMatchingCrashlyticsOptions,
  createTransportCrashlytics,
  validateCrashlyticsEndpointUrl,
  type CrashlyticsClientTransport,
} from 'pyric/crashlytics/internal';
import type { ClientDb } from './handles.js';
import { createWorkerCrashlyticsTransport } from './crashlytics.js';
import { createCrashlyticsFrameworkAdapters } from '../../entries/crashlytics-framework-adapters.js';

function appIdOf(app: FirebaseApp): string {
  const configuredAppId = app.options?.appId;
  if (typeof configuredAppId === 'string' && configuredAppId.length > 0) {
    return configuredAppId;
  }
  return app.name === '[DEFAULT]' ? 'default' : app.name;
}

const LIVE_HANDLES_BY_APP = new WeakMap<object, Crashlytics>();

/** Build an async {@link CrashlyticsClientTransport} over a deferred {@link ClientDb} promise. */
export function asyncCrashlyticsTransport(
  getDb: () => Promise<ClientDb>,
  appId: string,
): CrashlyticsClientTransport {
  let inner: CrashlyticsClientTransport | undefined;
  const resolveInner = async (): Promise<CrashlyticsClientTransport> => {
    inner ??= createWorkerCrashlyticsTransport(await getDb(), appId);
    return inner;
  };
  return {
    async log(input) {
      await (await resolveInner()).log(input);
    },
    async recordError(input) {
      await (await resolveInner()).recordError(input);
    },
    async flush() {
      await (await resolveInner()).flush();
    },
  };
}

/** Build the full `firebase/crashlytics` + framework-adapter API backed by local live capture. */
export function createLiveCrashlyticsClient(
  getDefaultApp: () => FirebaseApp,
  transportForApp: (appId: string) => CrashlyticsClientTransport,
) {
  function getCrashlytics(app?: FirebaseApp, options?: CrashlyticsOptions): Crashlytics {
    const resolvedApp = app ?? getDefaultApp();
    validateCrashlyticsEndpointUrl(options?.endpointUrl);
    const cached = LIVE_HANDLES_BY_APP.get(resolvedApp as unknown as object);
    if (cached !== undefined) {
      assertMatchingCrashlyticsOptions(cached, options);
      return cached;
    }
    const appId = appIdOf(resolvedApp);
    const handle = createTransportCrashlytics(
      resolvedApp,
      transportForApp(appId),
      options,
    );
    LIVE_HANDLES_BY_APP.set(resolvedApp as unknown as object, handle);
    return handle;
  }

  const adapters = createCrashlyticsFrameworkAdapters({
    getCrashlytics,
    log,
    recordError,
  });

  return {
    all,
    breadcrumbs,
    documentLoads,
    fetchRequests,
    flush,
    getCrashlytics,
    lifecycleEvents,
    log,
    navigationTimings,
    recordError,
    routeChanges,
    userActions,
    webVitals,
    xhrRequests,
    adapters,
  };
}
