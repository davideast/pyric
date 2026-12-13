/**
 * Regression tests for local rewriting reverse proxies (e.g. a remote-serve
 * shim or Go `httputil.ReverseProxy`) connecting from `127.0.0.1` with `Host`
 * rewritten to `127.0.0.1:<port>`, external browser hostname in
 * `X-Forwarded-Host`, and no `x-pyric-remote-peer` header when
 * `remoteAccess.trustProxy` is `'loopback'`.
 *
 * Ensures HTML bootstrap (Vite middleware, static server, Studio shell),
 * `/__pyric/sdk/*` session bootstrap, `/__pyric/state`, and `/__pyric/init.json`
 * all agree on remote classification and opaque `projectKey` derivation.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeMount } from '../../src/serve/bridge-mount.js';
import { injectServeTags } from '../../src/serve/html-injection.js';
import { createPyricNamespace, type InitPayload } from '../../src/serve/namespace.js';
import { opaqueProjectKey } from '../../src/serve/project-key.js';
import { silentServeLogger, startStaticServer, type ServeHandle } from '../../src/serve/server.js';
import { createStateStore } from '../../src/serve/state-store.js';
import {
  attachViteHtmlSessionBootstrap,
  currentViteHtmlPeerContext,
} from '../../src/serve/vite-generation-middleware.js';

const handles: ServeHandle[] = [];
const mounts: Array<{ close(): Promise<void> }> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (mounts.length > 0) {
    const m = mounts.pop();
    if (m !== undefined) await m.close();
  }
  while (handles.length > 0) {
    const h = handles.pop();
    if (h !== undefined) {
      for (const s of h.servers) {
        s.closeAllConnections?.();
        s.unref();
      }
      if (h.servers.every((s) => s.listening)) {
        await Promise.race([
          h.stop(),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 250);
            timer.unref();
          }),
        ]);
      }
    }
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

function rawHttp(opts: {
  port: number;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: 'GET',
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
    req.end();
  });
}

function runViteMiddleware(
  trustProxy: false | 'loopback',
  token: string,
  headers: Record<string, string>,
): { ctx: { localPeer: boolean; remoteClient: boolean } | undefined; setCookies: string[] } {
  const middlewares: Array<(req: IncomingMessage, res: ServerResponse, next: () => void) => void> = [];
  const fakeServer = {
    config: {
      server: { host: '127.0.0.1', allowedHosts: [] as string[] },
    },
    middlewares: {
      use(fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) {
        middlewares.push(fn);
      },
    },
  };
  attachViteHtmlSessionBootstrap(fakeServer as never, () => token, () => ({
    allowedHosts: ['spaces.proxy.example.com'],
    remoteAccess: { allowedHosts: ['spaces.proxy.example.com'], trustProxy },
  }));

  const setCookies: string[] = [];
  const res = {
    socket: { localPort: 5174, encrypted: false },
    getHeader(name: string) {
      return name.toLowerCase() === 'set-cookie' && setCookies.length > 0 ? setCookies : undefined;
    },
    setHeader(name: string, value: string | string[]) {
      if (name.toLowerCase() === 'set-cookie') {
        setCookies.length = 0;
        if (Array.isArray(value)) setCookies.push(...value);
        else setCookies.push(value);
      }
    },
  } as unknown as ServerResponse;

  let ctx: { localPeer: boolean; remoteClient: boolean } | undefined;
  middlewares[0]!(
    {
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html', ...headers },
      socket: { remoteAddress: '127.0.0.1', localPort: 5174, encrypted: false },
    } as unknown as IncomingMessage,
    res,
    () => {
      ctx = currentViteHtmlPeerContext();
    },
  );
  return { ctx, setCookies };
}

describe('rewriting loopback reverse proxy (X-Forwarded-Host without x-pyric-remote-peer)', () => {
  it('classifies Vite HTML requests via resolveRequestHostContext when trustProxy is loopback', () => {
    const token = 'vite-forwarded-host-token';

    const unauthed = runViteMiddleware('loopback', token, {
      host: '127.0.0.1:5174',
      'x-forwarded-host': 'spaces.proxy.example.com',
      'x-forwarded-proto': 'https',
    });
    expect(unauthed.ctx).toEqual({ localPeer: false, remoteClient: true });
    expect(unauthed.setCookies).toEqual([]);

    const authed = runViteMiddleware('loopback', token, {
      host: '127.0.0.1:5174',
      'x-forwarded-host': 'spaces.proxy.example.com',
      'x-forwarded-proto': 'https',
      cookie: `__pyric_session_5174=${token}`,
    });
    expect(authed.ctx).toEqual({ localPeer: true, remoteClient: true });
    expect(authed.setCookies.length).toBe(1);
    expect(authed.setCookies[0]).toContain('; Secure');

    const disallowedHost = runViteMiddleware('loopback', token, {
      host: '127.0.0.1:5174',
      'x-forwarded-host': 'evil.example.com',
      'x-forwarded-proto': 'https',
      cookie: `__pyric_session_5174=${token}`,
    });
    expect(disallowedHost.ctx).toEqual({ localPeer: false, remoteClient: true });
    expect(disallowedHost.setCookies).toEqual([]);

    const untrustedProxy = runViteMiddleware(false, token, {
      host: '127.0.0.1:5174',
      'x-forwarded-host': 'evil.example.com',
    });
    expect(untrustedProxy.ctx).toEqual({ localPeer: true, remoteClient: false });

    const directLocal = runViteMiddleware('loopback', token, {
      host: '127.0.0.1:5174',
    });
    expect(directLocal.ctx).toEqual({ localPeer: true, remoteClient: false });
    expect(directLocal.setCookies.length).toBe(1);
  });

  it('keeps static HTML, Studio HTML, /__pyric/sdk/*, /__pyric/state, and /__pyric/init.json aligned behind a rewriting proxy', async () => {
    const root = makeTempDir('pyric-fwd-proxy-secret-user-');
    const rawProjectDir = join(root, 'secret-workspace');
    const sdkDir = join(root, 'sdk');
    const siteDir = join(root, 'site');
    mkdirSync(rawProjectDir, { recursive: true });
    mkdirSync(sdkDir, { recursive: true });
    mkdirSync(join(siteDir, 'studio'), { recursive: true });
    writeFileSync(join(rawProjectDir, 'index.html'), '<!doctype html><html><head></head><body>app</body></html>');
    writeFileSync(join(sdkDir, 'app.js'), 'export const sdk = 1;\n');
    writeFileSync(join(siteDir, 'studio-routes.json'), JSON.stringify({ routes: ['studio'] }));
    writeFileSync(
      join(siteDir, 'studio', 'index.html'),
      '<!doctype html><html><head></head><body>studio</body></html>',
    );

    const state = createStateStore(rawProjectDir);
    await state.writeSection('auth', { users: [] });

    const token = 'proxy-token-9876543210';
    const remoteAccess = {
      allowedHosts: ['spaces.proxy.example.com'],
      trustProxy: 'loopback' as const,
    };
    const expectedOpaque = opaqueProjectKey(rawProjectDir);

    const initPayload = (): InitPayload => ({
      rules: null,
      rulesHash: null,
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: 'ws://127.0.0.1/__pyric/sandbox',
      seed: null,
      hosted: true,
      projectKey: rawProjectDir,
    });

    const ns = createPyricNamespace({
      boundHost: '127.0.0.1',
      sdkDir,
      siteUiDir: siteDir,
      initPayload,
      state,
      sessionToken: token,
      remoteAccess,
    });
    const mount = createBridgeMount({
      projectKey: rawProjectDir,
      hosted: true,
      disableAuditLog: true,
      sessionToken: token,
      remoteAccess,
      upgradeGuard: { boundHost: '127.0.0.1', allowedHosts: ['spaces.proxy.example.com'] },
    });
    mounts.push(mount);

    const server = await startStaticServer({
      publicDir: rawProjectDir,
      port: 0,
      host: '127.0.0.1',
      remoteAccess,
      sessionToken: token,
      logger: silentServeLogger(),
      namespaceHandler: async (req, res, url) => (await mount.handler(req, res, url)) || ns(req, res, url),
      transformHtml: (html, ctx) =>
        injectServeTags(html, {
          hosted: {
            projectKey: ctx.remoteClient === true ? opaqueProjectKey(rawProjectDir) : rawProjectDir,
          },
          sessionToken: ctx.localPeer ? token : undefined,
          remotePeer: !ctx.localPeer,
        }),
    });
    handles.push(server);
    const { port } = server;

    const proxyHeaders = {
      host: `127.0.0.1:${port}`,
      'x-forwarded-host': 'spaces.proxy.example.com',
      'x-forwarded-proto': 'https',
    };

    // Unauthenticated proxied GET / must NOT mint a session cookie or leak raw path/token.
    const unauthedHtml = await rawHttp({ port, path: '/', headers: proxyHeaders });
    expect(unauthedHtml.status).toBe(200);
    expect(unauthedHtml.headers['set-cookie']).toBeUndefined();
    expect(unauthedHtml.body).not.toContain('secret-workspace');
    expect(unauthedHtml.body).not.toContain(token);

    // Unauthenticated proxied GET /__pyric/sdk/* must NOT bootstrap a session cookie.
    const unauthedSdk = await rawHttp({
      port,
      path: '/__pyric/sdk/app.js',
      headers: { ...proxyHeaders, 'sec-fetch-site': 'same-origin' },
    });
    expect(unauthedSdk.status).toBe(200);
    expect(unauthedSdk.headers['set-cookie']).toBeUndefined();

    // Unauthenticated proxied GET /__pyric/init.json stays gated with 401 unlock_required.
    const unauthedInit = await rawHttp({
      port,
      path: '/__pyric/init.json',
      headers: { ...proxyHeaders, 'sec-fetch-site': 'same-origin' },
    });
    expect(unauthedInit.status).toBe(401);

    // Authenticated proxied requests share the exact opaque projectKey across HTML, Studio, and init.json.
    const authedProxyHeaders = {
      ...proxyHeaders,
      cookie: `__pyric_session_${port}=${token}`,
      'sec-fetch-site': 'same-origin',
    };
    const authedHtml = await rawHttp({ port, path: '/', headers: authedProxyHeaders });
    expect(authedHtml.status).toBe(200);
    expect(authedHtml.body).toContain(`data-project-key="${expectedOpaque}"`);
    expect(authedHtml.body).not.toContain('secret-workspace');
    const cookieHeader = Array.isArray(authedHtml.headers['set-cookie'])
      ? authedHtml.headers['set-cookie'][0]
      : authedHtml.headers['set-cookie'];
    expect(cookieHeader).toContain('; Secure');

    const authedInit = await rawHttp({ port, path: '/__pyric/init.json', headers: authedProxyHeaders });
    expect(authedInit.status).toBe(200);
    const parsedInit = JSON.parse(authedInit.body) as { projectKey?: string };
    expect(parsedInit.projectKey).toBe(expectedOpaque);

    const authedStudio = await rawHttp({ port, path: '/__pyric/ui/studio/', headers: authedProxyHeaders });
    expect(authedStudio.status).toBe(200);
    expect(authedStudio.body).toContain(expectedOpaque);
    expect(authedStudio.body).not.toContain('secret-workspace');
    expect(authedStudio.body).not.toContain(token);

    const authedState = await rawHttp({ port, path: '/__pyric/state', headers: authedProxyHeaders });
    expect(authedState.status).toBe(200);
    expect(authedState.body).not.toContain('secret-workspace');

    // Disallowed X-Forwarded-Host fails closed even with a valid session cookie.
    const disallowedHtml = await rawHttp({
      port,
      path: '/',
      headers: {
        host: `127.0.0.1:${port}`,
        'x-forwarded-host': 'evil.example.com',
        cookie: `__pyric_session_${port}=${token}`,
      },
    });
    expect(disallowedHtml.headers['set-cookie']).toBeUndefined();
    expect(disallowedHtml.body).not.toContain('secret-workspace');
    expect(disallowedHtml.body).not.toContain(token);

    // Direct local loopback continues to bootstrap with raw projectKey.
    const localHtml = await rawHttp({
      port,
      path: '/',
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(localHtml.status).toBe(200);
    expect(localHtml.headers['set-cookie']).toBeDefined();
    expect(localHtml.body).toContain(`data-project-key="${rawProjectDir}"`);
  }, 15_000);
});
