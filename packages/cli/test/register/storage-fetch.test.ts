/**
 * Unit tests for `@pyric/cli/register`'s server-side Storage `fetch()`
 * interceptor (`storage-fetch.ts` and `storage-fetch-scope.ts`).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { HostTrust } from 'pyric/sandbox/internal';
import {
  createStorageFetchWrapper,
  installStorageFetchIntercept,
  STORAGE_FETCH_ENV,
} from '../../src/register/storage-fetch.js';
import type { ActiveStorageScope } from '../../src/register/storage-fetch-scope.js';
import { hostTrustFor, trustedFetch } from '../../src/remote/loopback-tls.js';
import { useTempDirs } from '../use-temp-dirs.js';

const makeTempDir = useTempDirs('pyric-storage-fetch-unit-');

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly signal?: AbortSignal | null;
}

function makeMockHarness(opts: {
  origin?: string;
  health?: Record<string, unknown>;
  init?: Record<string, unknown>;
  objects?: Record<string, { body: string; contentType?: string }>;
  requireToken?: string;
  upstreamResponse?: (url: string, init?: RequestInit) => Response;
} = {}) {
  const origin = opts.origin ?? 'http://127.0.0.1:44110';
  const health = opts.health ?? { status: 'ok', mode: 'sandbox', project: 'sandbox', sandboxConnected: true };
  const initPayload = opts.init ?? {
    hosted: true,
    databaseInstances: { defaultInstance: 'demo-project-default-rtdb', projectId: 'demo-project', rules: {} },
    storageBucketRules: {},
  };
  const objects = opts.objects ?? {
    'demo-project.appspot.com/items/hello.txt': { body: 'hello', contentType: 'text/plain' },
    'demo-project.firebasestorage.app/items/hello.txt': { body: 'hello-modern', contentType: 'text/plain' },
    'custom-assets-bucket/media/pic.txt': { body: 'custom-bytes', contentType: 'text/plain' },
  };

  const localCalls: RecordedCall[] = [];
  const upstreamCalls: RecordedCall[] = [];
  let healthProbes = 0;
  let initProbes = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const hdrs = new Headers(
      init?.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined,
    );
    const headersRecord = Object.fromEntries(hdrs.entries());
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    if (url === `${origin}/__pyric/health`) {
      healthProbes += 1;
      return new Response(JSON.stringify(health), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === `${origin}/__pyric/init.json`) {
      initProbes += 1;
      return new Response(JSON.stringify(initPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.startsWith(`${origin}/__pyric/storage/v0/b/`)) {
      localCalls.push({ url, method, headers: headersRecord, signal });
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      if (opts.requireToken !== undefined && headersRecord['x-pyric-session-token'] !== opts.requireToken) {
        return new Response('Forbidden', { status: 403 });
      }
      if (headersRecord['x-pyric-byte-route'] !== '1' && opts.requireToken === undefined) {
        return new Response('Missing byte route header', { status: 403 });
      }
      const parsed = new URL(url);
      const rest = parsed.pathname.slice('/__pyric/storage/v0/b/'.length);
      const slash = rest.indexOf('/o/');
      const bucket = decodeURIComponent(rest.slice(0, slash));
      const objectPath = decodeURIComponent(rest.slice(slash + 3));
      const found = objects[`${bucket}/${objectPath}`];
      if (found === undefined) {
        return new Response('No such object.', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      const bytes = Buffer.from(found.body, 'utf8');
      const rangeHeader = headersRecord.range;
      if (rangeHeader !== undefined) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (match !== null) {
          const start = Number(match[1]);
          const end = match[2] === '' ? bytes.length - 1 : Math.min(Number(match[2]), bytes.length - 1);
          const slice = bytes.subarray(start, end + 1);
          return new Response(method === 'HEAD' ? null : slice, {
            status: 206,
            headers: {
              'content-type': found.contentType ?? 'application/octet-stream',
              'content-range': `bytes ${start}-${end}/${bytes.length}`,
              'content-length': String(slice.length),
            },
          });
        }
      }
      return new Response(method === 'HEAD' ? null : bytes, {
        status: 200,
        headers: {
          'content-type': found.contentType ?? 'application/octet-stream',
          'content-length': String(bytes.length),
          'accept-ranges': 'bytes',
        },
      });
    }

    upstreamCalls.push({ url, method, headers: headersRecord, signal });
    if (opts.upstreamResponse) return opts.upstreamResponse(url, init);
    return new Response(`upstream:${method}:${url}`, { status: 200 });
  }) as unknown as typeof fetch;

  return {
    origin,
    mockFetch,
    localCalls,
    upstreamCalls,
    probeCounts: () => ({ healthProbes, initProbes }),
  };
}

function emptyScope(): ActiveStorageScope {
  return { projectIds: new Set(), buckets: new Set() };
}

describe('createStorageFetchWrapper', () => {
  it('rewrites string, URL, and Request inputs for active-project Storage URLs', async () => {
    const h = makeMockHarness();
    const wrapped = createStorageFetchWrapper({
      activatedSandbox: `remote:${h.origin}`,
      activatedSessionToken: 'sess-tok-1',
      originalFetch: h.mockFetch,
      env: {},
      cwd: () => '/nonexistent-cwd',
      isLiveActive: () => false,
      resolveHost: async () => ({ serveUrl: h.origin, wsBase: h.origin, token: 'sess-tok-1' }),
      resolveProjectId: () => undefined,
      readProcessApps: emptyScope,
    });

    // 1. string input (firebasestorage.googleapis.com)
    const r1 = await wrapped(
      'https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fhello.txt?alt=media',
    );
    expect(r1.status).toBe(200);
    expect(await r1.text()).toBe('hello');
    expect(h.localCalls[0]?.url).toBe(
      `${h.origin}/__pyric/storage/v0/b/demo-project.appspot.com/o/items%2Fhello.txt?alt=media`,
    );
    expect(h.localCalls[0]?.headers['x-pyric-byte-route']).toBe('1');
    expect(h.localCalls[0]?.headers['x-pyric-session-token']).toBe('sess-tok-1');

    // 2. URL input (firebasestorage.app + token preserved + generation dropped)
    const r2 = await wrapped(
      new URL(
        'https://firebasestorage.googleapis.com/v0/b/demo-project.firebasestorage.app/o/items%2Fhello.txt?alt=media&token=tok-1&generation=12345',
      ),
    );
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe('hello-modern');
    expect(h.localCalls[1]?.url).toBe(
      `${h.origin}/__pyric/storage/v0/b/demo-project.firebasestorage.app/o/items%2Fhello.txt?alt=media&token=tok-1`,
    );

    // 3. Request input (storage.googleapis.com form + Range + conditional headers)
    const req = new Request('https://storage.googleapis.com/demo-project.appspot.com/items/hello.txt', {
      method: 'GET',
      headers: {
        range: 'bytes=1-3',
        'if-none-match': '"etag-1"',
        origin: 'https://app.example.com',
        'sec-fetch-site': 'cross-site',
      },
    });
    const r3 = await wrapped(req);
    expect(r3.status).toBe(206);
    expect(await r3.text()).toBe('ell');
    expect(h.localCalls[2]?.headers.range).toBe('bytes=1-3');
    expect(h.localCalls[2]?.headers['if-none-match']).toBe('"etag-1"');
    expect(h.localCalls[2]?.headers.origin).toBeUndefined();
    expect(h.localCalls[2]?.headers['sec-fetch-site']).toBeUndefined();

    // 4. HEAD request via Request + init override
    const headReq = new Request(
      'https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fhello.txt?alt=media',
      { headers: { 'x-original': 'drop-me' } },
    );
    const r4 = await wrapped(headReq, { method: 'HEAD', headers: { 'if-modified-since': 'Wed, 01 Jan 2025 00:00:00 GMT' } });
    expect(r4.status).toBe(200);
    expect(r4.headers.get('content-length')).toBe('5');
    expect(await r4.text()).toBe('');
    expect(h.localCalls[3]?.method).toBe('HEAD');
    expect(h.localCalls[3]?.headers['x-original']).toBeUndefined();
    expect(h.localCalls[3]?.headers['if-modified-since']).toBe('Wed, 01 Jan 2025 00:00:00 GMT');

    // 5. Missing object returns 404 from local byte route
    const r5 = await wrapped(
      'https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fmissing.txt?alt=media',
    );
    expect(r5.status).toBe(404);
    expect(h.upstreamCalls).toHaveLength(0);
    // Host probe was cached across all calls
    expect(h.probeCounts()).toEqual({ healthProbes: 1, initProbes: 1 });
  });

  it('scopes strictly to active project and configured buckets, passing other buckets and third-party URLs through', async () => {
    const h = makeMockHarness({
      init: {
        hosted: true,
        databaseInstances: { defaultInstance: 'demo-project-default-rtdb', projectId: 'demo-project', rules: {} },
        storageBucketRules: { 'custom-assets-bucket': { rules: '', rulesHash: 'h1' } },
      },
    });
    const wrapped = createStorageFetchWrapper({
      activatedSandbox: `remote:${h.origin}`,
      originalFetch: h.mockFetch,
      env: {},
      cwd: () => '/nonexistent-cwd',
      isLiveActive: () => false,
      resolveHost: async () => ({ serveUrl: h.origin, wsBase: h.origin }),
      resolveProjectId: () => undefined,
      readProcessApps: emptyScope,
    });

    // Configured bucket in firebase.json matches
    const customRes = await wrapped('https://storage.cloud.google.com/custom-assets-bucket/media/pic.txt');
    expect(customRes.status).toBe(200);
    expect(await customRes.text()).toBe('custom-bytes');

    // Other-project bucket passes through untouched
    const otherBucketRes = await wrapped(
      'https://firebasestorage.googleapis.com/v0/b/other-project.appspot.com/o/items%2Fhello.txt?alt=media',
    );
    expect(await otherBucketRes.text()).toContain('upstream:GET:https://firebasestorage.googleapis.com');

    // Public third-party GCS bucket passes through untouched
    const publicGcsRes = await wrapped('https://storage.googleapis.com/public-models/weights.bin');
    expect(await publicGcsRes.text()).toContain('upstream:GET:https://storage.googleapis.com/public-models/weights.bin');

    // Cloud Storage JSON API passes through untouched
    const jsonApiRes = await wrapped(
      'https://storage.googleapis.com/storage/v1/b/demo-project.appspot.com/o/items%2Fhello.txt',
    );
    expect(await jsonApiRes.text()).toContain('upstream:GET:https://storage.googleapis.com/storage/v1/');

    // Unrelated domain passes through untouched
    const unrelatedRes = await wrapped('https://api.example.com/v1/items');
    expect(await unrelatedRes.text()).toBe('upstream:GET:https://api.example.com/v1/items');

    // Non-GET/HEAD methods pass through untouched even for active-project buckets
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const writeRes = await wrapped(
        'https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fhello.txt?alt=media',
        { method },
      );
      expect(await writeRes.text()).toContain(`upstream:${method}:`);
    }
    const postReqRes = await wrapped(
      new Request('https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fhello.txt', {
        method: 'POST',
        body: 'payload',
      }),
    );
    expect(await postReqRes.text()).toContain('upstream:POST:');

    expect(h.localCalls).toHaveLength(1);
    expect(h.upstreamCalls).toHaveLength(10);
  });

  it('never intercepts in live mode, against a live host, on non-hosted sandboxes, in local mode, or when opted out', async () => {
    const targetUrl =
      'https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fhello.txt?alt=media';

    // 1. Live register active
    const hLiveReg = makeMockHarness();
    const liveRegWrapped = createStorageFetchWrapper({
      activatedSandbox: `remote:${hLiveReg.origin}`,
      originalFetch: hLiveReg.mockFetch,
      env: {},
      isLiveActive: () => true,
      resolveHost: async () => ({ serveUrl: hLiveReg.origin, wsBase: hLiveReg.origin }),
      resolveProjectId: () => 'demo-project',
      readProcessApps: emptyScope,
    });
    expect(await (await liveRegWrapped(targetUrl)).text()).toContain('upstream:GET:');
    expect(hLiveReg.probeCounts()).toEqual({ healthProbes: 0, initProbes: 0 });

    // 2. Host reports live mode on /__pyric/health
    const hLiveHost = makeMockHarness({
      health: { status: 'ok', mode: 'sandbox', live: { projectId: 'demo-project' } },
    });
    const liveHostWrapped = createStorageFetchWrapper({
      activatedSandbox: `remote:${hLiveHost.origin}`,
      originalFetch: hLiveHost.mockFetch,
      env: {},
      isLiveActive: () => false,
      resolveHost: async () => ({ serveUrl: hLiveHost.origin, wsBase: hLiveHost.origin }),
      resolveProjectId: () => 'demo-project',
      readProcessApps: emptyScope,
    });
    expect(await (await liveHostWrapped(targetUrl)).text()).toContain('upstream:GET:');
    expect(hLiveHost.localCalls).toHaveLength(0);

    // 3. Non-hosted browser SharedWorker sandbox (hosted: false)
    const hSharedWorker = makeMockHarness({
      init: { hosted: false, databaseInstances: { projectId: 'demo-project', rules: {} } },
    });
    const sharedWorkerWrapped = createStorageFetchWrapper({
      activatedSandbox: `remote:${hSharedWorker.origin}`,
      originalFetch: hSharedWorker.mockFetch,
      env: {},
      isLiveActive: () => false,
      resolveHost: async () => ({ serveUrl: hSharedWorker.origin, wsBase: hSharedWorker.origin }),
      resolveProjectId: () => 'demo-project',
      readProcessApps: emptyScope,
    });
    expect(await (await sharedWorkerWrapped(targetUrl)).text()).toContain('upstream:GET:');
    expect(hSharedWorker.localCalls).toHaveLength(0);

    // 4. Local in-process mode (PYRIC_SANDBOX=local)
    const hLocal = makeMockHarness();
    const localWrapped = createStorageFetchWrapper({
      activatedSandbox: 'local',
      originalFetch: hLocal.mockFetch,
      env: {},
      isLiveActive: () => false,
      resolveHost: async () => ({ serveUrl: hLocal.origin, wsBase: hLocal.origin }),
      resolveProjectId: () => 'demo-project',
      readProcessApps: emptyScope,
    });
    expect(await (await localWrapped(targetUrl)).text()).toContain('upstream:GET:');
    expect(hLocal.probeCounts()).toEqual({ healthProbes: 0, initProbes: 0 });

    // 5. Opt-out toggle PYRIC_REGISTER_FETCH_STORAGE=0
    const hOptOut = makeMockHarness();
    const optOutWrapped = createStorageFetchWrapper({
      activatedSandbox: `remote:${hOptOut.origin}`,
      originalFetch: hOptOut.mockFetch,
      env: { [STORAGE_FETCH_ENV]: '0' },
      isLiveActive: () => false,
      resolveHost: async () => ({ serveUrl: hOptOut.origin, wsBase: hOptOut.origin }),
      resolveProjectId: () => 'demo-project',
      readProcessApps: emptyScope,
    });
    expect(await (await optOutWrapped(targetUrl)).text()).toContain('upstream:GET:');
    expect(hOptOut.probeCounts()).toEqual({ healthProbes: 0, initProbes: 0 });
  });

  it('installStorageFetchIntercept leaves globalThis.fetch untouched when opted out, in local mode, or in live mode', () => {
    const saved = globalThis.fetch;
    try {
      installStorageFetchIntercept({
        activatedSandbox: 'remote:http://127.0.0.1:44110',
        env: { [STORAGE_FETCH_ENV]: '0' },
        isLiveActive: () => false,
      });
      expect(globalThis.fetch).toBe(saved);

      installStorageFetchIntercept({
        activatedSandbox: 'local',
        env: {},
        isLiveActive: () => false,
      });
      expect(globalThis.fetch).toBe(saved);

      installStorageFetchIntercept({
        activatedSandbox: 'remote:http://127.0.0.1:44110',
        env: {},
        isLiveActive: () => true,
      });
      expect(globalThis.fetch).toBe(saved);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it('preserves AbortSignal and does not retry an aborted request', async () => {
    const h = makeMockHarness();
    let resolveCount = 0;
    const wrapped = createStorageFetchWrapper({
      activatedSandbox: `remote:${h.origin}`,
      originalFetch: h.mockFetch,
      env: {},
      isLiveActive: () => false,
      resolveHost: async () => {
        resolveCount += 1;
        return { serveUrl: h.origin, wsBase: h.origin };
      },
      resolveProjectId: () => undefined,
      readProcessApps: emptyScope,
    });
    const controller = new AbortController();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(
      wrapped(
        'https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fhello.txt?alt=media',
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(resolveCount).toBe(1);
  });

  it('re-discovers and retries once when the hosted sandbox restarts on a new port', async () => {
    const first = makeMockHarness({ origin: 'http://127.0.0.1:44111' });
    const second = makeMockHarness({ origin: 'http://127.0.0.1:44112' });
    let hostDown = false;
    let resolveCount = 0;
    const combinedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(first.origin)) {
        if (hostDown && url.includes('/__pyric/storage/')) {
          throw new Error('connect ECONNREFUSED');
        }
        return first.mockFetch(input, init);
      }
      return second.mockFetch(input, init);
    }) as unknown as typeof fetch;

    const wrapped = createStorageFetchWrapper({
      activatedSandbox: 'remote',
      originalFetch: combinedFetch,
      env: {},
      isLiveActive: () => false,
      resolveHost: async () => {
        resolveCount += 1;
        const active = resolveCount === 1 ? first.origin : second.origin;
        return { serveUrl: active, wsBase: active };
      },
      resolveProjectId: () => undefined,
      readProcessApps: emptyScope,
    });

    const url = 'https://firebasestorage.googleapis.com/v0/b/demo-project.appspot.com/o/items%2Fhello.txt?alt=media';
    expect(await (await wrapped(url)).text()).toBe('hello');
    hostDown = true;
    expect(await (await wrapped(url)).text()).toBe('hello');
    expect(resolveCount).toBe(2);
    expect(second.localCalls).toHaveLength(1);
  });

  it('reuses pinned loopback TLS trust for HTTPS hosted sandboxes and leaves global fetch untouched', async () => {
    const dir = makeTempDir('https-pin-');
    const keyPath = join(dir, 'server.key');
    const certPath = join(dir, 'server.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { stdio: 'ignore' },
    );
    const key = readFileSync(keyPath, 'utf8');
    const cert = readFileSync(certPath, 'utf8');

    const seenTrustedOrigins: string[] = [];
    let trustedCalls = 0;
    const servers: HttpsServer[] = [];
    try {
      const server = createHttpsServer({ key, cert }, (req, res) => {
        if (req.url === '/__pyric/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', mode: 'sandbox', sandboxConnected: true }));
          return;
        }
        if (req.url === '/__pyric/init.json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              hosted: true,
              databaseInstances: { projectId: 'demo-https', rules: {} },
            }),
          );
          return;
        }
        if (req.url?.startsWith('/__pyric/storage/v0/b/demo-https.appspot.com/o/items%2Fhello.txt')) {
          if (req.headers['x-pyric-session-token'] !== 'https-tok') {
            res.writeHead(403).end('Forbidden');
            return;
          }
          const body = Buffer.from('hello-https', 'utf8');
          res.writeHead(200, {
            'content-type': 'text/plain',
            'content-length': String(body.length),
          });
          res.end(req.method === 'HEAD' ? undefined : body);
          return;
        }
        res.writeHead(404).end('No such object.');
      });
      servers.push(server);
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const port = (server.address() as AddressInfo).port;
      const httpsOrigin = `https://127.0.0.1:${port}`;
      const trust = hostTrustFor(httpsOrigin, { cert });
      expect(trust).not.toBeNull();

      let originalCalled = 0;
      const originalSpy = (async () => {
        originalCalled += 1;
        return new Response('unexpected-original', { status: 500 });
      }) as unknown as typeof fetch;

      const wrapped = createStorageFetchWrapper({
        activatedSandbox: `remote:${httpsOrigin}`,
        activatedSessionToken: 'https-tok',
        originalFetch: originalSpy,
        env: {},
        isLiveActive: () => false,
        resolveHost: async () => ({ serveUrl: httpsOrigin, wsBase: httpsOrigin, token: 'https-tok' }),
        resolveTrust: () => trust as HostTrust,
        honorsPin: () => true,
        createTrustedFetch: (t) => {
          seenTrustedOrigins.push(t.origin);
          const inner = trustedFetch(t);
          return (input, init) => {
            trustedCalls += 1;
            return inner(input, init);
          };
        },
        resolveProjectId: () => undefined,
        readProcessApps: emptyScope,
      });

      const getRes = await wrapped(
        'https://firebasestorage.googleapis.com/v0/b/demo-https.appspot.com/o/items%2Fhello.txt?alt=media',
      );
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).toBe('hello-https');

      const headRes = await wrapped(
        'https://firebasestorage.googleapis.com/v0/b/demo-https.appspot.com/o/items%2Fhello.txt?alt=media',
        { method: 'HEAD' },
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-length')).toBe('11');
      expect(await headRes.text()).toBe('');

      // Trusted fetcher created once and reused across health, init, GET, and HEAD
      expect(seenTrustedOrigins).toEqual([httpsOrigin]);
      expect(trustedCalls).toBe(4);
      expect(originalCalled).toBe(0);
    } finally {
      await Promise.all(
        servers.map((srv) => new Promise<void>((done) => srv.close(() => done()))),
      );
    }
  });
});
