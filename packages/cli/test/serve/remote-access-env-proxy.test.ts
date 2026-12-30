import { afterEach, describe, expect, it } from 'bun:test';
import { fork } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeConfig, type UserConfig } from 'vite';
import {
  resolveEnvViteAllowedHosts,
  resolveRemoteAccessConfig,
} from '../../src/serve/remote-access-config.js';
import { parseEnvRemoteHosts } from '../../src/serve/remote-access-parse.js';
import { UNLOCK_PATH } from '../../src/serve/unlock-route.js';
import { pyric } from '../../src/serve/vite-plugin.js';
import { useTempDirs } from '../use-temp-dirs.js';
import { resolveNodeExecutable } from './require-node-on-path.js';

const NODE_MODULES_PATH = fileURLToPath(new URL('../../../../node_modules', import.meta.url));
const HOST_SCRIPT_PATH = fileURLToPath(new URL('./fixtures/vite-hosted-rest-host.mjs', import.meta.url));
const makeTempDir = useTempDirs('pyric-remote-env-proxy-');
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const next = cleanups.pop();
    if (next !== undefined) await next();
  }
}, 20_000);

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

function createPlainViteProject(viteConfigSource: string): string {
  const parent = realpathSync(makeTempDir());
  const root = join(parent, 'app');
  mkdirSync(root, { recursive: true });
  symlinkSync(NODE_MODULES_PATH, join(root, 'node_modules'), 'dir');
  writeFileSync(
    join(root, 'index.html'),
    '<!doctype html><html><head><title>env-proxy</title></head><body>ok</body></html>',
  );
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'env-proxy-fixture', private: true, type: 'module' }));
  writeFileSync(join(root, 'vite.config.mjs'), viteConfigSource);
  return root;
}

function cleanRemoteEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PYRIC_PROXY;
  delete env.PYRIC_ALLOWED_HOSTS;
  delete env.PYRIC_ALLOW_REMOTE_PEERS;
  delete env.PYRIC_TRUST_PROXY;
  return { ...env, ...overrides };
}

