import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DependencyStore } from './dependency-store.ts';
import {
  npmInstall,
  npmInstallArgs,
  REGISTRY_PUBLISH_LAG_MS,
  registryPublishCutoff,
  runTimedCommand,
  type CommandResult,
} from './install.ts';

const dirs: string[] = [];
const servers: Server[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-install-before-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 'utf8');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.write('        ', 148, 'ascii');
  header.write('0', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

function minimalTarball(name: string, version: string): Buffer {
  const body = Buffer.from(`${JSON.stringify({ name, version })}\n`);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
  return gzipSync(
    Buffer.concat([tarHeader('package/package.json', body.length), body, pad, Buffer.alloc(1024, 0)]),
  );
}

const sha512 = (bytes: Buffer): string =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

const ETARGET_OUTPUT =
  'npm error code ETARGET\nnpm error notarget No matching version found for fresh-pkg@^2.0.0.\n';

describe('npm install --before publish-lag cutoff (#1680)', () => {
  test('registryPublishCutoff returns an ISO timestamp one hour before nowMs', () => {
    const nowMs = Date.parse('2026-11-06T03:06:00.000Z');
    expect(REGISTRY_PUBLISH_LAG_MS).toBe(60 * 60 * 1000);
    expect(registryPublishCutoff(nowMs)).toBe('2026-11-06T02:06:00.000Z');
  });

  test('npmInstallArgs includes --before only when provided', () => {
    const cutoff = '2026-11-06T02:06:00.000Z';
    expect(npmInstallArgs('/cache').some((arg) => arg.startsWith('--before='))).toBe(false);
    expect(npmInstallArgs('/cache', 'offline', '/logs', cutoff)).toContain(`--before=${cutoff}`);
    expect(npmInstallArgs('/cache', 'online', undefined, cutoff)).toContain(`--before=${cutoff}`);
  });

  test('npmInstall keeps --before across the online retry and falls back without --before when online still hits ETARGET', async () => {
    const cutoff = '2026-11-06T02:06:00.000Z';
    const calls: string[][] = [];
    const reported: string[] = [];
    const responses: CommandResult[] = [
      { code: 1, output: ETARGET_OUTPUT },
      { code: 1, output: ETARGET_OUTPUT },
      { code: 0, output: 'added 12 packages\n' },
    ];
    const result = await npmInstall(
      '/cache',
      async (args) => {
        calls.push(args);
        return responses.shift() ?? { code: 1, output: 'unexpected fourth call' };
      },
      undefined,
      { before: cutoff, report: (line) => reported.push(line) },
    );
    expect(calls).toEqual([
      npmInstallArgs('/cache', 'offline', undefined, cutoff),
      npmInstallArgs('/cache', 'online', undefined, cutoff),
      npmInstallArgs('/cache', 'online'),
    ]);
    expect(result.code).toBe(0);
    expect(result.output).toContain(`npm install with --before=${cutoff} found no matching version online; retrying once without --before`);
    expect(reported).toHaveLength(2);
    expect(reported[1]).toContain('retried npm install without --before');
  });

  test('npmInstall skips --before when a project already ships package-lock.json and does not retry E404', async () => {
    const cutoff = '2026-11-06T02:06:00.000Z';
    const lockedDir = tempDir();
    writeFileSync(join(lockedDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
    const lockedCalls: string[][] = [];
    await npmInstall(
      '/cache',
      async (args) => {
        lockedCalls.push(args);
        return { code: 0, output: 'up to date\n' };
      },
      undefined,
      { cwd: lockedDir, before: cutoff, report: () => {} },
    );
    expect(lockedCalls).toEqual([npmInstallArgs('/cache', 'offline')]);

    const e404Calls: string[][] = [];
    const failed = await npmInstall(
      '/cache',
      async (args) => {
        e404Calls.push(args);
        return { code: 1, output: 'npm error code E404\nnpm error 404 Not Found\n' };
      },
      undefined,
      { before: cutoff, report: () => {} },
    );
    expect(e404Calls).toEqual([npmInstallArgs('/cache', 'offline', undefined, cutoff)]);
    expect(failed.code).toBe(1);
  });

  test('real npm with DependencyStore avoids E404 publish lag on a version published 1 minute ago and still resolves local file tarballs', async () => {
    const v1 = minimalTarball('lag-pkg', '1.0.0');
    const v2 = minimalTarball('lag-pkg', '1.0.1');
    const pyricTgz = minimalTarball('pyric', '0.1.0-alpha.1');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const oneMinuteAgo = new Date(Date.now() - 60 * 1000).toISOString();
    let serveFreshTarball = false;

    const server = createServer((req, res) => {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      if (req.url === '/lag-pkg') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            name: 'lag-pkg',
            'dist-tags': { latest: '1.0.1' },
            time: {
              created: twoHoursAgo,
              modified: oneMinuteAgo,
              '1.0.0': twoHoursAgo,
              '1.0.1': oneMinuteAgo,
            },
            versions: {
              '1.0.0': {
                name: 'lag-pkg',
                version: '1.0.0',
                dist: { tarball: `${baseUrl}/lag-pkg-1.0.0.tgz`, integrity: sha512(v1) },
              },
              '1.0.1': {
                name: 'lag-pkg',
                version: '1.0.1',
                dist: { tarball: `${baseUrl}/lag-pkg-1.0.1.tgz`, integrity: sha512(v2) },
              },
            },
          }),
        );
        return;
      }
      if (req.url === '/lag-pkg-1.0.0.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(v1);
        return;
      }
      if (req.url === '/lag-pkg-1.0.1.tgz' && serveFreshTarball) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(v2);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not found' }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const base = tempDir();
    const pyricFile = join(base, 'pyric-0.1.0-alpha.1.tgz');
    writeFileSync(pyricFile, pyricTgz);
    const packed = [{
      name: 'pyric',
      file: pyricFile,
      integrity: sha512(pyricTgz),
      manifest: { name: 'pyric', version: '0.1.0-alpha.1' },
      files: new Map([['package.json', JSON.stringify({ name: 'pyric', version: '0.1.0-alpha.1' }).length + 1]]),
    }];
    const makeStore = (subdir: string, before?: () => string) =>
      new DependencyStore({
        dir: join(base, `deps-${subdir}`),
        offline: false,
        packed,
        platform: { nodeMajor: '22', npm: '11.13.0', os: 'linux', arch: 'x64' },
        npmCache: join(base, `cache-${subdir}`),
        before,
        runNpm: (args, { cwd, timeoutMs }) => {
          const extra = args.includes('--offline') ? [] : [`--registry=${registry}`, '--fetch-retries=0'];
          return runTimedCommand('npm', [...args, ...extra], { cwd, timeoutMs });
        },
        networkRetryDelayMs: 0,
        report: () => {},
      });

    // Without --before, npm selects 1.0.1 (published 1 minute ago) and hits E404 on its tarball.
    const unguardedDir = join(base, 'app-unguarded');
    mkdirSync(unguardedDir, { recursive: true });
    writeFileSync(
      join(unguardedDir, 'package.json'),
      `${JSON.stringify({
        name: 'app',
        private: true,
        dependencies: { 'lag-pkg': '^1.0.0', pyric: `file:${pyricFile}` },
        overrides: { pyric: `file:${pyricFile}` },
      }, null, 2)}\n`,
    );
    const unguarded = await makeStore('unguarded').provide(unguardedDir, 'unguarded-app');
    expect(unguarded.code).toBe(1);
    expect(unguarded.output).toContain('E404');

    // With --before=<one hour ago>, npm skips 1.0.1 and installs 1.0.0 cleanly alongside the local pyric tarball.
    const guardedDir = join(base, 'app-guarded');
    mkdirSync(guardedDir, { recursive: true });
    writeFileSync(
      join(guardedDir, 'package.json'),
      `${JSON.stringify({
        name: 'app',
        private: true,
        dependencies: { 'lag-pkg': '^1.0.0', pyric: `file:${pyricFile}` },
        overrides: { pyric: `file:${pyricFile}` },
      }, null, 2)}\n`,
    );
    const guarded = await makeStore('guarded', registryPublishCutoff).provide(guardedDir, 'guarded-app');
    expect(guarded.code).toBe(0);
    const installedLag = JSON.parse(readFileSync(join(guardedDir, 'node_modules/lag-pkg/package.json'), 'utf8')) as { version: string };
    expect(installedLag.version).toBe('1.0.0');

    // When a manifest explicitly requires a version published < 1 hour ago (once served), the no---before fallback succeeds.
    serveFreshTarball = true;
    const freshPinDir = join(base, 'app-fresh-pin');
    mkdirSync(freshPinDir, { recursive: true });
    writeFileSync(
      join(freshPinDir, 'package.json'),
      `${JSON.stringify({
        name: 'app',
        private: true,
        dependencies: { 'lag-pkg': '^1.0.1', pyric: `file:${pyricFile}` },
        overrides: { pyric: `file:${pyricFile}` },
      }, null, 2)}\n`,
    );
    const freshPin = await makeStore('fresh-pin', registryPublishCutoff).provide(freshPinDir, 'fresh-pin-app');
    expect(freshPin.code).toBe(0);
    const installedFresh = JSON.parse(readFileSync(join(freshPinDir, 'node_modules/lag-pkg/package.json'), 'utf8')) as { version: string };
    expect(installedFresh.version).toBe('1.0.1');
  }, 60_000);
});
