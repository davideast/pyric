import { describe, expect, test } from 'bun:test';
import { isTransientAuthCaptureError } from '../../src/oracle-run-auth-session.ts';
import type {
  GetBlobCallOutcome,
  GetBytesCallOutcome,
  StorageBrowserBridge,
  StorageBrowserOpenInput,
  StorageBrowserOpenResult,
} from '../../src/storage-browser-client.ts';
import {
  DEFAULT_MAX_OPERATION_RETRY_TIME_MS,
  DEFAULT_STORAGE_BROWSER_PORT,
  bundleStorageBrowserClient,
  resolveStorageBrowserPort,
  withStorageBrowserSession,
  type StorageBrowserInstance,
  type StorageBrowserPage,
} from '../../src/storage-browser-session.ts';

interface BrowserGlobalSlot {
  __pyricStorageBrowserProbe?: StorageBrowserBridge;
}

const DEMO_BUCKET = 'demo-oracle.firebasestorage.app';
const DEMO_OBJECT = 'pyric_oracle/st_demo/getblob/payload.bin';
const DEMO_ID_TOKEN = 'fake-id-token-value-999';
const DEMO_CUSTOM_TOKEN = 'fake-custom-token-value-888';
const DEMO_API_KEY = 'fake-demo-api-key-777';

function okBlobOutcome(bytes: number[], type: string): GetBlobCallOutcome {
  return {
    threw: false,
    threwSynchronously: false,
    code: null,
    errorName: null,
    isFirebaseError: false,
    message: null,
    isBlob: true,
    size: bytes.length,
    type,
    bytes,
  };
}

function errorBlobOutcome(code: string, message: string): GetBlobCallOutcome {
  return {
    threw: true,
    threwSynchronously: false,
    code,
    errorName: 'FirebaseError',
    isFirebaseError: true,
    message,
    isBlob: false,
    size: null,
    type: null,
    bytes: null,
  };
}

function okBytesOutcome(bytes: number[]): GetBytesCallOutcome {
  return {
    threw: false,
    threwSynchronously: false,
    code: null,
    errorName: null,
    isFirebaseError: false,
    message: null,
    isArrayBuffer: true,
    byteLength: bytes.length,
    bytes,
  };
}

function createFakeBrowserHarness(bridge: StorageBrowserBridge) {
  const events: string[] = [];
  const visitedUrls: string[] = [];
  const consoleListeners: Array<(msg: { type(): string; text(): string }) => void> = [];
  const pageErrorListeners: Array<(err: Error) => void> = [];
  const requestFailedListeners: Array<
    (req: { url(): string; failure(): { errorText: string } | null }) => void
  > = [];

  const withBridge = async <R>(work: () => R | Promise<R>): Promise<R> => {
    const slot = globalThis as BrowserGlobalSlot;
    const previous = slot.__pyricStorageBrowserProbe;
    slot.__pyricStorageBrowserProbe = bridge;
    try {
      return await work();
    } finally {
      if (previous === undefined) {
        delete slot.__pyricStorageBrowserProbe;
      } else {
        slot.__pyricStorageBrowserProbe = previous;
      }
    }
  };

  const page: StorageBrowserPage = {
    on(event: string, listener: unknown) {
      if (event === 'console') {
        consoleListeners.push(listener as (msg: { type(): string; text(): string }) => void);
      } else if (event === 'pageerror') {
        pageErrorListeners.push(listener as (err: Error) => void);
      } else if (event === 'requestfailed') {
        requestFailedListeners.push(
          listener as (req: { url(): string; failure(): { errorText: string } | null }) => void,
        );
      }
      return page;
    },
    async goto(url) {
      visitedUrls.push(url);
      events.push('page.goto');
    },
    async waitForFunction(fn) {
      const ready = await withBridge(fn);
      if (!ready) {
        throw new Error('bridge was not ready');
      }
      events.push('page.ready');
    },
    async evaluate(fn, arg) {
      return withBridge(() => fn(arg));
    },
  };

  const browser: StorageBrowserInstance = {
    async newContext() {
      events.push('browser.newContext');
      return {
        async newPage() {
          events.push('context.newPage');
          return page;
        },
        async close() {
          events.push('context.close');
        },
      };
    },
    async close() {
      events.push('browser.close');
    },
  };

  return {
    browser,
    events,
    visitedUrls,
    emitConsole(type: string, text: string) {
      for (const listener of consoleListeners) {
        listener({ type: () => type, text: () => text });
      }
    },
    emitPageError(message: string) {
      for (const listener of pageErrorListeners) {
        listener(new Error(message));
      }
    },
    emitRequestFailed(url: string, errorText: string) {
      for (const listener of requestFailedListeners) {
        listener({ url: () => url, failure: () => ({ errorText }) });
      }
    },
  };
}

