import { afterEach, describe, expect, it } from 'bun:test';
import { fork } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ViteDevServer } from 'vite';
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp } from 'pyric-admin/app';
import { getAuth as getAdminAuth } from 'pyric-admin/auth';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import { encodeJson } from 'pyric/sandbox/internal';
import { connectRemoteSandbox } from '../../src/remote/index.js';
import { registerHostedRestHandler } from '../../src/serve/rest-auth-rtdb.js';
import { attachViteHostedRestMiddleware } from '../../src/serve/vite-hosted-rest-middleware.js';
import { ensureAuth, type HostCtx } from '../../src/serve/worker/host.js';
import { setDatabaseRules } from '../../src/serve/worker/host/rules.js';
import { useTempDirs } from '../use-temp-dirs.js';
import { resolveNodeExecutable } from './require-node-on-path.js';
import { MockRes, type PyricMiddleware, type PyricReq } from './vite-plugin-harness.js';

const PROJECT_ID = 'demo-project';
const NODE_MODULES_PATH = fileURLToPath(new URL('../../../../node_modules', import.meta.url));
const HOST_SCRIPT_PATH = fileURLToPath(new URL('./fixtures/vite-hosted-rest-host.mjs', import.meta.url));
const makeTempDir = useTempDirs('pyric-vite-hosted-rest-');
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const next = cleanups.pop();
    if (next !== undefined) await next();
  }
}, 20_000);

function makeUnsignedOidcJwt(claims: Record<string, unknown>): string {
  return `${encodeJson({ alg: 'none', typ: 'JWT' })}.${encodeJson(claims)}.`;
}

function rawLoopbackRequest(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'GET',
        agent: false,
        headers: { connection: 'close', ...(opts.headers ?? {}) },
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

function createViteProjectFixture(viteConfigSource: string): string {
  const parent = realpathSync(makeTempDir());
  const root = join(parent, 'app');
  mkdirSync(join(root, 'public'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  symlinkSync(NODE_MODULES_PATH, join(root, 'node_modules'), 'dir');
  writeFileSync(join(root, 'index.html'), '<!doctype html><html><body>vite rest fixture</body></html>');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'vite-rest-fixture', private: true, type: 'module' }));
  writeFileSync(join(root, 'public/manifest.json'), JSON.stringify({ short_name: 'vite-demo' }));
  writeFileSync(join(root, 'public/data.json'), JSON.stringify({ source: 'public-static' }));
  writeFileSync(join(root, 'src/config.json'), JSON.stringify({ feature: 'vite-module-json' }));
  writeFileSync(join(root, '.firebaserc'), JSON.stringify({ projects: { default: PROJECT_ID } }));
  writeFileSync(join(root, 'vite.config.mjs'), viteConfigSource);
  writeFileSync(
    join(root, 'database.default.rules.json'),
    JSON.stringify({
      rules: {
        items: {
          $itemId: {
            '.read': 'auth != null',
            '.write': 'auth != null',
          },
        },
        messages: {
          '.read': 'auth != null',
          '.write': 'auth != null',
        },
      },
    }),
  );
  writeFileSync(
    join(root, 'database.shard-00.rules.json'),
    JSON.stringify({
      rules: {
        '.read': 'auth != null',
        '.write': 'auth != null',
      },
    }),
  );
  writeFileSync(
    join(root, 'firebase.json'),
    JSON.stringify({
      database: [
        { instance: `${PROJECT_ID}-default-rtdb`, rules: 'database.default.rules.json' },
        { instance: 'shard-00', rules: 'database.shard-00.rules.json' },
      ],
    }),
  );
  return root;
}