async function startHostedViteNodeServer(
  root: string,
  envOverrides: Record<string, string>,
): Promise<{ port: number; close(): Promise<void> }> {
  const child = fork(HOST_SCRIPT_PATH, [root], {
    execPath: resolveNodeExecutable(),
    execArgv: [],
    env: cleanRemoteEnv(envOverrides),
    silent: true,
  });
  const ready = Promise.withResolvers<number>();
  const exited = Promise.withResolvers<number | null>();
  let stderr = '';
  child.stdout?.resume();
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.on('error', (error) => { ready.reject(error); exited.reject(error); });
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

function extractSetCookie(headers: IncomingHttpHeaders): string {
  const value = headers['set-cookie'];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function withTemporaryEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('env-driven loopback-proxy remoteAccess resolution', () => {
  it('activates fail-closed loopback-proxy remoteAccess from PYRIC_PROXY or non-empty PYRIC_ALLOWED_HOSTS', () => {
    expect(resolveRemoteAccessConfig({ env: { PYRIC_PROXY: 'workstation.example.com' } })).toEqual({
      allowedHosts: ['workstation.example.com'],
      remoteAccess: {
        allowedHosts: ['workstation.example.com'],
        allowPeers: 'loopback',
        trustProxy: 'loopback',
        browserUnlock: true,
        allowLiveRemotePeers: false,
      },
    });

    expect(
      resolveRemoteAccessConfig({ env: { PYRIC_PROXY: ' .proxy.example.com , workstation.example.com:8443 ' } }),
    ).toEqual({
      allowedHosts: ['.proxy.example.com', 'workstation.example.com:8443'],
      remoteAccess: {
        allowedHosts: ['.proxy.example.com', 'workstation.example.com:8443'],
        allowPeers: 'loopback',
        trustProxy: 'loopback',
        browserUnlock: true,
        allowLiveRemotePeers: false,
      },
    });

    expect(resolveRemoteAccessConfig({ env: { PYRIC_ALLOWED_HOSTS: 'workstation.example.com' } })).toEqual({
      allowedHosts: ['workstation.example.com'],
      remoteAccess: {
        allowedHosts: ['workstation.example.com'],
        allowPeers: 'loopback',
        trustProxy: 'loopback',
        browserUnlock: true,
        allowLiveRemotePeers: false,
      },
    });

    const combined = resolveRemoteAccessConfig({
      env: {
        PYRIC_ALLOWED_HOSTS: 'a.example.com, shared.example.com',
        PYRIC_PROXY: 'shared.example.com, .tailnet.ts.net',
      },
    });
    expect(combined.allowedHosts).toEqual(['a.example.com', 'shared.example.com', '.tailnet.ts.net']);
    expect(combined.remoteAccess?.allowPeers).toBe('loopback');
    expect(combined.remoteAccess?.trustProxy).toBe('loopback');
    expect(combined.remoteAccess?.browserUnlock).toBe(true);
  });

  it('ignores empty or whitespace-only env values and preserves inactive defaults for non-env host lists', () => {
    expect(parseEnvRemoteHosts({})).toEqual({
      allowedHosts: [],
      proxyHosts: [],
      mergedHosts: [],
      hasEnvAllowedHosts: false,
      hasEnvProxy: false,
    });
    expect(resolveRemoteAccessConfig({ env: { PYRIC_PROXY: '   ', PYRIC_ALLOWED_HOSTS: '' } })).toEqual({
      allowedHosts: [],
      remoteAccess: undefined,
    });
    expect(
      resolveRemoteAccessConfig({
        viteAllowedHosts: ['preview.example.com'],
        configAllowedHosts: ['config.example.com'],
        allowedHosts: ['cli-legacy.example.com'],
        env: {},
      }),
    ).toEqual({
      allowedHosts: ['preview.example.com', 'config.example.com', 'cli-legacy.example.com'],
      remoteAccess: undefined,
    });
  });

  it('rejects wildcards, true, single-label suffixes, wildcard IPs, and comma-only values fail-closed', () => {
    const forbidden = [
      ',', ' , , ', '*', 'true', 'TRUE', '.', '.com', '.dev', '.local',
      '0.0.0.0', '::', '[::]', '::ffff:0:0', '*.example.com', 'workstation.example.com, *',
    ];
    for (const bad of forbidden) {
      expect(() => resolveRemoteAccessConfig({ env: { PYRIC_PROXY: bad } }), `PYRIC_PROXY=${bad}`).toThrow();
      expect(
        () => resolveRemoteAccessConfig({ env: { PYRIC_ALLOWED_HOSTS: bad } }),
        `PYRIC_ALLOWED_HOSTS=${bad}`,
      ).toThrow();
    }
  });

  it('treats explicit remoteAccess: false as a hard off-switch over env and config settings', () => {
    const disabled = resolveRemoteAccessConfig({
      option: false,
      viteAllowedHosts: ['preview.example.com'],
      configAllowedHosts: ['config.example.com'],
      configRemoteAccess: { allowedHosts: ['remote.example.com'], allowPeers: 'any', trustProxy: 'loopback' },
      env: {
        PYRIC_PROXY: 'workstation.example.com',
        PYRIC_ALLOWED_HOSTS: 'other.example.com',
        PYRIC_ALLOW_REMOTE_PEERS: 'any',
        PYRIC_TRUST_PROXY: 'loopback',
      },
    });
    expect(disabled).toEqual({ allowedHosts: [], remoteAccess: undefined });
  });

  it('keeps allowPeers loopback by default and honors explicit peer and trustProxy overrides', () => {
    const customPeers = resolveRemoteAccessConfig({
      env: { PYRIC_PROXY: 'workstation.example.com', PYRIC_ALLOW_REMOTE_PEERS: '100.64.0.0/10' },
    });
    expect(customPeers.remoteAccess?.allowPeers).toEqual(['100.64.0.0/10']);
    expect(customPeers.remoteAccess?.trustProxy).toBe('loopback');

    const trustDisabled = resolveRemoteAccessConfig({
      env: { PYRIC_PROXY: 'workstation.example.com', PYRIC_TRUST_PROXY: 'false' },
    });
    expect(trustDisabled.remoteAccess?.trustProxy).toBe(false);
    expect(trustDisabled.remoteAccess?.allowPeers).toBe('loopback');

    const trustCidr = resolveRemoteAccessConfig({
      env: { PYRIC_ALLOWED_HOSTS: 'workstation.example.com', PYRIC_TRUST_PROXY: '10.0.0.0/24' },
    });
    expect(trustCidr.remoteAccess?.trustProxy).toEqual(['10.0.0.0/24']);

    const configTrustPreserved = resolveRemoteAccessConfig({
      configRemoteAccess: { trustProxy: false },
      env: { PYRIC_PROXY: 'workstation.example.com' },
    });
    expect(configTrustPreserved.remoteAccess?.trustProxy).toBe(false);

    const optionWins = resolveRemoteAccessConfig({
      option: { trustProxy: false, browserUnlock: false },
      env: { PYRIC_PROXY: 'workstation.example.com', PYRIC_TRUST_PROXY: 'loopback' },
    });
    expect(optionWins.remoteAccess?.trustProxy).toBe(false);
    expect(optionWins.remoteAccess?.browserUnlock).toBe(false);
  });

  it('merges port-less env hosts into Vite server.allowedHosts while preserving remoteAccess: false and allowedHosts: true', () => {
    expect(
      resolveEnvViteAllowedHosts(undefined, undefined, {
        PYRIC_PROXY: 'workstation.example.com, pinned.example.com:8443',
      }),
    ).toEqual(['workstation.example.com']);
    expect(
      resolveEnvViteAllowedHosts(undefined, ['workstation.example.com'], {
        PYRIC_PROXY: 'workstation.example.com, .proxy.example.com',
      }),
    ).toEqual(['.proxy.example.com']);
    expect(resolveEnvViteAllowedHosts(undefined, true, { PYRIC_PROXY: 'workstation.example.com' })).toBeUndefined();
    expect(resolveEnvViteAllowedHosts(false, undefined, { PYRIC_PROXY: 'workstation.example.com' })).toBeUndefined();
    expect(() => resolveEnvViteAllowedHosts(undefined, true, { PYRIC_PROXY: '*' })).toThrow();

    withTemporaryEnv({ PYRIC_PROXY: 'workstation.example.com', PYRIC_ALLOWED_HOSTS: undefined }, () => {
      const plainPlugin = pyric({ hosted: true });
      const configHook = typeof plainPlugin.config === 'function' ? plainPlugin.config : plainPlugin.config!.handler;
      expect((configHook({}, { command: 'serve', mode: 'development' }) as UserConfig).server?.allowedHosts).toEqual([
        'workstation.example.com',
      ]);

      const userCfg: UserConfig = { server: { allowedHosts: ['existing.example.com'] } };
      expect(
        mergeConfig(userCfg, configHook(userCfg, { command: 'serve', mode: 'development' }) as UserConfig).server?.allowedHosts,
      ).toEqual(['existing.example.com', 'workstation.example.com']);

      const trueCfg: UserConfig = { server: { allowedHosts: true } };
      expect(
        mergeConfig(trueCfg, configHook(trueCfg, { command: 'serve', mode: 'development' }) as UserConfig).server?.allowedHosts,
      ).toBe(true);
      expect((configHook({}, { command: 'build', mode: 'development' }) as UserConfig).server?.allowedHosts).toBeUndefined();

      const disabledPlugin = pyric({ hosted: true, remoteAccess: false });
      const disabledHook =
        typeof disabledPlugin.config === 'function' ? disabledPlugin.config : disabledPlugin.config!.handler;
      expect((disabledHook({}, { command: 'serve', mode: 'development' }) as UserConfig).server?.allowedHosts).toBeUndefined();
    });
  });
});

describe('hosted Vite server with env-only remoteAccess', () => {
  const PLAIN_HOSTED_VITE_CONFIG = `import { pyric } from '@pyric/cli/vite';
export default { plugins: [pyric({ hosted: true })] };
`;

  it('redirects proxied Studio navigation to /__pyric/unlock, pairs over HTTPS proxy, and enforces fail-closed guards with PYRIC_PROXY', async () => {
    const root = createPlainViteProject(PLAIN_HOSTED_VITE_CONFIG);
    const { port } = await startHostedViteNodeServer(root, { PYRIC_PROXY: 'workstation.example.com' });

    const localHtml = await rawLoopbackRequest({
      port,
      path: '/',
      headers: { host: `127.0.0.1:${port}`, accept: 'text/html' },
    });
    expect(localHtml.status).toBe(200);
    const token = localHtml.body.match(/"sessionToken":"([^"]+)"/)?.[1];
    expect(typeof token).toBe('string');
    if (token === undefined) return;

    // Matching Host redirects to /__pyric/unlock without remoteAccess: true in vite.config.
    const studioNav = await rawLoopbackRequest({
      port,
      path: '/__pyric/ui/studio/',
      headers: {
        host: 'workstation.example.com',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'x-forwarded-proto': 'https',
      },
    });
    expect(studioNav.status).toBe(302);
    expect(studioNav.headers.location).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2Fstudio%2F');
    expect(studioNav.headers['cache-control']).toBe('no-store');
    expect(studioNav.headers['set-cookie']).toBeUndefined();
    expect(studioNav.body).not.toContain(token);

    // Rewriting loopback proxy (Host: localhost + X-Forwarded-Host) also redirects to unlock.
    const rewrittenNav = await rawLoopbackRequest({
      port,
      path: '/__pyric/ui/studio/',
      headers: {
        host: `127.0.0.1:${port}`,
        'x-forwarded-host': 'workstation.example.com',
        'x-forwarded-proto': 'https',
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    expect(rewrittenNav.status).toBe(302);
    expect(rewrittenNav.headers.location).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2Fstudio%2F');

    const unlockPage = await rawLoopbackRequest({
      port,
      path: studioNav.headers.location!,
      headers: { host: 'workstation.example.com', accept: 'text/html', 'x-forwarded-proto': 'https' },
    });
    expect(unlockPage.status).toBe(200);
    expect(unlockPage.body).toContain('Unlock Pyric session');
    expect(unlockPage.body).not.toContain(token);

    // POST /__pyric/unlock sets a Secure HttpOnly cookie behind the trusted loopback proxy.
    const paired = await rawLoopbackRequest({
      port,
      path: UNLOCK_PATH,
      method: 'POST',
      headers: {
        host: 'workstation.example.com',
        origin: 'https://workstation.example.com',
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token, next: '/__pyric/ui/studio/' }),
    });
    expect(paired.status).toBe(200);
    expect(JSON.parse(paired.body)).toEqual({ ok: true, next: '/__pyric/ui/studio/' });
    const setCookie = extractSetCookie(paired.headers);
    expect(setCookie).toContain(`__pyric_session_${port}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('; Secure');

    const cookiePair = setCookie.split(';', 1)[0] ?? '';
    const authedInit = await rawLoopbackRequest({
      port,
      path: '/__pyric/init.json',
      headers: {
        host: 'workstation.example.com',
        origin: 'https://workstation.example.com',
        'x-forwarded-proto': 'https',
        cookie: cookiePair,
      },
    });
    expect(authedInit.status).toBe(200);

    // App HTML serves through Vite's host check without leaking sessionToken or raw workspace path.
    const appPage = await rawLoopbackRequest({
      port,
      path: '/',
      headers: { host: 'workstation.example.com', accept: 'text/html', 'x-forwarded-proto': 'https' },
    });
    expect(appPage.status).toBe(200);
    expect(appPage.body).not.toContain(token);
    expect(appPage.body).not.toContain(root);

    // Non-loopback peers (marked remote) remain refused fail-closed without PYRIC_ALLOW_REMOTE_PEERS.
    const remotePeerHealth = await rawLoopbackRequest({
      port,
      path: '/__pyric/health',
      headers: {
        host: 'workstation.example.com',
        origin: 'https://workstation.example.com',
        'x-forwarded-proto': 'https',
        'x-pyric-remote-peer': '1',
        cookie: cookiePair,
      },
    });
    expect(remotePeerHealth.status).toBe(403);

    const remotePeerInit = await rawLoopbackRequest({
      port,
      path: '/__pyric/init.json',
      headers: {
        host: 'workstation.example.com',
        origin: 'https://workstation.example.com',
        'x-forwarded-proto': 'https',
        'x-pyric-remote-peer': '1',
        cookie: cookiePair,
      },
    });
    expect(remotePeerInit.status).toBe(200);
    expect(JSON.parse(remotePeerInit.body)).toMatchObject({ remotePeer: true, bridgeUrl: null });
    expect(remotePeerInit.body).not.toContain(token);

    const disallowedHost = await rawLoopbackRequest({
      port,
      path: '/__pyric/init.json',
      headers: { host: 'evil.example', cookie: cookiePair },
    });
    expect(disallowedHost.status).toBe(403);
  }, 60_000);

  it('activates the same loopback-proxy redirect and fail-closed peer guard from PYRIC_ALLOWED_HOSTS', async () => {
    const root = createPlainViteProject(PLAIN_HOSTED_VITE_CONFIG);
    const { port } = await startHostedViteNodeServer(root, { PYRIC_ALLOWED_HOSTS: '.proxy.example.com' });

    const studioNav = await rawLoopbackRequest({
      port,
      path: '/__pyric/ui/studio/',
      headers: {
        host: 'box.proxy.example.com',
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'x-forwarded-proto': 'https',
      },
    });
    expect(studioNav.status).toBe(302);
    expect(studioNav.headers.location).toBe('/__pyric/unlock?next=%2F__pyric%2Fui%2Fstudio%2F');

    const remotePeerHealth = await rawLoopbackRequest({
      port,
      path: '/__pyric/health',
      headers: { host: 'box.proxy.example.com', 'x-pyric-remote-peer': '1' },
    });
    expect(remotePeerHealth.status).toBe(403);
  }, 60_000);

  it('keeps pyric({ remoteAccess: false }) as a hard off-switch even when PYRIC_PROXY is set', async () => {
    const root = createPlainViteProject(`import { pyric } from '@pyric/cli/vite';
export default { plugins: [pyric({ hosted: true, remoteAccess: false })] };
`);
    const { port } = await startHostedViteNodeServer(root, {
      PYRIC_PROXY: 'workstation.example.com',
      PYRIC_ALLOWED_HOSTS: 'workstation.example.com',
    });

    const studioBlocked = await rawLoopbackRequest({
      port,
      path: '/__pyric/ui/studio/',
      headers: {
        host: 'workstation.example.com',
        accept: 'text/html',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    expect(studioBlocked.status).toBe(403);
    expect(studioBlocked.headers.location).toBeUndefined();

    expect((await rawLoopbackRequest({ port, path: UNLOCK_PATH, headers: { host: 'workstation.example.com' } })).status).toBe(403);
    expect((await rawLoopbackRequest({ port, path: '/', headers: { host: 'workstation.example.com', accept: 'text/html' } })).status).toBe(403);
    expect((await rawLoopbackRequest({ port, path: '/__pyric/init.json', headers: { host: `127.0.0.1:${port}` } })).status).toBe(200);
  }, 60_000);
});
