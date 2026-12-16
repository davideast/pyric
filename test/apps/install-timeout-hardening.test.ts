import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DependencyStore, STORE_FORMAT, WARM_ATTEMPT_MS, type RunNpm } from './dependency-store.ts';
import { provideSoloProject } from './deps-helpers.ts';
import {
  isTransientNetworkFailure,
  npmInstall,
  npmInstallArgs,
  npmOfflineInstallArgs,
  runCommand,
  runTimedCommand,
  type TimedResult,
} from './install.ts';

const dirs: string[] = [];
const servers: Server[] = [];

function tempDir(prefix = 'pyric-install-timeout-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function numericFlag(args: readonly string[], prefix: string): number {
  const match = args.find((arg) => arg.startsWith(prefix));
  if (match === undefined) return Number.NaN;
  return Number(match.slice(prefix.length));
}

function minimalTarball(name: string, version: string): Buffer {
  const body = Buffer.from(`${JSON.stringify({ name, version })}\n`, 'utf8');
  const header = Buffer.alloc(512);
  header.write('package/package.json', 0, 'utf8');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return gzipSync(Buffer.concat([header, body, pad, Buffer.alloc(1024)]));
}

describe('warm npm install hang hardening (#1494)', () => {
  test('npmInstallArgs bounds total per-request fetch retries and backoff inside WARM_ATTEMPT_MS', () => {
    const args = npmInstallArgs('/cache', 'offline', '/logs');
    const fetchTimeout = numericFlag(args, '--fetch-timeout=');
    const fetchRetries = numericFlag(args, '--fetch-retries=');
    const minBackoff = numericFlag(args, '--fetch-retry-mintimeout=');
    const maxBackoff = numericFlag(args, '--fetch-retry-maxtimeout=');

    expect(fetchTimeout).toBeGreaterThan(0);
    expect(Number.isInteger(fetchRetries) && fetchRetries >= 1).toBe(true);
    expect(minBackoff).toBeGreaterThan(0);
    expect(maxBackoff).toBeGreaterThanOrEqual(minBackoff);

    const worstCaseSingleRequestMs = (fetchRetries + 1) * fetchTimeout + fetchRetries * maxBackoff;
    expect(worstCaseSingleRequestMs).toBeLessThan(WARM_ATTEMPT_MS);
  });

  test('isTransientNetworkFailure recognizes npm network timeout errors and real npm recovers on retry', async () => {
    expect(
      isTransientNetworkFailure({
        code: 1,
        output: 'npm error code FETCH_ERROR\nnpm error errno FETCH_ERROR\nnpm error network timeout at: http://127.0.0.1:46059/pkg\n',
      }),
    ).toBe(true);
    expect(
      isTransientNetworkFailure({
        code: 1,
        output: 'npm error code E404\nnpm error 404 Not Found\n',
      }),
    ).toBe(false);

    const tgz = minimalTarball('stall-recover-pkg', '1.0.0');
    const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
    let stallFirst = true;
    const server = createServer((req, res) => {
      if (req.url === '/stall-recover-pkg' && stallFirst) {
        stallFirst = false;
        // Accept TCP and hold open without replying so real npm hits --fetch-timeout.
        return;
      }
      if (req.url === '/stall-recover-pkg') {
        const port = (server.address() as AddressInfo).port;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            name: 'stall-recover-pkg',
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                name: 'stall-recover-pkg',
                version: '1.0.0',
                dist: { tarball: `http://127.0.0.1:${port}/stall-recover-pkg-1.0.0.tgz`, integrity },
              },
            },
          }),
        );
        return;
      }
      if (req.url === '/stall-recover-pkg-1.0.0.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tgz);
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const work = tempDir('pyric-npm-timeout-retry-');
    const appDir = join(work, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', private: true, dependencies: { 'stall-recover-pkg': '1.0.0' } }),
    );
    let calls = 0;
    const result = await npmInstall(
      join(work, 'cache'),
      (args) => {
        calls += 1;
        return runCommand(
          'npm',
          [...args, `--registry=${registry}`, '--fetch-timeout=1000', '--fetch-retries=0'],
          { cwd: appDir },
        );
      },
      undefined,
      { networkRetryDelayMs: 0 },
    );
    expect(calls).toBe(2);
    expect(result.code).toBe(0);
    expect(result.output).toContain('network timeout at:');
    expect(existsSync(join(appDir, 'node_modules/stall-recover-pkg/package.json'))).toBe(true);
  }, 30_000);

  test('runTimedCommand waits for a SIGTERM-ignoring process group to terminate before resolving on timeout', async () => {
    const work = tempDir('pyric-sigterm-ignore-');
    const script = [
      "process.on('SIGTERM', () => {});",
      "console.log('PID:' + process.pid);",
      'setInterval(() => {}, 30000);',
    ].join('\n');

    const waitUntilReady = (child: { stdout: NodeJS.ReadableStream | null; once: (e: string, cb: () => void) => void }) =>
      new Promise<void>((resolve) => {
        let buf = '';
        const done = () => resolve();
        child.stdout?.on('data', (chunk) => {
          buf += String(chunk);
          if (/^PID:\d+\n/m.test(buf)) done();
        });
        child.once('close', done);
        child.once('error', done);
      });

    const result = await runTimedCommand(process.execPath, ['-e', script], {
      cwd: work,
      timeoutMs: 100,
      timing: { exit: { outputCloseGraceMs: 200, zombie: { intervalMs: 50, graceMs: 1000 } }, leftoverTermMs: 150 },
      startTimeoutAfter: waitUntilReady,
    });
    expect(result.timedOut).toBe(true);
    const match = /^PID:(\d+)$/m.exec(result.output);
    expect(match).not.toBeNull();
    const childPid = Number(match![1]);
    // Must already be terminated before runTimedCommand resolves so cleanup and retries never race it.
    expect(isPidAlive(childPid)).toBe(false);
  }, 15_000);

  test('DependencyStore enforces a shared warm attempt timeout budget across chained retries and logs offline timeouts', async () => {
    const base = tempDir('pyric-store-budget-');
    const pyricV1 = minimalTarball('pyric', '0.1.0-alpha.1');
    const pyricV2 = minimalTarball('pyric', '0.1.0-alpha.2');
    const sha512 = (bytes: Buffer) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const v1File = join(base, 'pyric-1.tgz');
    const v2File = join(base, 'pyric-2.tgz');
    writeFileSync(v1File, pyricV1);
    writeFileSync(v2File, pyricV2);

    const packedOf = (version: string, file: string, bytes: Buffer) => ({
      name: 'pyric',
      file,
      integrity: sha512(bytes),
      manifest: { name: 'pyric', version },
      files: new Map([['package.json', JSON.stringify({ name: 'pyric', version }).length + 1]]),
    });

    const seenTimeouts: number[] = [];
    const runBudgetNpm: RunNpm = async (args, { cwd, timeoutMs }) => {
      seenTimeouts.push(timeoutMs);
      if (seenTimeouts.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { code: 1, output: 'npm error code ETARGET\n', timedOut: false };
      }
      mkdirSync(join(cwd, 'node_modules/pyric'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules/pyric/package.json'), `${JSON.stringify({ name: 'pyric', version: '0.1.0-alpha.1' })}\n`);
      writeFileSync(
        join(cwd, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { name: 'app', dependencies: { pyric: `file:${v1File}` } },
            'node_modules/pyric': { version: '0.1.0-alpha.1', integrity: sha512(pyricV1) },
          },
        }),
      );
      return { code: 0, output: 'added 1 package\n', timedOut: false };
    };

    const storeDir = join(base, 'deps');
    const store1 = new DependencyStore({
      dir: storeDir,
      offline: false,
      packed: [packedOf('0.1.0-alpha.1', v1File, pyricV1)],
      platform: { nodeMajor: '24', npm: '11.13.0', os: 'linux', arch: 'x64' },
      npmCache: join(base, 'npm-cache'),
      runNpm: runBudgetNpm,
      networkRetryDelayMs: 0,
    });
    const app1 = join(base, 'app1');
    mkdirSync(app1, { recursive: true });
    writeFileSync(
      join(app1, 'package.json'),
      JSON.stringify({ name: 'app', private: true, dependencies: { pyric: `file:${v1File}` } }),
    );
    const warmed = await store1.provide(app1, 'budget-app', { warmAttemptMs: 300 });
    expect(warmed.code).toBe(0);
    expect(seenTimeouts).toHaveLength(2);
    expect(seenTimeouts[0]).toBe(300);
    expect(seenTimeouts[1]).toBeLessThanOrEqual(220);

    // Offline materialization passes --logs-dir and appends the npm debug log tail on timeout.
    expect(npmOfflineInstallArgs('/cache', 'http://127.0.0.1:9/', '/offline-logs')).toContain('--logs-dir=/offline-logs');
    const offlineArgsSeen: string[][] = [];
    const runOfflineHang: RunNpm = async (args): Promise<TimedResult> => {
      offlineArgsSeen.push(args);
      const logsFlag = args.find((arg) => arg.startsWith('--logs-dir='));
      if (logsFlag !== undefined) {
        const logsDir = logsFlag.slice('--logs-dir='.length);
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(join(logsDir, '2026-12-10T00_00_00_000Z-debug-0.log'), '12 silly reify offline-extract-hang\n');
      }
      return { code: null, output: '[runner] npm stopped after 60 s\n', timedOut: true };
    };
    const store2 = new DependencyStore({
      dir: storeDir,
      offline: false,
      packed: [packedOf('0.1.0-alpha.2', v2File, pyricV2)],
      platform: { nodeMajor: '24', npm: '11.13.0', os: 'linux', arch: 'x64' },
      npmCache: join(base, 'npm-cache'),
      runNpm: runOfflineHang,
      networkRetryDelayMs: 0,
    });
    const app2 = join(base, 'app2');
    mkdirSync(app2, { recursive: true });
    writeFileSync(
      join(app2, 'package.json'),
      JSON.stringify({ name: 'app', private: true, dependencies: { pyric: `file:${v2File}` } }),
    );
    const materialized = await store2.provide(app2, 'offline-hang-app');
    expect(materialized.code).not.toBe(0);
    expect(offlineArgsSeen).toHaveLength(1);
    expect(offlineArgsSeen[0]!.some((arg) => arg.startsWith('--logs-dir='))).toBe(true);
    expect(materialized.output).toContain("the end of npm's debug log");
    expect(materialized.output).toContain('offline-extract-hang');
  }, 15_000);

  test('provideSoloProject shares one warmAttemptMs budget across chained retries (#1580)', async () => {
    const base = tempDir('pyric-solo-budget-');
    const appDir = join(base, 'solo-app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'solo-app', private: true, dependencies: { 'left-pad': '1.3.0' } }));
    writeFileSync(join(appDir, 'package-lock.json'), JSON.stringify({ name: 'solo-app', lockfileVersion: 3, packages: { '': { name: 'solo-app' } } }));

    const soloTimeouts: number[] = [];
    const runSoloNpm: RunNpm = async (args, { timeoutMs }): Promise<TimedResult> => {
      soloTimeouts.push(timeoutMs);
      if (args.includes('--prefer-offline')) {
        await new Promise((resolve) => setTimeout(resolve, 90));
        return { code: 1, output: 'npm error code ETARGET\n', timedOut: false };
      }
      return { code: 0, output: 'added 1 package\n', timedOut: false };
    };

    const res = await provideSoloProject(appDir, 'solo-app', {
      dir: join(base, 'deps'),
      format: STORE_FORMAT,
      offline: false,
      platform: { nodeMajor: '24', npm: '11.13.0', os: 'linux', arch: 'x64' },
      pyricNames: new Set(['pyric']),
      npmCache: join(base, 'npm-cache'),
      runNpm: runSoloNpm,
      networkRetryDelayMs: 0,
      warmAttemptMs: 300,
      warmOnly: true,
      report: () => {},
    });
    expect(res.code).toBe(0);
    expect(soloTimeouts).toHaveLength(2);
    expect(soloTimeouts[0]).toBe(300);
    expect(soloTimeouts[1]).toBeLessThanOrEqual(220);
  }, 15_000);
});