async function startHostedViteNodeServer(root: string): Promise<{ port: number; close(): Promise<void> }> {
  const execPath = resolveNodeExecutable();
  const child = fork(HOST_SCRIPT_PATH, [root], {
    execPath,
    execArgv: [],
    silent: true,
  });
  const ready = Promise.withResolvers<number>();
  const exited = Promise.withResolvers<number | null>();
  let stderr = '';
  child.stdout?.resume();
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('error', (error) => {
    ready.reject(error);
    exited.reject(error);
  });
  void exited.promise.catch(() => {});
  child.once('exit', (code) => {
    exited.resolve(code);
    ready.reject(new Error(`Hosted Vite exited before readiness (${code}): ${stderr}`));
  });
  child.once('message', (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'port' in message && typeof message.port === 'number') {
      ready.resolve(message.port);
      return;
    }
    ready.reject(new Error(`Hosted Vite sent invalid readiness payload: ${JSON.stringify(message)}`));
  });
  const startupTimer = setTimeout(() => ready.reject(new Error(`Hosted Vite startup timed out: ${stderr}`)), 30_000);
  let port: number;
  try {
    port = await ready.promise;
  } catch (error) {
    child.kill('SIGKILL');
    await exited.promise.catch(() => {});
    throw error;
  } finally {
    clearTimeout(startupTimer);
  }
  const close = async (): Promise<void> => {
    const isRunning = child.exitCode === null && child.signalCode === null;
    const closeTimer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      if (isRunning) child.send('close');
      const code = await exited.promise;
      if (code !== 0) throw new Error(`Hosted Vite did not close cleanly (${code}): ${stderr}`);
    } catch (error) {
      child.kill('SIGKILL');
      await exited.promise.catch(() => {});
      throw error;
    } finally {
      clearTimeout(closeTimer);
    }
  };
  cleanups.push(close);
  return { port, close };
}

function invokeMiddleware(
  handler: PyricMiddleware,
  opts: {
    method?: string;
    url: string;
    host?: string;
    remoteAddress?: string;
    headers?: Record<string, string>;
  },
): Promise<{ statusCode: number; body: string; nexted: boolean }> {
  const response = new MockRes();
  const req = {
    method: opts.method ?? 'GET',
    url: opts.url,
    originalUrl: opts.url,
    headers: { host: opts.host ?? '127.0.0.1:5173', ...(opts.headers ?? {}) },
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1', localPort: 5173 },
  } as unknown as PyricReq;
  return new Promise((resolve) => {
    response.on('finish', () => resolve({ statusCode: response.statusCode, body: response.body, nexted: false }));
    handler(req, response, () => resolve({ statusCode: 0, body: '', nexted: true }));
  });
}

