import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPyricNamespace, type InitPayload } from '../../src/serve/namespace.js';
import { silentServeLogger, startStaticServer, type ServeHandle } from '../../src/serve/server.js';
import { createSiteTreeHandler } from '../../src/serve/site-tree.js';
import {
  buildUnlockRedirectPath,
  isBrowserHtmlNavigation,
  UNLOCK_PATH,
} from '../../src/serve/unlock-route.js';

const SECRET_TOKEN = 'studio-unlock-redirect-secret-0123456789';
const PROXY_HOST = '8768-demo.proxy.example.com';

const handles: ServeHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle !== undefined) await handle.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sampleInit(): InitPayload {
  return {
    rules: 'rules_version = "2";',
    rulesHash: 'redirect-test-hash',
    storageRules: null,
    storageRulesHash: null,
    bridgeUrl: 'ws://localhost:3473/__pyric/sandbox',
    seed: null,
  };
}

function rawHttp(opts: {
  hostname?: string;
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: opts.hostname ?? '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'GET',
        agent: false,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function canBindIpv6Loopback(): Promise<boolean> {
  const probe = createServer();
  return new Promise<boolean>((resolve) => {
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => {
      probe.close(() => resolve(true));
    });
  });
}

function makeSiteFixture(root: string): { sdkDir: string; siteDir: string } {
  const sdkDir = join(root, 'sdk');
  const siteDir = join(root, 'site');
  mkdirSync(sdkDir, { recursive: true });
  mkdirSync(join(siteDir, 'crashlytics'), { recursive: true });
  mkdirSync(join(siteDir, 'storage'), { recursive: true });
  mkdirSync(join(siteDir, '_astro'), { recursive: true });
  writeFileSync(join(siteDir, 'studio-routes.json'), JSON.stringify({ routes: ['crashlytics', 'storage'] }));
  writeFileSync(join(siteDir, 'index.html'), '<!doctype html><html><head></head><body>HOME_SECRET</body></html>');
  writeFileSync(
    join(siteDir, 'crashlytics', 'index.html'),
    '<!doctype html><html><head></head><body>CRASHLYTICS_READY</body></html>',
  );
  writeFileSync(
    join(siteDir, 'storage', 'index.html'),
    '<!doctype html><html><head></head><body>STORAGE_READY</body></html>',
  );
  writeFileSync(join(siteDir, '_astro', 'app.js'), 'export const studioBundle = "SECRET";\n');
  return { sdkDir, siteDir };
}

describe('isBrowserHtmlNavigation and buildUnlockRedirectPath', () => {
  it('distinguishes top-level HTML document navigations from fetches, iframes, and assets', () => {
    expect(
      isBrowserHtmlNavigation(
        {
          method: 'GET',
          headers: {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
          },
        },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(true);
    expect(
      isBrowserHtmlNavigation(
        { method: 'HEAD', headers: { accept: 'text/html' } },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(true);
    expect(
      isBrowserHtmlNavigation(
        {
          method: 'GET',
          headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
        },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(true);
    expect(
      isBrowserHtmlNavigation(
        {
          method: 'GET',
          headers: {
            accept: 'text/html,*/*;q=0.8',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
          },
        },
        '/__pyric/ui/storage/uploads/logo.png',
      ),
    ).toBe(true);

    // Non-navigation fetches, wildcard accepts, q=0 html, iframes, POSTs, and static assets stay false.
    expect(isBrowserHtmlNavigation({ method: 'GET', headers: {} }, '/__pyric/ui/crashlytics/')).toBe(false);
    expect(
      isBrowserHtmlNavigation({ method: 'GET', headers: { accept: '*/*' } }, '/__pyric/ui/crashlytics/'),
    ).toBe(false);
    expect(
      isBrowserHtmlNavigation(
        { method: 'GET', headers: { accept: 'application/json, text/plain, */*' } },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(false);
    expect(
      isBrowserHtmlNavigation(
        { method: 'GET', headers: { accept: 'text/html;q=0, */*;q=0.8' } },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(false);
    expect(
      isBrowserHtmlNavigation(
        {
          method: 'GET',
          headers: { accept: 'text/html', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
        },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(false);
    expect(
      isBrowserHtmlNavigation(
        {
          method: 'GET',
          headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
        },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(false);
    expect(
      isBrowserHtmlNavigation(
        { method: 'POST', headers: { accept: 'text/html' } },
        '/__pyric/ui/crashlytics/',
      ),
    ).toBe(false);
    expect(
      isBrowserHtmlNavigation(
        {
          method: 'GET',
          headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
        },
        '/__pyric/ui/_astro/app.js',
      ),
    ).toBe(false);
    expect(
      isBrowserHtmlNavigation(
        {
          method: 'GET',
          headers: { accept: 'image/png,*/*;q=0.8', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
        },
        '/__pyric/ui/storage/uploads/logo.png',
      ),
    ).toBe(false);
  });

  it('sanitizes next targets and blocks open redirects or prefix escapes', () => {
    expect(
      buildUnlockRedirectPath('/__pyric/ui/crashlytics/?tab=issues', '/__pyric/ui/', '/__pyric/ui'),
    ).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2Fcrashlytics%2F%3Ftab%3Dissues');
    expect(buildUnlockRedirectPath('/__pyric/ui', '/__pyric/ui/', '/__pyric/ui')).toBe(
      '/__pyric/unlock?next=%2F__pyric%2Fui',
    );

    for (const unsafe of [
      '//evil.example/phish',
      'https://evil.example/phish',
      '/__pyric/ui/..\\evil',
      '/__pyric/ui/../state',
      '/__pyric/ui/%2e%2e/state',
      '/__pyric/ui/doc:1',
      '/__pyric/ui/bad\r\nLocation: https://evil.example',
      '/__pyric/unlock?next=/',
    ]) {
      expect(buildUnlockRedirectPath(unsafe, '/__pyric/ui/', '/__pyric/ui'), unsafe).toBe(
        '/__pyric/unlock?next=%2F__pyric%2Fui%2F',
      );
    }
  });
});

describe('Studio /__pyric/ui/* browser unlock redirect flow', () => {
  it('redirects top-level browser navigations to /__pyric/unlock while keeping API/asset/header requests 401 and leaking zero tokens', async () => {
    const root = makeTempDir('pyric-ui-unlock-redirect-');
    const { sdkDir, siteDir } = makeSiteFixture(root);
    const remoteAccess = {
      allowedHosts: ['.proxy.example.com'],
      trustProxy: 'loopback' as const,
      browserUnlock: true,
    };
    const ns = createPyricNamespace({
      boundHost: 'localhost',
      sdkDir,
      siteUiDir: siteDir,
      initPayload: sampleInit,
      sessionToken: SECRET_TOKEN,
      remoteAccess,
    });
    const server = await startStaticServer({
      publicDir: root,
      port: 0,
      host: 'localhost',
      remoteAccess,
      sessionToken: SECRET_TOKEN,
      namespaceHandler: ns,
      logger: silentServeLogger(),
    });
    handles.push(server);

    const proxyBaseHeaders = {
      host: `localhost:${server.port}`,
      'x-forwarded-host': PROXY_HOST,
      'x-forwarded-proto': 'https',
    };

    // 1. Top-level browser GET navigation redirects cleanly to /__pyric/unlock?next=...
    const navRes = await rawHttp({
      port: server.port,
      path: '/__pyric/ui/crashlytics/?filter=fatal',
      headers: {
        ...proxyBaseHeaders,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'sec-fetch-site': 'none',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    expect(navRes.status).toBe(302);
    expect(navRes.headers.location).toBe(
      '/__pyric/unlock?next=%2F__pyric%2Fui%2Fcrashlytics%2F%3Ffilter%3Dfatal',
    );
    expect(navRes.headers['cache-control']).toBe('no-store');
    expect(navRes.headers['x-frame-options']).toBe('DENY');
    expect(navRes.headers['referrer-policy']).toBe('no-referrer');
    expect(navRes.headers['set-cookie']).toBeUndefined();
    expect(navRes.body).not.toContain(SECRET_TOKEN);
    expect(navRes.body).not.toContain('CRASHLYTICS_READY');

    // 2. HEAD browser navigation returns 302 with empty body.
    const headNavRes = await rawHttp({
      port: server.port,
      path: '/__pyric/ui/crashlytics/',
      method: 'HEAD',
      headers: {
        ...proxyBaseHeaders,
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    expect(headNavRes.status).toBe(302);
    expect(headNavRes.headers.location).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2Fcrashlytics%2F');
    expect(headNavRes.body).toBe('');

    // 3. Paths rejected by validateUnlockNextPath fall back to /__pyric/ui/ (never redirect into 400 or escape prefix).
    const colonPathRes = await rawHttp({
      port: server.port,
      path: '/__pyric/ui/doc:1',
      headers: {
        ...proxyBaseHeaders,
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    expect(colonPathRes.status).toBe(302);
    expect(colonPathRes.headers.location).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2F');

    const rawHandler = createSiteTreeHandler(
      siteDir,
      undefined,
      undefined,
      SECRET_TOKEN,
      'localhost',
      undefined,
      ['.proxy.example.com'],
      false,
      remoteAccess,
    );
    const invokeRaw = (rawUrl: string): { status: number; location: string | undefined; body: string } => {
      let status = 0;
      let location: string | undefined;
      let body = '';
      const mockRes = {
        writeHead(code: number, extra?: Record<string, string>) {
          status = code;
          location = extra?.location;
          return mockRes;
        },
        end(chunk?: string) {
          if (chunk) body += chunk;
          return mockRes;
        },
      } as unknown as ServerResponse;
      rawHandler(
        {
          method: 'GET',
          url: rawUrl,
          headers: {
            ...proxyBaseHeaders,
            accept: 'text/html',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
          },
          socket: { remoteAddress: '127.0.0.1', localPort: server.port },
        } as unknown as IncomingMessage,
        mockRes,
        new URL(`http://localhost:${server.port}/__pyric/ui/`),
      );
      return { status, location, body };
    };
    for (const rawUnsafe of ['/__pyric/ui/%2e%2e/state', '/__pyric/ui/foo\\bar']) {
      const reply = invokeRaw(rawUnsafe);
      expect(reply.status, rawUnsafe).toBe(302);
      expect(reply.location, rawUnsafe).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2F');
    }
    const backslashDot = invokeRaw('/__pyric/ui/..\\evil');
    expect(backslashDot.status).toBe(401);
    expect(backslashDot.location).toBeUndefined();
    expect(backslashDot.body).toContain('/__pyric/unlock?next=%2F__pyric%2Fui%2F');
    expect(backslashDot.body).not.toContain('evil');

    // 4. Following redirect to /__pyric/unlock serves the styled unlock page (with stale-cookie notice when stale).
    const unlockPage = await rawHttp({
      port: server.port,
      path: navRes.headers.location!,
      headers: {
        ...proxyBaseHeaders,
        accept: 'text/html',
        cookie: `__pyric_session_${server.port}=old-boot-token`,
      },
    });
    expect(unlockPage.status).toBe(200);
    expect(unlockPage.headers['content-type']).toContain('text/html');
    expect(unlockPage.headers['cache-control']).toBe('no-store');
    expect(unlockPage.body).toContain('Unlock Pyric session');
    expect(unlockPage.body).toContain('id="stale-cookie-notice"');
    expect(unlockPage.body).not.toContain(SECRET_TOKEN);

    // 5. Programmatic fetch(), JSON, curl (*/*), iframe, static asset, and wrong explicit header stay 401 plain text.
    const nonNavCases: Array<{ label: string; path: string; headers: Record<string, string> }> = [
      { label: 'bare client', path: '/__pyric/ui/crashlytics/', headers: proxyBaseHeaders },
      { label: 'curl wildcard', path: '/__pyric/ui/crashlytics/', headers: { ...proxyBaseHeaders, accept: '*/*' } },
      { label: 'json client', path: '/__pyric/ui/crashlytics/', headers: { ...proxyBaseHeaders, accept: 'application/json' } },
      {
        label: 'cors fetch',
        path: '/__pyric/ui/crashlytics/',
        headers: { ...proxyBaseHeaders, accept: 'text/html', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
      },
      {
        label: 'iframe nav',
        path: '/__pyric/ui/crashlytics/',
        headers: { ...proxyBaseHeaders, accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
      },
      {
        label: 'static js asset',
        path: '/__pyric/ui/_astro/app.js',
        headers: { ...proxyBaseHeaders, accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      },
      {
        label: 'wrong explicit token header',
        path: '/__pyric/ui/crashlytics/',
        headers: {
          ...proxyBaseHeaders,
          accept: 'text/html',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
          'x-pyric-session-token': 'wrong-token',
        },
      },
    ];
    for (const testCase of nonNavCases) {
      const res = await rawHttp({ port: server.port, path: testCase.path, headers: testCase.headers });
      expect(res.status, testCase.label).toBe(401);
      expect(res.headers['content-type'], testCase.label).toContain('text/plain');
      expect(res.headers['cache-control'], testCase.label).toBe('no-store');
      expect(res.headers.location, testCase.label).toBeUndefined();
      expect(res.body, testCase.label).not.toContain(SECRET_TOKEN);
      expect(res.body, testCase.label).not.toContain('SECRET');
      expect(res.body, testCase.label).not.toContain('CRASHLYTICS_READY');
      if (testCase.label === 'wrong explicit token header') {
        expect(res.body).toBe('Unauthorized: invalid session capability token');
      }
    }

    // 6. Pairing over POST /__pyric/unlock sets Secure HttpOnly cookie and unlocks Crashlytics Studio
    //    (verified over IPv6 ::1 as well when available on the OS).
    const connectHost = (await canBindIpv6Loopback()) ? '::1' : '127.0.0.1';
    const pairRes = await rawHttp({
      hostname: connectHost,
      port: server.port,
      path: UNLOCK_PATH,
      method: 'POST',
      headers: {
        ...proxyBaseHeaders,
        origin: `https://${PROXY_HOST}`,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: SECRET_TOKEN, next: '/__pyric/ui/crashlytics/?filter=fatal' }),
    });
    expect(pairRes.status).toBe(200);
    expect(JSON.parse(pairRes.body)).toEqual({
      ok: true,
      next: '/__pyric/ui/crashlytics/?filter=fatal',
    });
    const setCookie = Array.isArray(pairRes.headers['set-cookie'])
      ? (pairRes.headers['set-cookie'][0] ?? '')
      : (pairRes.headers['set-cookie'] ?? '');
    expect(setCookie).toContain(`__pyric_session_${server.port}=`);
    expect(setCookie).toContain('; Secure');
    const cookiePair = setCookie.split(';', 1)[0] ?? '';

    const studioRes = await rawHttp({
      hostname: connectHost,
      port: server.port,
      path: '/__pyric/ui/crashlytics/?filter=fatal',
      headers: {
        ...proxyBaseHeaders,
        accept: 'text/html',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        cookie: cookiePair,
      },
    });
    expect(studioRes.status).toBe(200);
    expect(studioRes.body).toContain('CRASHLYTICS_READY');
    expect(studioRes.body).not.toContain(SECRET_TOKEN);
  });

  it('keeps browser navigations at plain-text 401 when browserUnlock is false', () => {
    const root = makeTempDir('pyric-ui-no-unlock-');
    const { siteDir } = makeSiteFixture(root);
    const handler = createSiteTreeHandler(
      siteDir,
      undefined,
      undefined,
      SECRET_TOKEN,
      'localhost',
      undefined,
      ['.proxy.example.com'],
      false,
      { allowedHosts: ['.proxy.example.com'], trustProxy: 'loopback', browserUnlock: false },
    );
    let status = 0;
    let body = '';
    const headers: Record<string, string> = {};
    const res = {
      writeHead(code: number, extra?: Record<string, string>) {
        status = code;
        if (extra) Object.assign(headers, extra);
        return res;
      },
      end(chunk?: string) {
        if (chunk) body += chunk;
        return res;
      },
    } as unknown as ServerResponse;
    handler(
      {
        method: 'GET',
        url: '/__pyric/ui/crashlytics/',
        headers: {
          host: PROXY_HOST,
          accept: 'text/html',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        },
        socket: { remoteAddress: '127.0.0.1', localPort: 3473 },
      } as unknown as IncomingMessage,
      res,
      new URL(`https://${PROXY_HOST}/__pyric/ui/crashlytics/`),
    );
    expect(status).toBe(401);
    expect(headers.location).toBeUndefined();
    expect(body).toBe('Unauthorized: invalid session capability token');
  });

  it('redirects browser HTML navigations on missing Studio assets when remoteAccess browserUnlock is enabled', async () => {
    const root = makeTempDir('pyric-ui-missing-assets-');
    const sdkDir = join(root, 'sdk');
    mkdirSync(sdkDir, { recursive: true });
    const remoteAccess = { allowedHosts: ['.proxy.example.com'], trustProxy: 'loopback' as const };
    const ns = createPyricNamespace({
      boundHost: 'localhost',
      sdkDir,
      initPayload: sampleInit,
      sessionToken: SECRET_TOKEN,
      remoteAccess,
      studio: {},
    });
    const server = await startStaticServer({
      publicDir: root,
      port: 0,
      host: 'localhost',
      remoteAccess,
      sessionToken: SECRET_TOKEN,
      namespaceHandler: ns,
      logger: silentServeLogger(),
    });
    handles.push(server);

    const res = await rawHttp({
      port: server.port,
      path: '/__pyric/ui/studio/',
      headers: {
        host: PROXY_HOST,
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2Fstudio%2F');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
