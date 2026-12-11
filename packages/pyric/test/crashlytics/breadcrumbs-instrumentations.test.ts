/**
 * Unit tests for `@firebase/crashlytics@0.2.1` (`firebase@13.5.0`) breadcrumb
 * instrumentation factories, `breadcrumbs({ capture })` option normalization,
 * and backwards compatibility with zero-argument `breadcrumbs()`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { deleteApp, getApps, initializeApp } from '../../src/app/index.js';
import { bindAppRegistrySandbox, resetAppRegistryForTests } from '../../src/app/internal.js';
import {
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
  type BreadcrumbInstrumentation,
} from '../../src/crashlytics/index.js';
import { resolveClientApp } from '../../src/sandbox/internal/client-app.js';
import { getCrashlyticsBroker } from '../../src/crashlytics/internal.js';
import { CrashlyticsRoutes } from '../../src/crashlytics/next-navigation.js';
import { initializeSandbox, type Sandbox } from '../../src/sandbox/index.js';

describe('pyric/crashlytics breadcrumb instrumentations (firebase@13.5.0 parity)', () => {
  let sandbox: Sandbox;
  const savedWindow = (globalThis as { window?: unknown }).window;
  const savedDocument = (globalThis as { document?: unknown }).document;

  beforeEach(() => {
    resetAppRegistryForTests();
    sandbox = initializeSandbox();
    bindAppRegistrySandbox(sandbox);
  });

  afterEach(async () => {
    for (const app of [...getApps()]) {
      await deleteApp(app).catch(() => undefined);
    }
    resetAppRegistryForTests();
    sandbox.dispose();
    (globalThis as { window?: unknown }).window = savedWindow;
    (globalThis as { document?: unknown }).document = savedDocument;
  });

  test('all() returns all eight instrumentation descriptors with upstream names and kinds', () => {
    const items: BreadcrumbInstrumentation[] = all();

    expect(items).toEqual([
      navigationTimings(),
      webVitals(),
      userActions(),
      fetchRequests(),
      xhrRequests(),
      documentLoads(),
      routeChanges(),
      lifecycleEvents(),
    ]);
    expect(items).toEqual([
      { name: 'navigationTimings', kind: 'logger' },
      { name: 'webVitals', kind: 'logger' },
      { name: 'userActions', kind: 'logger' },
      { name: 'fetchRequests', kind: 'tracer' },
      { name: 'xhrRequests', kind: 'tracer' },
      { name: 'documentLoads', kind: 'tracer' },
      { name: 'routeChanges', kind: 'framework' },
      { name: 'lifecycleEvents', kind: 'core' },
    ]);
  });

  test('breadcrumbs({ capture }) validates input, deduplicates, and normalizes order for getCrashlytics equality', () => {
    expect(() => breadcrumbs({} as unknown as { capture: BreadcrumbInstrumentation[] })).toThrow(
      'breadcrumbs() requires a `capture` array (e.g. breadcrumbs({ capture: all() }))',
    );
    expect(() => breadcrumbs(null as unknown as { capture: BreadcrumbInstrumentation[] })).toThrow(
      'breadcrumbs() requires a `capture` array (e.g. breadcrumbs({ capture: all() }))',
    );

    const app = initializeApp({
      projectId: 'demo-crashlytics-capture',
      appId: '1:500:web:capture',
    });

    const first = getCrashlytics(app, {
      features: [breadcrumbs({ capture: [webVitals(), fetchRequests()] })],
    });
    const reordered = getCrashlytics(app, {
      features: [
        breadcrumbs({
          capture: [
            fetchRequests(),
            webVitals(),
            fetchRequests(),
            null as unknown as BreadcrumbInstrumentation,
          ],
        }),
      ],
    });
    expect(reordered).toBe(first);

    expect(() =>
      getCrashlytics(app, {
        features: [breadcrumbs({ capture: [webVitals()] })],
      }),
    ).toThrow(/different options/i);
  });

  test('breadcrumbs({ capture: [] }) buffers custom logs while suppressing automatic lifecycle and route breadcrumbs', async () => {
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<(event: unknown) => void>>();
    const fakeDoc = {
      visibilityState: 'hidden',
      addEventListener(type: string, fn: () => void) {
        let bucket = docListeners.get(type);
        if (bucket === undefined) {
          bucket = new Set();
          docListeners.set(type, bucket);
        }
        bucket.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    };
    const fakeWin = {
      location: { pathname: '/orders/42' },
      addEventListener(type: string, fn: (event: unknown) => void) {
        let bucket = winListeners.get(type);
        if (bucket === undefined) {
          bucket = new Set();
          winListeners.set(type, bucket);
        }
        bucket.add(fn);
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        winListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = fakeDoc;
    (globalThis as { window?: unknown }).window = fakeWin;

    const app = initializeApp({
      projectId: 'demo-crashlytics-empty-capture',
      appId: '1:501:web:emptycapture',
    });
    const options = { features: [breadcrumbs({ capture: [] })] };
    const handle = getCrashlytics(app, options);

    expect(winListeners.get('popstate')?.size ?? 0).toBe(0);
    expect(winListeners.get('hashchange')?.size ?? 0).toBe(0);

    // Emit a route render and a visibility change: neither should record automatic breadcrumbs.
    CrashlyticsRoutes({ firebaseApp: app, crashlyticsOptions: options });
    for (const fn of docListeners.get('visibilitychange') ?? []) {
      fn();
    }
    log(handle, 'custom-only-crumb', { step: 1 });
    recordError(handle, new Error('empty-capture-boom'));
    await flush(handle);

    const runtime = resolveClientApp(app);
    expect(runtime).toBeDefined();
    const state = getCrashlyticsBroker(runtime!.sandbox).getState('1:501:web:emptycapture');
    expect(state.reports).toHaveLength(1);
    expect(state.reports[0]?.breadcrumbs.map((b) => b.message)).toEqual(['custom-only-crumb']);
  });

  test('breadcrumbs({ capture: [routeChanges(), lifecycleEvents()] }) enables view-boundary and visibility breadcrumbs', async () => {
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<(event: unknown) => void>>();
    (globalThis as { document?: unknown }).document = {
      visibilityState: 'visible',
      addEventListener(type: string, fn: () => void) {
        let bucket = docListeners.get(type);
        if (bucket === undefined) {
          bucket = new Set();
          docListeners.set(type, bucket);
        }
        bucket.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { window?: unknown }).window = {
      location: { pathname: '/checkout' },
      addEventListener(type: string, fn: (event: unknown) => void) {
        let bucket = winListeners.get(type);
        if (bucket === undefined) {
          bucket = new Set();
          winListeners.set(type, bucket);
        }
        bucket.add(fn);
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        winListeners.get(type)?.delete(fn);
      },
    };

    const app = initializeApp({
      projectId: 'demo-crashlytics-enabled-capture',
      appId: '1:502:web:enabledcapture',
    });
    const options = {
      features: [breadcrumbs({ capture: [routeChanges(), lifecycleEvents()] })],
    };
    const handle = getCrashlytics(app, options);

    CrashlyticsRoutes({ firebaseApp: app, crashlyticsOptions: options });
    for (const fn of docListeners.get('visibilitychange') ?? []) {
      fn();
    }
    recordError(handle, new Error('enabled-capture-boom'));
    await flush(handle);

    const runtime = resolveClientApp(app);
    expect(runtime).toBeDefined();
    const state = getCrashlyticsBroker(runtime!.sandbox).getState('1:502:web:enabledcapture');
    expect(state.reports).toHaveLength(1);
    expect(state.reports[0]?.breadcrumbs.map((b) => b.message)).toEqual([
      'Navigation event',
      'visibility:visible',
    ]);
  });
});