describe('attachViteHostedRestMiddleware unit invariants', () => {
  it('yields when disposed or unregistered, ignores Vite allowedHosts: true, and enforces peer/token guards', async () => {
    const sandbox = initializeSandbox();
    const ctx: HostCtx = {
      sandbox,
      flushPersistence: async () => {},
      db: getFirestore(sandbox),
      instanceId: 'vite-rest-unit',
      rtdbProjectId: PROJECT_ID,
      defaultRtdbInstance: `${PROJECT_ID}-default-rtdb`,
      subs: new Map(),
    };
    ensureAuth(ctx);
    setDatabaseRules(ctx, undefined, JSON.stringify({ rules: { '.read': true, '.write': true } }));

    const sessionToken = `vite-unit-token-${Math.random().toString(36).slice(2)}`;
    const registered = registerHostedRestHandler(sessionToken, { ctx });
    cleanups.push(async () => {
      registered.unregister();
      sandbox.dispose();
    });

    let middleware: PyricMiddleware | undefined;
    const stubServer = {
      config: {
        server: {
          host: '127.0.0.1',
          allowedHosts: true as true | string[],
        },
      },
      middlewares: {
        use(fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) {
          middleware = fn as unknown as PyricMiddleware;
        },
      },
    };
    const dispose = attachViteHostedRestMiddleware({
      server: stubServer as unknown as Pick<ViteDevServer, 'config' | 'middlewares'>,
      sessionToken,
      requireSessionToken: true,
    });
    expect(middleware).toBeDefined();
    if (middleware === undefined) return;

    // Normal static GET/HEAD *.json without RTDB selector defers to Vite.
    expect((await invokeMiddleware(middleware, { url: '/manifest.json' })).nexted).toBe(true);
    expect((await invokeMiddleware(middleware, { url: '/src/config.json?import' })).nexted).toBe(true);
    expect((await invokeMiddleware(middleware, { method: 'HEAD', url: '/data.json' })).nexted).toBe(true);

    // Non-loopback peer is rejected (403 remote-peer).
    const remotePeer = await invokeMiddleware(middleware, {
      url: '/probe.json?shallow=true',
      remoteAddress: '203.0.113.5',
    });
    expect(remotePeer.nexted).toBe(false);
    expect(remotePeer.statusCode).toBe(403);
    expect(JSON.parse(remotePeer.body).reason).toBe('remote-peer');

    // Vite `allowedHosts: true` never bypasses the DNS-rebinding guard.
    const reboundHost = await invokeMiddleware(middleware, {
      url: '/probe.json?shallow=true',
      host: 'evil.example:5173',
      headers: { 'x-pyric-session-token': sessionToken },
    });
    expect(reboundHost.nexted).toBe(false);
    expect(reboundHost.statusCode).toBe(403);
    expect(JSON.parse(reboundHost.body).reason).toBe('disallowed-host');

    // requireSessionToken blocks loopback requests without token (401) and admits with token (200).
    const missingToken = await invokeMiddleware(middleware, { url: '/probe.json?shallow=true' });
    expect(missingToken.statusCode).toBe(401);
    const withToken = await invokeMiddleware(middleware, {
      url: '/probe.json?shallow=true',
      headers: { 'x-pyric-session-token': sessionToken },
    });
    expect(withToken.statusCode).toBe(200);
    expect(JSON.parse(withToken.body)).toBeNull();

    // Unregistering causes middleware to yield via next().
    registered.unregister();
    expect(
      (
        await invokeMiddleware(middleware, {
          url: '/probe.json?shallow=true',
          headers: { 'x-pyric-session-token': sessionToken },
        })
      ).nexted,
    ).toBe(true);

    // Disposing the generation deactivates its permanent middleware layer.
    const reregistered = registerHostedRestHandler(sessionToken, { ctx });
    cleanups.push(async () => {
      reregistered.unregister();
    });
    dispose();
    expect(
      (
        await invokeMiddleware(middleware, {
          url: '/probe.json?shallow=true',
          headers: { 'x-pyric-session-token': sessionToken },
        })
      ).nexted,
    ).toBe(true);
  });
});

