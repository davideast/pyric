import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TargetRouter } from '../../src/bridge/server/target-router.js';
import { parseArgs } from '../../src/cli/parse-args.js';
import { runServeDiagnostics } from '../../src/cli/serve-diagnostics.js';
import { discoverServe, readProjectPointer } from '../../src/serve/discovery.js';
import { probeHttpsHostUrlAnswer } from '../../src/serve/https-tls-pointer.js';
import { liveHostProjectRoot, probeLiveHostUrl } from '../../src/serve/live-host.js';
import {
  registerLocalSessionToken,
  resolveSessionTokenForTarget,
  resolveSessionTokenLookup,
  writeMode600FileSync,
  writeOwnedSessionFile,
} from '../../src/serve/local-session-token.js';

const LIVE_PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'live');

const tempDirs: string[] = [];
const httpServers: Server[] = [];

afterEach(async () => {
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('session token port scoping, symlink containment, and workspace boundary parity', () => {
  it('suppresses PYRIC_SESSION_TOKEN on mismatched ports across boundHostUrl, disk pointer mismatch, PYRIC_SANDBOX=remote:<url>, PYRIC_SANDBOX_PORT, PYRIC_WORKER_INIT_HOST, and bare PYRIC_SANDBOX=remote (with or without disk pointer)', () => {
    const root = mkdtempSync(join(tmpdir(), 'pyric-session-port-scope-'));
    tempDirs.push(root);
    const emptyDir = mkdtempSync(join(tmpdir(), 'pyric-session-empty-'));
    tempDirs.push(emptyDir);
    mkdirSync(join(root, '.pyric'), { recursive: true });
    writeFileSync(
      join(root, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: 4111,
        url: 'http://127.0.0.1:4111',
        token: 'DISK_POINTER_4111_TOKEN',
      }),
    );

    // Matching port 4111 resolves token cleanly via explicit boundHostUrl.
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:4111',
        boundHostUrl: 'http://127.0.0.1:4111',
        env: {
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBe('ENV_ONLY_SECRET_TOKEN');

    // Mismatched port under explicit boundHostUrl (distinct envToken, empty cwd so tokenMismatchedOnDisk is false).
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:5999',
        boundHostUrl: 'http://127.0.0.1:4111',
        env: {
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBeUndefined();

    // Disk pointer on port 4111 holding the same token suppresses PYRIC_SESSION_TOKEN on port 5999 even with no env host.
    expect(
      resolveSessionTokenForTarget({
        cwd: root,
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_SESSION_TOKEN: 'DISK_POINTER_4111_TOKEN',
        },
      }),
    ).toBeUndefined();

    // Mismatched port under PYRIC_SANDBOX=remote:<url>.
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_SANDBOX: 'remote:http://127.0.0.1:4111',
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBeUndefined();

    // Mismatched port under PYRIC_SANDBOX_PORT.
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_SANDBOX: 'remote',
          PYRIC_SANDBOX_PORT: '4111',
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBeUndefined();

    // Mismatched port under PYRIC_WORKER_INIT_HOST.
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_WORKER_INIT_HOST: 'http://127.0.0.1:4111',
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBeUndefined();

    // Bare PYRIC_SANDBOX=remote with distinct envToken vs disk pointer on port 4111 rejects port 5999.
    expect(
      resolveSessionTokenForTarget({
        cwd: root,
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_SANDBOX: 'remote',
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBeUndefined();

    // Bare PYRIC_SANDBOX=remote with empty cwd (no disk pointer) or omitted cwd fails closed rather than leaking.
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_SANDBOX: 'remote',
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBeUndefined();
    expect(
      resolveSessionTokenForTarget({
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_SANDBOX: 'remote',
          PYRIC_SESSION_TOKEN: 'ENV_ONLY_SECRET_TOKEN',
        },
      }),
    ).toBeUndefined();

    // Matching port under PYRIC_SANDBOX=remote + PYRIC_SANDBOX_PORT without disk pointer succeeds.
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:4111',
        env: {
          PYRIC_SANDBOX: 'remote',
          PYRIC_SANDBOX_PORT: '4111',
          PYRIC_SESSION_TOKEN: 'SANDBOX_PORT_4111_TOKEN',
        },
      }),
    ).toBe('SANDBOX_PORT_4111_TOKEN');

    // Non-loopback or unparseable host bindings fail closed rather than leaking PYRIC_SESSION_TOKEN.
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:5999',
        boundHostUrl: 'https://remote.example:4111',
        env: {
          PYRIC_SESSION_TOKEN: 'NON_LOOPBACK_ENV_TOKEN',
        },
      }),
    ).toBeUndefined();
    expect(
      resolveSessionTokenForTarget({
        cwd: emptyDir,
        url: 'http://127.0.0.1:5999',
        env: {
          PYRIC_SANDBOX_PORT: 'not-a-port',
          PYRIC_SESSION_TOKEN: 'INVALID_PORT_ENV_TOKEN',
        },
      }),
    ).toBeUndefined();
  });

  it('refuses writing session token files through existing, dangling, nested, or ancestor symlinked directories while still replacing a leaf symlink atomically', () => {
    const root = mkdtempSync(join(tmpdir(), 'pyric-symlink-dir-'));
    tempDirs.push(root);
    const externalDir = join(root, 'external-target');
    const projectDir = join(root, 'project-with-symlink');
    mkdirSync(externalDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    symlinkSync(externalDir, join(projectDir, '.pyric'), 'dir');

    expect(() =>
      writeMode600FileSync(join(projectDir, '.pyric', 'serve.json'), '{"token":"secret"}\n'),
    ).toThrow(/symbolic link/i);
    const cleanup = writeOwnedSessionFile(projectDir, { port: 4111, token: 'secret-session' });
    cleanup();
    expect(existsSync(join(externalDir, 'serve.json'))).toBe(false);
    expect(existsSync(join(externalDir, 'session.json'))).toBe(false);

    // Dangling .pyric symlink is also rejected without creating the external target.
    const danglingTarget = join(root, 'dangling-external');
    const danglingProject = join(root, 'project-dangling-symlink');
    mkdirSync(danglingProject, { recursive: true });
    symlinkSync(danglingTarget, join(danglingProject, '.pyric'), 'dir');
    expect(() =>
      writeMode600FileSync(join(danglingProject, '.pyric', 'serve.json'), '{"token":"secret"}\n'),
    ).toThrow(/symbolic link/i);
    expect(existsSync(danglingTarget)).toBe(false);

    // Nested symlinked subdirectory under .pyric is rejected as well.
    const nestedProject = join(root, 'project-nested-symlink');
    mkdirSync(join(nestedProject, '.pyric'), { recursive: true });
    symlinkSync(externalDir, join(nestedProject, '.pyric', 'nested'), 'dir');
    expect(() =>
      writeMode600FileSync(join(nestedProject, '.pyric', 'nested', 'serve.json'), '{"token":"secret"}\n'),
    ).toThrow(/symbolic link/i);
    expect(existsSync(join(externalDir, 'serve.json'))).toBe(false);

    // Intermediate symlinked directory above a missing leaf directory (even without a .pyric segment) is rejected.
    const linkedParent = join(root, 'linked-parent');
    symlinkSync(externalDir, linkedParent, 'dir');
    expect(() =>
      writeMode600FileSync(join(linkedParent, 'missing-child', 'token.json'), '{"token":"secret"}\n'),
    ).toThrow(/symbolic link/i);
    expect(existsSync(join(externalDir, 'missing-child'))).toBe(false);

    // Leaf symlink inside a real .pyric directory is still atomically replaced without touching its target.
    const realProjectDir = join(root, 'project-real');
    mkdirSync(join(realProjectDir, '.pyric'), { recursive: true });
    const untouchedTarget = join(externalDir, 'keep.txt');
    writeFileSync(untouchedTarget, 'DO_NOT_OVERWRITE');
    const leafPath = join(realProjectDir, '.pyric', 'serve.json');
    symlinkSync(untouchedTarget, leafPath);

    writeMode600FileSync(leafPath, '{"token":"atomic-ok"}\n');
    expect(readFileSync(untouchedTarget, 'utf8')).toBe('DO_NOT_OVERWRITE');
    expect(lstatSync(leafPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(leafPath, 'utf8')).toContain('atomic-ok');
  });

  it('stops pointer and live-host discovery at .git / firebase.json / pyric.json boundaries while resolving workspace tokens from subpackages in pyric.json monorepos', async () => {
    const reposRoot = mkdtempSync(join(tmpdir(), 'pyric-sibling-repos-'));
    tempDirs.push(reposRoot);
    const siblingWeb = join(reposRoot, 'web');
    const otherRepo = join(reposRoot, 'other-repo');
    mkdirSync(join(siblingWeb, '.pyric'), { recursive: true });
    mkdirSync(join(otherRepo, '.git'), { recursive: true });
    writeFileSync(join(otherRepo, 'firebase.json'), '{}\n');

    const seenHeaders: Array<string | undefined> = [];
    const mockHost = createServer((req, res) => {
      if (req.url === '/__pyric/health') {
        seenHeaders.push(req.headers['x-pyric-session-token'] as string | undefined);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', mode: 'sandbox', instanceId: 'inst-sibling' }));
        return;
      }
      if (req.url === '/__pyric/diagnostics') {
        seenHeaders.push(req.headers['x-pyric-session-token'] as string | undefined);
        if (req.headers['x-pyric-session-token'] !== 'SIBLING_WEB_TOKEN') {
          res.writeHead(401, { 'content-type': 'text/plain' });
          res.end('Unauthorized');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: 1, server: { http: 'responding' }, clients: [] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockHost.listen(0, '127.0.0.1', resolve));
    httpServers.push(mockHost);
    const hostPort = (mockHost.address() as AddressInfo).port;
    const hostUrl = `http://127.0.0.1:${hostPort}`;

    writeFileSync(
      join(siblingWeb, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: hostPort,
        url: hostUrl,
        instanceId: 'inst-sibling',
        token: 'SIBLING_WEB_TOKEN',
      }),
    );

    expect(readProjectPointer(otherRepo)).toBeNull();
    expect(await discoverServe(otherRepo, () => {}, [])).toBeNull();
    expect(resolveSessionTokenForTarget({ cwd: otherRepo, url: hostUrl, env: {} })).toBeUndefined();
    let otherDiagOut = '';
    const otherDiagCode = await runServeDiagnostics(parseArgs(['serve', 'diagnostics']), {
      cwd: otherRepo,
      stdout: { write: (chunk) => { otherDiagOut += chunk; } },
    });
    expect(otherDiagCode).toBe(2);
    expect(otherDiagOut).toContain('"http": "unknown"');

    // Monorepo configured with pyric.json resolves workspace token from packages/api,
    // while a standalone nested git repo inside that monorepo never climbs past its own .git!
    const monorepoRoot = join(reposRoot, 'monorepo');
    const childPkg = join(monorepoRoot, 'packages', 'api');
    const appsWeb = join(monorepoRoot, 'apps', 'web');
    const nestedGitRepo = join(monorepoRoot, 'nested-git');
    mkdirSync(join(monorepoRoot, '.pyric'), { recursive: true });
    mkdirSync(join(appsWeb, '.pyric'), { recursive: true });
    mkdirSync(childPkg, { recursive: true });
    mkdirSync(join(nestedGitRepo, '.git'), { recursive: true });
    writeFileSync(join(monorepoRoot, 'pyric.json'), JSON.stringify({ sessionToken: true }));
    writeFileSync(join(childPkg, 'package.json'), JSON.stringify({ name: '@org/api', private: true }));
    writeFileSync(
      join(monorepoRoot, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: hostPort,
        url: hostUrl,
        instanceId: 'inst-sibling',
        token: 'SIBLING_WEB_TOKEN',
      }),
    );
    writeFileSync(
      join(appsWeb, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: hostPort,
        url: hostUrl,
        instanceId: 'inst-sibling',
        token: 'OUTER_LIVE_WEB_TOKEN',
      }),
    );

    expect(liveHostProjectRoot(nestedGitRepo)).toBe(nestedGitRepo);
    seenHeaders.length = 0;
    await probeLiveHostUrl(hostUrl, nestedGitRepo, { liveRoot: LIVE_PKG_ROOT, env: {} });
    expect(seenHeaders).not.toContain('OUTER_LIVE_WEB_TOKEN');
    expect(seenHeaders).not.toContain('SIBLING_WEB_TOKEN');

    expect(resolveSessionTokenForTarget({ cwd: childPkg, url: hostUrl, env: {} })).toBe('SIBLING_WEB_TOKEN');
    const discoveredFromChild = await discoverServe(childPkg, () => {}, []);
    expect(discoveredFromChild?.token).toBe('SIBLING_WEB_TOKEN');

    let diagOut = '';
    const exitCode = await runServeDiagnostics(parseArgs(['serve', 'diagnostics', '--url', hostUrl]), {
      cwd: childPkg,
      stdout: { write: (chunk) => { diagOut += chunk; } },
    });
    expect(exitCode).toBe(0);
    expect(diagOut).toContain('"http": "responding"');
  });

  it('rejects non-loopback, malformed, and mismatched-port URLs even when an explicit port is supplied', () => {
    const root = mkdtempSync(join(tmpdir(), 'pyric-session-url-port-'));
    tempDirs.push(root);
    const sessionOnly = mkdtempSync(join(tmpdir(), 'pyric-session-file-only-'));
    tempDirs.push(sessionOnly);
    const emptyDir = mkdtempSync(join(tmpdir(), 'pyric-session-url-empty-'));
    tempDirs.push(emptyDir);
    mkdirSync(join(root, '.pyric'), { recursive: true });
    writeFileSync(
      join(root, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: 4111,
        url: 'https://127.0.0.1:4111',
        instanceId: 'inst-local-4111',
        token: 'DISK_POINTER_4111_TOKEN',
      }),
    );
    const removeSession = writeOwnedSessionFile(sessionOnly, {
      port: 4111,
      token: 'SESSION_FILE_4111_TOKEN',
    });
    const unregisterInProcess = registerLocalSessionToken(4112, 'IN_PROCESS_4112_TOKEN');
    try {
      const boundEnv = {
        PYRIC_SANDBOX: 'remote:https://127.0.0.1:4111',
        PYRIC_SESSION_TOKEN: 'ENV_4111_TOKEN',
      };
      for (const badUrl of [
        'https://remote.example:4111',
        'http://remote.example:4111',
        'wss://remote.example:4111',
        'https://127.0.0.1.remote.example:4111',
        'https://127.0.0.1:5999',
        'not-a-url',
        '   ',
      ]) {
        expect(
          resolveSessionTokenLookup({ cwd: root, url: badUrl, port: 4111, env: boundEnv }),
        ).toEqual({ expectedInstanceId: undefined });
        expect(
          resolveSessionTokenForTarget({ cwd: sessionOnly, url: badUrl, port: 4111, env: {} }),
        ).toBeUndefined();
        expect(
          resolveSessionTokenForTarget({ cwd: emptyDir, url: badUrl, port: 4111, env: boundEnv }),
        ).toBeUndefined();
      }

      // Preserves caller-supplied expectedInstanceId without reading port 4111's disk pointer.
      expect(
        resolveSessionTokenLookup({
          cwd: root,
          url: 'https://remote.example:4111',
          port: 4111,
          expectedInstanceId: 'caller-inst',
          env: {},
        }),
      ).toEqual({ expectedInstanceId: 'caller-inst' });

      // Default HTTPS port 443 and in-process registry tokens stay scoped to matching loopback URLs.
      expect(
        resolveSessionTokenForTarget({
          cwd: emptyDir,
          url: 'https://remote.example',
          port: 443,
          env: { PYRIC_SESSION_TOKEN: 'ENV_DEFAULT_PORT_TOKEN' },
        }),
      ).toBeUndefined();
      expect(
        resolveSessionTokenForTarget({ cwd: emptyDir, url: 'https://remote.example:4112', port: 4112, env: {} }),
      ).toBeUndefined();
      expect(
        resolveSessionTokenForTarget({ cwd: emptyDir, url: 'https://127.0.0.1:5999', port: 4112, env: {} }),
      ).toBeUndefined();

      // Matching loopback URLs, omitted URLs, and explicit tokens keep resolving.
      for (const loopbackUrl of [
        'https://127.0.0.1:4111',
        'https://[::1]:4111',
        'https://127.0.0.2:4111',
        'https://localhost:4111',
      ]) {
        expect(
          resolveSessionTokenForTarget({ cwd: root, url: loopbackUrl, port: 4111, env: {} }),
        ).toBe('DISK_POINTER_4111_TOKEN');
      }
      expect(
        resolveSessionTokenForTarget({
          cwd: emptyDir,
          url: 'https://localhost',
          port: 443,
          env: { PYRIC_SESSION_TOKEN: 'ENV_DEFAULT_PORT_TOKEN' },
        }),
      ).toBe('ENV_DEFAULT_PORT_TOKEN');
      expect(resolveSessionTokenForTarget({ cwd: root, port: 4111, env: {} })).toBe(
        'DISK_POINTER_4111_TOKEN',
      );
      expect(
        resolveSessionTokenForTarget({
          cwd: emptyDir,
          url: 'https://remote.example:4111',
          port: 4111,
          explicitToken: 'EXPLICIT_CALLER_TOKEN',
          env: {},
        }),
      ).toBe('EXPLICIT_CALLER_TOKEN');
    } finally {
      unregisterInProcess();
      removeSession();
    }
  });

  it('withholds local session tokens when HTTPS probes and pointer discovery hit non-loopback or mismatched-port URLs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pyric-https-probe-token-'));
    tempDirs.push(root);
    const pointerDir = join(root, 'local-host');
    const remotePointerDir = join(root, 'remote-pointer');
    const mismatchPointerDir = join(root, 'mismatch-pointer');
    for (const dir of [pointerDir, remotePointerDir, mismatchPointerDir]) {
      mkdirSync(join(dir, '.pyric'), { recursive: true });
      writeFileSync(join(dir, 'firebase.json'), '{}\n');
    }
    writeFileSync(
      join(pointerDir, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: 4113,
        url: 'https://127.0.0.1:4113',
        token: 'DISK_4113_TOKEN',
      }),
    );
    writeFileSync(
      join(remotePointerDir, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: 4114,
        url: 'https://remote.example:4114',
      }),
    );
    writeFileSync(
      join(mismatchPointerDir, '.pyric', 'serve.json'),
      JSON.stringify({
        pid: process.pid,
        port: 4114,
        url: 'https://127.0.0.1:4115',
      }),
    );

    const seen: Array<{ url: string; token: string | null }> = [];
    const originalFetch = globalThis.fetch;
    const prevEnvToken = process.env.PYRIC_SESSION_TOKEN;
    const prevSandbox = process.env.PYRIC_SANDBOX;
    const unregister = registerLocalSessionToken(4114, 'IN_PROCESS_4114_TOKEN');
    process.env.PYRIC_SESSION_TOKEN = 'ENV_PROBE_TOKEN';
    delete process.env.PYRIC_SANDBOX;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const token = new Headers(init?.headers).get('x-pyric-session-token');
      seen.push({ url, token });
      const answersSandbox =
        url.startsWith('https://remote.example:4114/') ||
        url.startsWith('https://127.0.0.1:4113/') ||
        url.startsWith('https://127.0.0.1:4115/');
      if (answersSandbox) {
        return new Response(JSON.stringify({ mode: 'sandbox', instanceId: 'inst-probe' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      await probeHttpsHostUrlAnswer('https://remote.example:4113', pointerDir);
      await probeHttpsHostUrlAnswer('https://remote.example:4114', pointerDir);
      await probeHttpsHostUrlAnswer('https://remote.example', pointerDir);
      await probeHttpsHostUrlAnswer('https://127.0.0.1:4113', pointerDir);

      expect(seen).toEqual([
        { url: 'https://remote.example:4113/__pyric/health', token: null },
        { url: 'https://remote.example:4114/__pyric/health', token: null },
        { url: 'https://remote.example/__pyric/health', token: null },
        { url: 'https://127.0.0.1:4113/__pyric/health', token: 'DISK_4113_TOKEN' },
      ]);

      seen.length = 0;
      const discovered = await discoverServe(remotePointerDir, () => {}, []);
      expect(discovered?.base).toBe('https://remote.example:4114');
      expect(discovered?.token).toBeUndefined();
      expect(seen.every((entry) => entry.token === null)).toBe(true);

      const discoveredMismatch = await discoverServe(mismatchPointerDir, () => {}, []);
      expect(discoveredMismatch?.base).toBe('https://127.0.0.1:4115');
      expect(discoveredMismatch?.token).toBeUndefined();

      seen.length = 0;
      const remoteRouter = new TargetRouter({ projectDir: remotePointerDir, cacheTtlMs: 0 });
      const routedRemote = await remoteRouter.resolveHost();
      expect(routedRemote?.base).toBe('https://remote.example:4114');
      expect(routedRemote?.token).toBeUndefined();
      const remoteHits = seen.filter((entry) => entry.url.startsWith('https://remote.example:4114/'));
      expect(remoteHits.length).toBeGreaterThan(0);
      expect(remoteHits.every((entry) => entry.token === null)).toBe(true);

      seen.length = 0;
      const mismatchRouter = new TargetRouter({ projectDir: mismatchPointerDir, cacheTtlMs: 0 });
      const routedMismatch = await mismatchRouter.resolveHost();
      expect(routedMismatch?.base).toBe('https://127.0.0.1:4115');
      expect(routedMismatch?.token).toBeUndefined();
      const mismatchHits = seen.filter((entry) => entry.url.startsWith('https://127.0.0.1:4115/'));
      expect(mismatchHits.every((entry) => entry.token !== 'IN_PROCESS_4114_TOKEN')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      unregister();
      if (prevEnvToken === undefined) delete process.env.PYRIC_SESSION_TOKEN;
      else process.env.PYRIC_SESSION_TOKEN = prevEnvToken;
      if (prevSandbox === undefined) delete process.env.PYRIC_SANDBOX;
      else process.env.PYRIC_SANDBOX = prevSandbox;
    }
  });
});