describe('storage-browser-session', () => {
  test('resolves and validates loopback browser ports', () => {
    expect(resolveStorageBrowserPort({})).toBe(DEFAULT_STORAGE_BROWSER_PORT);
    expect(resolveStorageBrowserPort({ PYRIC_ORACLE_STORAGE_BROWSER_PORT: '  ' })).toBe(4173);
    expect(resolveStorageBrowserPort({ PYRIC_ORACLE_STORAGE_BROWSER_PORT: '5173' })).toBe(5173);
    expect(resolveStorageBrowserPort({ PYRIC_ORACLE_STORAGE_BROWSER_PORT: '5173' }, 0)).toBe(0);
    expect(resolveStorageBrowserPort({}, 65535)).toBe(65535);

    for (const bad of ['0', '-1', '65536', '4173.5', 'abc', '4173px']) {
      expect(() =>
        resolveStorageBrowserPort({ PYRIC_ORACLE_STORAGE_BROWSER_PORT: bad }),
      ).toThrow(/PYRIC_ORACLE_STORAGE_BROWSER_PORT/);
    }
    expect(() => resolveStorageBrowserPort({}, -1)).toThrow(/0\.\.65535/);
    expect(() => resolveStorageBrowserPort({}, 70000)).toThrow(/0\.\.65535/);
  });

  test('bundles storage-browser-client.ts using the real browser @firebase/storage build', async () => {
    const script = await bundleStorageBrowserClient();
    expect(script.length).toBeGreaterThan(10_000);
    expect(script).toContain('__pyricStorageBrowserProbe');
    expect(script).toContain('XMLHttpRequest');
    expect(script).toMatch(/responseType\s*=\s*["']blob["']/);
    expect(script).not.toContain('getBlob() is only available in Browser-like environments');
    expect(() => new Function(script)).not.toThrow();
  }, 30_000);

  test('serves loopback page, forwards reads, redacts pageerror, and closes in order', async () => {
    const openInputs: StorageBrowserOpenInput[] = [];
    const blobCalls: Array<[string, number | null]> = [];
    const bytesCalls: Array<[string, number | null]> = [];
    const warnings: string[] = [];
    let harness: ReturnType<typeof createFakeBrowserHarness>;

    const bridge: StorageBrowserBridge = {
      async open(input): Promise<StorageBrowserOpenResult> {
        openInputs.push(input);
        harness.events.push('bridge.open');
        return { ok: true };
      },
      async readBlob(fullPath, maxDownloadSizeBytes) {
        blobCalls.push([fullPath, maxDownloadSizeBytes]);
        return okBlobOutcome([1, 2], 'image/png');
      },
      async readBytes(fullPath, maxDownloadSizeBytes) {
        bytesCalls.push([fullPath, maxDownloadSizeBytes]);
        return okBytesOutcome([1, 2]);
      },
      async close() {
        harness.events.push('bridge.close');
      },
    };
    harness = createFakeBrowserHarness(bridge);

    let capturedOrigin = '';
    const result = await withStorageBrowserSession(
      {
        appOptions: {
          apiKey: DEMO_API_KEY,
          appId: '1:123:web:demo',
          projectId: 'demo-oracle',
          storageBucket: DEMO_BUCKET,
        },
        customToken: DEMO_CUSTOM_TOKEN,
        storageBucket: DEMO_BUCKET,
        port: 0,
        bundleScript: async () => 'window.__probeMarker = true;',
        launchBrowser: async () => harness.browser,
        warn: (line) => warnings.push(line),
      },
      async (session) => {
        capturedOrigin = session.origin;
        const htmlRes = await fetch(`${session.origin}/`);
        expect(htmlRes.status).toBe(200);
        expect(await htmlRes.text()).toContain('/probe.js');

        const jsRes = await fetch(`${session.origin}/probe.js`);
        expect(jsRes.status).toBe(200);
        expect(await jsRes.text()).toBe('window.__probeMarker = true;');

        const missingRes = await fetch(`${session.origin}/favicon.ico`);
        expect(missingRes.status).toBe(404);

        harness.emitPageError(`boom ${DEMO_CUSTOM_TOKEN} ${DEMO_API_KEY}`);

        const unbounded = await session.readBlob(DEMO_OBJECT);
        const zero = await session.readBlob(DEMO_OBJECT, 0);
        const bytes = await session.readBytes(DEMO_OBJECT, 6);
        return { unbounded, zero, bytes };
      },
    );

    expect(harness.visitedUrls).toEqual([capturedOrigin]);
    expect(capturedOrigin).toMatch(/^http:\/\/localhost:\d+$/);
    expect(openInputs).toEqual([
      {
        appOptions: {
          apiKey: DEMO_API_KEY,
          appId: '1:123:web:demo',
          projectId: 'demo-oracle',
          storageBucket: DEMO_BUCKET,
        },
        customToken: DEMO_CUSTOM_TOKEN,
        maxOperationRetryTimeMs: DEFAULT_MAX_OPERATION_RETRY_TIME_MS,
      },
    ]);
    expect(blobCalls).toEqual([
      [DEMO_OBJECT, null],
      [DEMO_OBJECT, 0],
    ]);
    expect(bytesCalls).toEqual([[DEMO_OBJECT, 6]]);
    expect(result.unbounded.type).toBe('image/png');
    expect(result.bytes.byteLength).toBe(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(DEMO_CUSTOM_TOKEN);
    expect(warnings[0]).not.toContain(DEMO_API_KEY);
    expect(harness.events.slice(-3)).toEqual(['bridge.close', 'context.close', 'browser.close']);
    await expect(fetch(`${capturedOrigin}/`)).rejects.toThrow();
  });

  test('skips browser launch on CORS failure, preserves open error code, and wraps missing Chromium', async () => {
    let launches = 0;
    let stops = 0;
    await expect(
      withStorageBrowserSession(
        {
          appOptions: { apiKey: DEMO_API_KEY, projectId: 'demo-oracle', storageBucket: DEMO_BUCKET },
          customToken: DEMO_CUSTOM_TOKEN,
          storageBucket: DEMO_BUCKET,
          corsCanary: { objectPath: DEMO_OBJECT, idToken: DEMO_ID_TOKEN },
          fetchImpl: async () => new Response(null, { status: 200 }),
          bundleScript: async () => '',
          startServer: () => ({
            port: 4173,
            stop: () => {
              stops += 1;
            },
          }),
          launchBrowser: async () => {
            launches += 1;
            throw new Error('should not launch');
          },
        },
        async () => 'unreachable',
      ),
    ).rejects.toThrow(/OPTIONS failed/);
    expect(launches).toBe(0);
    expect(stops).toBe(1);

    const failingOpenBridge: StorageBrowserBridge = {
      async open() {
        return {
          ok: false,
          code: 'auth/too-many-requests',
          name: 'FirebaseError',
          message: `Firebase: throttled ${DEMO_CUSTOM_TOKEN}`,
        };
      },
      async readBlob() {
        return okBlobOutcome([], '');
      },
      async readBytes() {
        return okBytesOutcome([]);
      },
      async close() {
        throw new Error('should not close unopened bridge');
      },
    };
    const openHarness = createFakeBrowserHarness(failingOpenBridge);
    let openErr: unknown = null;
    try {
      await withStorageBrowserSession(
        {
          appOptions: { apiKey: DEMO_API_KEY, projectId: 'demo-oracle', storageBucket: DEMO_BUCKET },
          customToken: DEMO_CUSTOM_TOKEN,
          storageBucket: DEMO_BUCKET,
          bundleScript: async () => '',
          startServer: () => ({
            port: 4173,
            stop: () => {
              stops += 1;
            },
          }),
          launchBrowser: async () => openHarness.browser,
        },
        async () => 'unreachable',
      );
    } catch (err) {
      openErr = err;
    }
    expect(isTransientAuthCaptureError(openErr)).toBe(true);
    expect((openErr as Error).name).toBe('FirebaseError');
    expect((openErr as Error).message).not.toContain(DEMO_CUSTOM_TOKEN);
    expect(openHarness.events.slice(-2)).toEqual(['context.close', 'browser.close']);
    expect(stops).toBe(2);

    await expect(
      withStorageBrowserSession(
        {
          appOptions: { apiKey: DEMO_API_KEY, projectId: 'demo-oracle', storageBucket: DEMO_BUCKET },
          customToken: DEMO_CUSTOM_TOKEN,
          storageBucket: DEMO_BUCKET,
          bundleScript: async () => '',
          startServer: () => ({
            port: 4173,
            stop: () => {
              stops += 1;
            },
          }),
          launchBrowser: async () => {
            throw new Error("browserType.launch: Executable doesn't exist at /missing/chrome");
          },
        },
        async () => 'unreachable',
      ),
    ).rejects.toThrow(/bunx playwright install chromium/);
    expect(stops).toBe(3);
  });

  test('rejects retry-limit-exceeded and CORS-blocked reads while allowing normal 404 outcomes', async () => {
    let harness: ReturnType<typeof createFakeBrowserHarness>;
    const bridge: StorageBrowserBridge = {
      async open() {
        return { ok: true };
      },
      async readBlob(fullPath) {
        if (fullPath.endsWith('missing.bin')) {
          return errorBlobOutcome('storage/object-not-found', 'Object does not exist.');
        }
        if (fullPath.endsWith('recovered.bin')) {
          harness.emitRequestFailed(
            'https://firebasestorage.googleapis.com/v0/b/demo/o/recovered.bin?alt=media',
            'net::ERR_FAILED',
          );
          return okBlobOutcome([9], 'application/octet-stream');
        }
        harness.emitConsole(
          'error',
          `Access blocked by CORS policy: No Access-Control-Allow-Origin (${DEMO_API_KEY})`,
        );
        return errorBlobOutcome('storage/retry-limit-exceeded', 'Max retry time exceeded.');
      },
      async readBytes() {
        return {
          threw: true,
          threwSynchronously: false,
          code: 'storage/canceled',
          errorName: 'FirebaseError',
          isFirebaseError: true,
          message: 'canceled',
          isArrayBuffer: false,
          byteLength: null,
          bytes: null,
        };
      },
      async close() {
        harness.events.push('bridge.close');
      },
    };
    harness = createFakeBrowserHarness(bridge);

    let readErr: unknown = null;
    try {
      await withStorageBrowserSession(
        {
          appOptions: { apiKey: DEMO_API_KEY, projectId: 'demo-oracle', storageBucket: DEMO_BUCKET },
          customToken: DEMO_CUSTOM_TOKEN,
          storageBucket: DEMO_BUCKET,
          bundleScript: async () => '',
          startServer: () => ({ port: 4173, stop: () => undefined }),
          launchBrowser: async () => harness.browser,
        },
        async (session) => {
          const missing = await session.readBlob('pyric_oracle/r/missing.bin');
          expect(missing.code).toBe('storage/object-not-found');
          const recovered = await session.readBlob('pyric_oracle/r/recovered.bin');
          expect(recovered.bytes).toEqual([9]);
          await expect(session.readBytes('pyric_oracle/r/canceled.bin')).rejects.toThrow(
            /storage\/canceled/,
          );
          await session.readBlob('pyric_oracle/r/blocked.bin');
        },
      );
    } catch (err) {
      readErr = err;
    }
    expect(readErr).toBeInstanceOf(Error);
    expect((readErr as Error).message).toContain('storage/retry-limit-exceeded');
    expect((readErr as Error).message).toContain('blocked by CORS policy');
    expect((readErr as Error).message).toContain('gcloud storage buckets update');
    expect((readErr as Error).message).not.toContain(DEMO_API_KEY);
    expect(harness.events.slice(-3)).toEqual(['bridge.close', 'context.close', 'browser.close']);
  });
});