describe('pyric({ hosted: true }) Vite dev server Auth/RTDB REST integration', () => {
  it('serves Auth REST and sharded RTDB GET/PUT/POST/PATCH/DELETE while preserving static .json assets and guard enforcement', async () => {
    const root = createViteProjectFixture(
      `import { pyric } from '@pyric/cli/vite';
export default {
  plugins: [pyric({ hosted: true, ui: false, project: '${PROJECT_ID}', bridge: { disableAuditLog: true } })],
  server: { allowedHosts: true },
};
`,
    );
    const { port } = await startHostedViteNodeServer(root);
    expect(port).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${port}`;

    // Static public and module .json assets keep serving untouched from Vite.
    const staticManifest = await fetch(`${base}/manifest.json`);
    expect(staticManifest.status).toBe(200);
    expect(await staticManifest.json()).toEqual({ short_name: 'vite-demo' });

    const headManifest = await fetch(`${base}/manifest.json`, { method: 'HEAD' });
    expect(headManifest.status).toBe(200);

    const staticData = await fetch(`${base}/data.json`);
    expect(staticData.status).toBe(200);
    expect(await staticData.json()).toEqual({ source: 'public-static' });

    const moduleJson = await fetch(`${base}/src/config.json`);
    expect(moduleJson.status).toBe(200);
    expect(await moduleJson.text()).toContain('vite-module-json');

    // Auth REST: Identity Toolkit signInWithIdp + custom token + Secure Token refresh.
    const idpRes = await fetch(`${base}/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-api-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        postBody: `id_token=${encodeURIComponent(makeUnsignedOidcJwt({ sub: 'uid-ava', email: 'ava@example.com' }))}&providerId=google.com`,
        requestUri: 'http://localhost',
        returnSecureToken: true,
      }),
    });
    expect(idpRes.status).toBe(200);
    const idpJson = (await idpRes.json()) as { localId: string; idToken: string; refreshToken: string };
    expect(idpJson.localId).toBe('uid-ava');

    const refreshRes = await fetch(`${base}/securetoken.googleapis.com/v1/token?key=demo-api-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(idpJson.refreshToken)}`,
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { id_token: string; user_id: string };
    expect(refreshed.user_id).toBe('uid-ava');

    const remote = await connectRemoteSandbox({ url: base });
    const adminApp = initializeAdminApp(
      { sandbox: remote, projectId: PROJECT_ID },
      `vite-rest-admin-${Math.random().toString(36).slice(2)}`,
    );
    cleanups.push(async () => {
      await deleteAdminApp(adminApp).catch(() => {});
      remote.close?.();
    });
    const customToken = await getAdminAuth(adminApp).createCustomToken('uid-custom');
    const customRes = await fetch(`${base}/v1/accounts:signInWithCustomToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    });
    expect(customRes.status).toBe(200);
    const customJson = (await customRes.json()) as { idToken: string };
    expect(customJson.idToken.length).toBeGreaterThan(0);

    // RTDB REST: PUT, GET, PATCH, POST (push), shallow GET, DELETE on default instance.
    const authQuery = `auth=${encodeURIComponent(refreshed.id_token)}`;
    const putRes = await fetch(`${base}/items/doc1.json?${authQuery}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Initial', count: 1, updatedAt: { '.sv': 'timestamp' } }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { title: string; count: number; updatedAt: number };
    expect(putBody.title).toBe('Initial');
    expect(typeof putBody.updatedAt).toBe('number');

    const patchRes = await fetch(`${base}/items/doc1.json?${authQuery}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Updated' }),
    });
    expect(patchRes.status).toBe(200);

    const getRes = await fetch(`${base}/items/doc1.json?${authQuery}`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ title: 'Updated', count: 1, updatedAt: putBody.updatedAt });

    const shallowRes = await fetch(`${base}/items/doc1.json?shallow=true&${authQuery}`);
    expect(shallowRes.status).toBe(200);
    expect(await shallowRes.json()).toEqual({ title: true, count: true, updatedAt: true });

    const postRes = await fetch(`${base}/messages.json?${authQuery}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'hello via vite', createdAt: { '.sv': 'timestamp' } }),
    });
    expect(postRes.status).toBe(200);
    const pushed = (await postRes.json()) as { name: string };
    expect(pushed.name.startsWith('-')).toBe(true);
    const readPushed = await fetch(`${base}/messages/${encodeURIComponent(pushed.name)}.json`, {
      headers: { authorization: `Bearer ${refreshed.id_token}` },
    });
    expect(readPushed.status).toBe(200);
    const pushedVal = (await readPushed.json()) as { body: string; createdAt: number };
    expect(pushedVal.body).toBe('hello via vite');
    expect(typeof pushedVal.createdAt).toBe('number');

    const deleteRes = await fetch(`${base}/items/doc1.json?${authQuery}`, { method: 'DELETE' });
    expect(deleteRes.status).toBe(200);
    expect(await (await fetch(`${base}/items/doc1.json?${authQuery}`)).json()).toBeNull();

    // Multi-instance RTDB routing via ?ns=shard-00 and explicit selector overriding static filename.
    const shardPost = await fetch(`${base}/rooms/r1/events.json?ns=shard-00&${authQuery}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ step: 'entered' }),
    });
    expect(shardPost.status).toBe(200);
    const shardKey = ((await shardPost.json()) as { name: string }).name;
    const shardGet = await fetch(`${base}/rooms/r1/events/${encodeURIComponent(shardKey)}.json`, {
      headers: {
        authorization: `Bearer ${refreshed.id_token}`,
        'x-pyric-database-instance': 'shard-00',
      },
    });
    expect(shardGet.status).toBe(200);
    expect(await shardGet.json()).toEqual({ step: 'entered' });

    const explicitManifestShard = await fetch(`${base}/manifest.json?ns=shard-00&${authQuery}`);
    expect(explicitManifestShard.status).toBe(200);
    expect(await explicitManifestShard.json()).toBeNull();

    const unauthShard = await fetch(`${base}/rooms/r1/events.json?ns=shard-00`);
    expect(unauthShard.status).toBe(403);
    expect(await unauthShard.json()).toEqual({ error: 'Permission denied' });

    // Guard enforcement: cross-origin, cross-site, and disallowed Host (even with allowedHosts: true).
    const crossOrigin = await fetch(`${base}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: 'any' }),
    });
    expect(crossOrigin.status).toBe(403);

    const crossSite = await fetch(`${base}/items/doc1.json?${authQuery}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);

    const reboundHost = await rawLoopbackRequest({
      port,
      method: 'POST',
      path: '/v1/token',
      headers: { host: `evil.example:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: 'any' }),
    });
    expect(reboundHost.status).toBe(403);
    expect(JSON.parse(reboundHost.body).reason).toBe('disallowed-host');
  }, 60_000);

  it('enforces remoteAccess session authentication on remote Hosts in hosted Vite', async () => {
    const root = createViteProjectFixture(
      `import { pyric } from '@pyric/cli/vite';
export default {
  plugins: [
    pyric({
      hosted: true,
      ui: false,
      project: '${PROJECT_ID}',
      bridge: { disableAuditLog: true },
      remoteAccess: { allowedHosts: ['.tailnet.ts.net'] },
    }),
  ],
  server: { allowedHosts: ['.tailnet.ts.net'] },
};
`,
    );
    const { port } = await startHostedViteNodeServer(root);
    const base = `http://127.0.0.1:${port}`;

    // Obtain the per-boot session token from the local HTML bootstrap response.
    const htmlRes = await fetch(`${base}/`, { headers: { accept: 'text/html', connection: 'close' } });
    expect(htmlRes.status).toBe(200);
    const htmlBody = await htmlRes.text();
    const tokenMatch = htmlBody.match(/"sessionToken":"([^"]+)"/);
    const sessionToken = tokenMatch?.[1];
    expect(typeof sessionToken).toBe('string');
    if (sessionToken === undefined) return;

    // Remote Host without session token fails closed with 401 unlock_required.
    const unauthRemote = await rawLoopbackRequest({
      port,
      method: 'POST',
      path: '/v1/accounts:signInWithIdp',
      headers: {
        host: `box.tailnet.ts.net:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        postBody: `id_token=${encodeURIComponent(makeUnsignedOidcJwt({ sub: 'uid-remote', email: 'remote@example.com' }))}&providerId=google.com`,
      }),
    });
    expect(unauthRemote.status).toBe(401);
    expect(JSON.parse(unauthRemote.body).error).toBe('unlock_required');

    // Remote Host with valid per-boot session token succeeds on both Auth REST and RTDB REST.
    const authedRemote = await rawLoopbackRequest({
      port,
      method: 'POST',
      path: '/v1/accounts:signInWithIdp',
      headers: {
        host: `box.tailnet.ts.net:${port}`,
        'content-type': 'application/json',
        'x-pyric-session-token': sessionToken,
      },
      body: JSON.stringify({
        postBody: `id_token=${encodeURIComponent(makeUnsignedOidcJwt({ sub: 'uid-remote', email: 'remote@example.com' }))}&providerId=google.com`,
      }),
    });
    expect(authedRemote.status).toBe(200);
    const remoteAuth = JSON.parse(authedRemote.body) as { localId: string; idToken: string };
    expect(remoteAuth.localId).toBe('uid-remote');

    const unauthRemoteRtdb = await rawLoopbackRequest({
      port,
      method: 'POST',
      path: `/messages.json?auth=${encodeURIComponent(remoteAuth.idToken)}`,
      headers: {
        host: `box.tailnet.ts.net:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: 'blocked without session token' }),
    });
    expect(unauthRemoteRtdb.status).toBe(401);

    const authedRemoteRtdb = await rawLoopbackRequest({
      port,
      method: 'POST',
      path: `/messages.json?auth=${encodeURIComponent(remoteAuth.idToken)}`,
      headers: {
        host: `box.tailnet.ts.net:${port}`,
        'content-type': 'application/json',
        'x-pyric-session-token': sessionToken,
      },
      body: JSON.stringify({ text: 'pushed over remoteAccess' }),
    });
    expect(authedRemoteRtdb.status).toBe(200);
    const remotePush = JSON.parse(authedRemoteRtdb.body) as { name: string };
    expect(remotePush.name.startsWith('-')).toBe(true);
  }, 60_000);
});
