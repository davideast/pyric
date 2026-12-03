import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, type ServerHandle } from '../../src/bridge/server/standalone.js';
import { startServe, type ServeRuntime } from '../../src/cli/serve.js';
import { bindServerGroup } from '../../src/serve/loopback-bind.js';
import { resolveRemoteAccessConfig } from '../../src/serve/remote-access-config.js';
import { parseCliRemoteAccessFlags } from '../../src/serve/remote-access-parse.js';
import { listenWithScan, silentServeLogger, startStaticServer, type ServeHandle } from '../../src/serve/server.js';
import { runDispatch } from '../cli/run-cli.js';

const staticHandles: ServeHandle[] = [];
const bridgeHandles: ServerHandle[] = [];
const serveRuntimes: ServeRuntime[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (serveRuntimes.length > 0) {
    await serveRuntimes.pop()?.handle.stop();
  }
  while (bridgeHandles.length > 0) {
    await bridgeHandles.pop()?.stop();
  }
  while (staticHandles.length > 0) {
    await staticHandles.pop()?.stop();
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

function errno(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

interface FakeServer {
  host: string | null;
  port: number;
  listening: boolean;
  closed: boolean;
  listen(port: number, host: string, cb: () => void): FakeServer;
  once(event: 'error', cb: (err: NodeJS.ErrnoException) => void): FakeServer;
  removeListener(event: 'error', cb: (err: NodeJS.ErrnoException) => void): FakeServer;
  address(): { port: number } | null;
  close(cb?: () => void): void;
}

function createFakeServerFactory(
  decide: (host: string, port: number) => { ok: true; port: number } | { ok: false; err: NodeJS.ErrnoException },
): { create: () => FakeServer; created: FakeServer[] } {
  const created: FakeServer[] = [];
  const create = (): FakeServer => {
    let errCb: ((err: NodeJS.ErrnoException) => void) | null = null;
    const server: FakeServer = {
      host: null,
      port: -1,
      listening: false,
      closed: false,
      listen(port: number, host: string, cb: () => void) {
        const outcome = decide(host, port);
        queueMicrotask(() => {
          if (outcome.ok) {
            server.host = host;
            server.port = outcome.port;
            server.listening = true;
            cb();
          } else {
            errCb?.(outcome.err);
          }
        });
        return server;
      },
      once(_event: 'error', cb: (err: NodeJS.ErrnoException) => void) {
        errCb = cb;
        return server;
      },
      removeListener() {
        errCb = null;
        return server;
      },
      address() {
        return server.listening ? { port: server.port } : null;
      },
      close(cb?: () => void) {
        server.listening = false;
        server.closed = true;
        queueMicrotask(() => cb?.());
      },
    };
    created.push(server);
    return server;
  };
  return { create, created };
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

function getStatus(hostname: string, port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname,
        port,
        path,
        method: 'GET',
        agent: false,
        headers: { host: `localhost:${port}` },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('bindServerGroup dual-stack loopback binding', () => {
  it('scans forward past ports occupied only on ::1 so both loopback families bind the same port', async () => {
    const notes: string[] = [];
    const factory = createFakeServerFactory((host, port) => {
      if (host === '::1' && port === 3473) {
        return { ok: false, err: errno('EADDRINUSE', 'in use on ::1') };
      }
      return { ok: true, port };
    });

    const bound = await bindServerGroup({
      createServer: factory.create,
      hosts: ['127.0.0.1', '::1'],
      port: 3473,
      portScanLimit: 5,
      logger: { note: (m) => notes.push(m) },
      scanSingleHost: (server, host, port, limit, logger) =>
        listenWithScan(server, host, port, limit, { info: () => {}, note: (m) => logger.note(m) }),
    });

    expect(bound.port).toBe(3474);
    expect(bound.servers.map((s) => `${s.host}:${s.port}`)).toEqual(['127.0.0.1:3474', '::1:3474']);
    expect(factory.created[0]?.closed).toBe(true);
    expect(notes.some((line) => line.includes('3473') && line.includes('::1') && line.includes('3474'))).toBe(true);
  });

  it('retries ephemeral port 0 when ::1 hits EADDRINUSE on the first picked port', async () => {
    let nextEphemeral = 41000;
    const factory = createFakeServerFactory((host, port) => {
      if (host === '127.0.0.1' && port === 0) {
        const picked = nextEphemeral;
        nextEphemeral += 1;
        return { ok: true, port: picked };
      }
      if (host === '::1' && port === 41000) {
        return { ok: false, err: errno('EADDRINUSE', 'ephemeral collision') };
      }
      return { ok: true, port };
    });

    const bound = await bindServerGroup({
      createServer: factory.create,
      hosts: ['127.0.0.1', '::1'],
      port: 0,
      portScanLimit: 10,
      logger: silentServeLogger(),
      scanSingleHost: (server, host, port, limit, logger) =>
        listenWithScan(server, host, port, limit, { info: () => {}, note: (m) => logger.note(m) }),
    });

    expect(bound.port).toBe(41001);
    expect(bound.servers.map((s) => `${s.host}:${s.port}`)).toEqual(['127.0.0.1:41001', '::1:41001']);
  });

  it('degrades to 127.0.0.1 when IPv6 loopback is unavailable or falls back to ::1 on IPv6-only hosts', async () => {
    const ipv4Notes: string[] = [];
    const noIpv6 = createFakeServerFactory((host, port) => {
      if (host === '::1') return { ok: false, err: errno('EAFNOSUPPORT', 'no ipv6') };
      return { ok: true, port };
    });
    const ipv4Only = await bindServerGroup({
      createServer: noIpv6.create,
      hosts: ['127.0.0.1', '::1'],
      port: 3473,
      portScanLimit: 3,
      logger: { note: (m) => ipv4Notes.push(m) },
      scanSingleHost: (server, host, port, limit, logger) =>
        listenWithScan(server, host, port, limit, { info: () => {}, note: (m) => logger.note(m) }),
    });
    expect(ipv4Only.port).toBe(3473);
    expect(ipv4Only.servers.map((s) => s.host)).toEqual(['127.0.0.1']);
    expect(ipv4Notes.some((line) => line.includes('127.0.0.1 still serves'))).toBe(true);

    const ipv6Notes: string[] = [];
    const noIpv4 = createFakeServerFactory((host, port) => {
      if (host === '127.0.0.1') return { ok: false, err: errno('EADDRNOTAVAIL', 'no ipv4') };
      return { ok: true, port };
    });
    const ipv6Only = await bindServerGroup({
      createServer: noIpv4.create,
      hosts: ['127.0.0.1', '::1'],
      port: 3473,
      portScanLimit: 3,
      logger: { note: (m) => ipv6Notes.push(m) },
      scanSingleHost: (server, host, port, limit, logger) =>
        listenWithScan(server, host, port, limit, { info: () => {}, note: (m) => logger.note(m) }),
    });
    expect(ipv6Only.port).toBe(3473);
    expect(ipv6Only.servers.map((s) => s.host)).toEqual(['::1']);
    expect(ipv6Notes.some((line) => line.includes('falling back to ::1'))).toBe(true);
  });

  it('answers on both 127.0.0.1 and ::1 for default localhost static server and standalone bridge', async () => {
    const hasIpv6 = await canBindIpv6Loopback();
    const dir = makeTempDir('pyric-dual-stack-');
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

    const staticServer = await startStaticServer({
      publicDir: dir,
      port: 0,
      logger: silentServeLogger(),
    });
    staticHandles.push(staticServer);
    expect(await getStatus('127.0.0.1', staticServer.port, '/')).toBe(200);
    if (hasIpv6) {
      expect(staticServer.servers.length).toBe(2);
      expect(await getStatus('::1', staticServer.port, '/')).toBe(200);
    }

    const bridge = await startServer({ port: 0, disableAuditLog: true, silent: true });
    bridgeHandles.push(bridge);
    expect(await getStatus('127.0.0.1', bridge.port, '/health')).toBe(200);
    if (hasIpv6) {
      expect(await getStatus('::1', bridge.port, '/health')).toBe(200);
    }
  });
});

describe('parseCliRemoteAccessFlags (--proxy shorthand and fail-closed defaults)', () => {
  it('expands --proxy to validated allowedHosts + trustProxy loopback while keeping allowPeers loopback', () => {
    const parsed = parseCliRemoteAccessFlags({
      allowedHostFlag: undefined,
      proxyFlag: '.proxy.example.com',
      allowPeersFlag: undefined,
      trustProxyFlag: undefined,
      env: {},
    });
    expect(parsed).toEqual({
      allowedHosts: ['.proxy.example.com'],
      remoteAccess: { trustProxy: 'loopback' },
    });

    const resolved = resolveRemoteAccessConfig({
      option: parsed.remoteAccess,
      allowedHosts: parsed.allowedHosts,
      env: {},
    });
    expect(resolved).toEqual({
      allowedHosts: ['.proxy.example.com'],
      remoteAccess: {
        allowedHosts: ['.proxy.example.com'],
        allowPeers: 'loopback',
        trustProxy: 'loopback',
        browserUnlock: true,
        allowLiveRemotePeers: false,
      },
    });
  });

  it('respects explicit overrides, merges repeated hosts, and preserves legacy --allowed-host-only behavior', () => {
    const legacy = parseCliRemoteAccessFlags({
      allowedHostFlag: 'devbox.example.com',
      proxyFlag: undefined,
      allowPeersFlag: undefined,
      trustProxyFlag: undefined,
      env: {},
    });
    expect(legacy).toEqual({ allowedHosts: ['devbox.example.com'], remoteAccess: undefined });

    const overridden = parseCliRemoteAccessFlags({
      allowedHostFlag: 'extra.example.com',
      proxyFlag: ['.proxy.example.com', 'extra.example.com'],
      allowPeersFlag: '100.64.0.0/10',
      trustProxyFlag: 'false',
      env: {},
    });
    expect(overridden).toEqual({
      allowedHosts: ['extra.example.com', '.proxy.example.com'],
      remoteAccess: { allowPeers: ['100.64.0.0/10'], trustProxy: false },
    });

    const envTrustPreserved = parseCliRemoteAccessFlags({
      allowedHostFlag: undefined,
      proxyFlag: '.proxy.example.com',
      allowPeersFlag: undefined,
      trustProxyFlag: undefined,
      env: { PYRIC_TRUST_PROXY: '10.0.0.0/24' },
    });
    expect(envTrustPreserved).toEqual({
      allowedHosts: ['.proxy.example.com'],
      remoteAccess: {},
    });
    expect(
      resolveRemoteAccessConfig({
        option: envTrustPreserved.remoteAccess,
        allowedHosts: envTrustPreserved.allowedHosts,
        env: { PYRIC_TRUST_PROXY: '10.0.0.0/24' },
      }).remoteAccess?.trustProxy,
    ).toEqual(['10.0.0.0/24']);
  });

  it('rejects missing, empty, wildcard, and single-label --proxy or --host values fail-closed', async () => {
    for (const bad of [true, '', '*', 'true', '.com', '*.example.com', '0.0.0.0', '::']) {
      expect(() =>
        parseCliRemoteAccessFlags({
          allowedHostFlag: undefined,
          proxyFlag: bad,
          allowPeersFlag: undefined,
          trustProxyFlag: undefined,
        }),
      ).toThrow();
    }

    const missingHost = await runDispatch(['sandbox', '--host']);
    expect(missingHost.code).toBe(1);
    expect(missingHost.stderr).toContain('--host requires');

    const badProxy = await runDispatch(['sandbox', '--proxy', '*']);
    expect(badProxy.code).toBe(2);
    expect(badProxy.stderr).toContain('wildcards');

    const badBridgeProxy = await runDispatch(['bridge', '--proxy']);
    expect(badBridgeProxy.code).toBe(1);
    expect(badBridgeProxy.stderr).toContain('--proxy requires');
  });

  it('logs diagnostic notes for IPv4-only 127.0.0.1 remoteAccess binds and bare --allowed-host without remoteAccess', async () => {
    const cwd = makeTempDir('pyric-banner-proxy-notes-');
    writeFileSync(join(cwd, 'firebase.json'), JSON.stringify({ hosting: { public: 'public' } }));
    mkdirSync(join(cwd, 'public'));
    writeFileSync(join(cwd, 'public', 'index.html'), '<!doctype html><html><body>ok</body></html>');

    const ipv4Notes: string[] = [];
    const ipv4Runtime = await startServe({
      cwd,
      port: 0,
      host: '127.0.0.1',
      cacheRoot: join(cwd, '.cache'),
      ui: false,
      remoteAccess: { allowedHosts: ['.proxy.example.com'], trustProxy: 'loopback' },
      logger: { info: () => {}, note: (m) => ipv4Notes.push(m) },
    });
    serveRuntimes.push(ipv4Runtime);
    expect(ipv4Notes.some((line) => line.includes('IPv4 127.0.0.1 only') && line.includes('::1'))).toBe(true);

    const legacyNotes: string[] = [];
    const legacyRuntime = await startServe({
      cwd,
      port: 0,
      host: 'localhost',
      cacheRoot: join(cwd, '.cache'),
      ui: false,
      allowedHosts: ['.proxy.example.com'],
      logger: { info: () => {}, note: (m) => legacyNotes.push(m) },
    });
    serveRuntimes.push(legacyRuntime);
    expect(legacyNotes.some((line) => line.includes('--allowed-host') && line.includes('--proxy'))).toBe(true);
  }, 30_000);
});
