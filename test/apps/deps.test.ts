import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DependencyStore,
  nestedProjectManifest,
  STORE_FORMAT,
  storeKey,
  type PackedPackage,
  type Platform,
  type RunNpm,
} from './dependency-store.ts';
import {
  cleanLeftoverWarmDirs,
  copyRelativeOverrideDirs,
  currentLibc,
  failedOptionalPackages,
  hardlinkStoreEntries,
  matchesPlatformConstraint,
  provideSoloProject,
  pruneUnusedStoreEntries,
  soloStoreKey,
} from './deps-helpers.ts';
import { combinedPlanKey, extractPackedCreatePyric, planStoreEntries } from './deps.ts';
import { pinPyricPackages, runTimedCommand, type Tarballs } from './install.ts';
import { NESTED_PROJECTS, type NestedProject } from './nested-projects.ts';

const repoRoot = resolve(import.meta.dir, '../..');
const appsDir = join(repoRoot, 'test/apps');
const PLATFORM: Platform = { nodeMajor: '22', npm: '11.13.0', os: 'linux', arch: 'x64' };

const dirs: string[] = [];
const servers: Server[] = [];

function tempDir(prefix = 'pyric-deps-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function packed(name: string, version: string): PackedPackage {
  return { name, file: `/packs/${version}/${name}-${version}.tgz`, integrity: `sha512-${name}-${version}`, manifest: { name, version }, files: new Map() };
}

function tarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function startMockRegistry(manifests: Array<{ name: string; version: string; dependencies?: Record<string, string> }>): Promise<string> {
  const byPkg = new Map<string, { manifest: (typeof manifests)[number]; tgz: Buffer }>();
  for (const manifest of manifests) {
    const tgz = tarGz({ 'package/package.json': JSON.stringify(manifest), 'package/index.js': 'module.exports = 1;\n' });
    byPkg.set(`${manifest.name}@${manifest.version}`, { manifest, tgz });
  }
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? '/').slice(1);
    for (const item of byPkg.values()) {
      if (path === `${item.manifest.name}/-/${item.manifest.name}-${item.manifest.version}.tgz`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(item.tgz);
        return;
      }
    }
    const matches = [...byPkg.values()].filter((item) => item.manifest.name === path);
    if (matches.length === 0) {
      res.writeHead(404).end('{}');
      return;
    }
    const port = (server.address() as AddressInfo).port;
    const versions: Record<string, unknown> = {};
    for (const item of matches) {
      versions[item.manifest.version] = {
        ...item.manifest,
        dist: {
          tarball: `http://127.0.0.1:${port}/${item.manifest.name}/-/${item.manifest.name}-${item.manifest.version}.tgz`,
          integrity: `sha512-${createHash('sha512').update(item.tgz).digest('base64')}`,
          shasum: createHash('sha1').update(item.tgz).digest('hex'),
        },
      };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: path, 'dist-tags': { latest: matches[0]!.manifest.version }, versions }));
  });
  servers.push(server);
  return new Promise((resolveUrl) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolveUrl(`http://127.0.0.1:${port}/`);
    });
  });
}

describe('nested project key cross-check against packed create-pyric (#1514)', () => {
  let packWork: string;
  let createPyricTarball: string;
  let createPyricCmd: string[];
  const PUBLISHED = ['pyric', 'pyric-admin', '@pyric/cli', '@pyric/ui', '@pyric/live', 'create-pyric'];
  const packedPackages = PUBLISHED.map((name) => packed(name, '0.1.0-alpha.1'));

  beforeAll(async () => {
    packWork = mkdtempSync(join(tmpdir(), 'pyric-cp-pack-'));
    const cpDir = join(repoRoot, 'packages/create-pyric');
    if (!existsSync(join(cpDir, 'dist/bin.js'))) {
      execFileSync('bun', ['run', 'build'], { cwd: cpDir, stdio: 'pipe' });
    }
    const packedName = execFileSync('npm', ['pack', '--silent', '--pack-destination', packWork], { cwd: cpDir, encoding: 'utf8' }).trim().split('\n').pop()!;
    createPyricTarball = join(packWork, packedName);
    createPyricCmd = await extractPackedCreatePyric(createPyricTarball, join(packWork, 'extracted'));
  }, 30_000);

  afterAll(() => {
    rmSync(packWork, { recursive: true, force: true });
  });

  test.each(['chat', 'node', 'web'] as const)('nestedProjectManifest matches installProject store.keyOf for %s template from packed create-pyric', async (template) => {
    const project = NESTED_PROJECTS.find((entry): entry is NestedProject => 'template' in entry.manifest && entry.manifest.template === template)!;
    const tarballs: Tarballs = new Map(
      PUBLISHED.map((name) => [name, name === 'create-pyric' ? createPyricTarball : `/packs/${name.replace('@', '').replace('/', '-')}.tgz`]),
    );
    const manifest = await nestedProjectManifest(project, { appsDir, createPyric: createPyricCmd, tarballs });
    const plannedKey = storeKey({ ...manifest, packed: packedPackages, platform: PLATFORM });

    // Simulate what app.installProject(project.path) does inside a real app directory.
    const appDir = tempDir('pyric-nested-crosscheck-');
    execFileSync(createPyricCmd[0]!, [...createPyricCmd.slice(1), project.path, '--template', template], { cwd: appDir, stdio: 'pipe' });
    const nestedDir = join(appDir, project.path);
    pinPyricPackages(nestedDir, tarballs);
    const store = new DependencyStore({
      dir: tempDir('pyric-store-unused-'),
      offline: true,
      packed: packedPackages,
      platform: PLATFORM,
      npmCache: tempDir('pyric-npm-unused-'),
      runNpm: async () => ({ code: 0, output: '', timedOut: false }),
    });
    expect(store.keyOf(nestedDir)).toBe(plannedKey);
  }, 30_000);
});

describe('optional dependency validation during warm (#1514)', () => {
  test('matchesPlatformConstraint handles positive, negated, and omitted platform constraints', () => {
    expect(matchesPlatformConstraint(undefined, 'linux')).toBe(true);
    expect(matchesPlatformConstraint(['linux'], 'linux')).toBe(true);
    expect(matchesPlatformConstraint(['darwin'], 'linux')).toBe(false);
    expect(matchesPlatformConstraint(['!win32'], 'linux')).toBe(true);
    expect(matchesPlatformConstraint(['!linux'], 'linux')).toBe(false);
  });

  test('failedOptionalPackages catches missing optional packages for this platform and ignores mismatched/linked ones', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'node_modules/parent'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/ok-opt'), { recursive: true });
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'app' },
        'node_modules/parent': { version: '1.0.0' },
        'node_modules/ok-opt': { version: '1.0.0', optional: true },
        'node_modules/failed-fetch-opt': { version: '1.0.0', optional: true },
        'node_modules/failed-script-opt': { version: '1.0.0', hasInstallScript: true, devOptional: true },
        'node_modules/versionless-opt': { optional: true },
        'node_modules/other-os-opt': { version: '1.0.0', optional: true, os: ['darwin'], cpu: ['arm64'] },
        'node_modules/other-libc-opt': { version: '1.0.0', optional: true, os: ['linux'], libc: ['musl'] },
        'node_modules/@rollup/rollup-linux-x64-musl': { version: '4.70.2', optional: true, os: ['linux'], cpu: ['x64'] },
        'node_modules/@img/sharp-linuxmusl-x64': { version: '0.33.5', optional: true, os: ['linux'], cpu: ['x64'] },
        'node_modules/@img/sharp-libvips-linuxmusl-x64': { version: '1.0.4', optional: true, os: ['linux'], cpu: ['x64'] },
        'node_modules/other-os-opt/node_modules/nested-under-missing-parent': { version: '1.0.0', optional: true },
        'node_modules/linked-opt': { resolved: 'stubs/empty', link: true },
        'node_modules/bundled-opt': { version: '1.0.0', optional: true, inBundle: true },
      },
    }));
    const originalGetReport = process.report?.getReport;
    try {
      // Simulate Bun 1.3.11 where process.report.getReport().header.glibcVersionRuntime is absent.
      if (process.report) process.report.getReport = (() => ({ header: {} })) as typeof process.report.getReport;
      expect(failedOptionalPackages(dir, { os: 'linux', arch: 'x64' })).toEqual([
        'node_modules/failed-fetch-opt',
        'node_modules/failed-script-opt',
        'node_modules/versionless-opt',
      ]);
      const glibcMaps = join(dir, 'maps-glibc');
      const muslMaps = join(dir, 'maps-musl');
      writeFileSync(glibcMaps, '7f000000-7f001000 r-xp 00000000 08:01 1 /lib/x86_64-linux-gnu/libc.so.6\n');
      writeFileSync(muslMaps, '7f000000-7f001000 r-xp 00000000 08:01 1 /lib/ld-musl-x86_64.so.1\n');
      expect(currentLibc('linux', glibcMaps)).toBe('glibc');
      expect(currentLibc('linux', muslMaps)).toBe('musl');
      expect(currentLibc('darwin', muslMaps)).toBeUndefined();
    } finally {
      if (process.report && originalGetReport) process.report.getReport = originalGetReport;
    }
  });

  test('DependencyStore refuses to publish an entry when an optional dependency failed during warm', async () => {
    const storeDir = tempDir();
    const appDir = tempDir();
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: { pyric: 'file:/packs/1/pyric-1.tgz' } }));
    const runNpm: RunNpm = async (_args, { cwd }) => {
      mkdirSync(join(cwd, 'node_modules'), { recursive: true });
      writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({
        lockfileVersion: 3,
        packages: { '': { name: 'app' }, 'node_modules/broken-opt': { version: '1.0.0', optional: true } },
      }));
      return { code: 0, output: 'added 1 package\n', timedOut: false };
    };
    const store = new DependencyStore({ dir: storeDir, offline: false, packed: [packed('pyric', '1.0.0')], platform: PLATFORM, npmCache: tempDir(), runNpm });
    const res = await store.provide(appDir, 'test-app');
    expect(res.code).not.toBe(0);
    expect(res.output).toContain('optional dependencies failed during warm: node_modules/broken-opt');
    expect(readdirSync(storeDir)).toEqual([]);
  });

  test('copyRelativeOverrideDirs copies local file:./ override stubs into warm staging', () => {
    const src = tempDir();
    const dst = tempDir();
    mkdirSync(join(src, 'stubs/empty-native-optional'), { recursive: true });
    writeFileSync(join(src, 'stubs/empty-native-optional/package.json'), '{"name":"empty-native-optional"}\n');
    const manifest = JSON.stringify({
      overrides: {
        '@mongodb-js/zstd': 'file:./stubs/empty-native-optional',
        nested: { pkg: 'file:./stubs/empty-native-optional' },
        pyric: 'file:/abs/pyric.tgz',
      },
    });
    copyRelativeOverrideDirs(src, dst, manifest);
    expect(existsSync(join(dst, 'stubs/empty-native-optional/package.json'))).toBe(true);
  });
});

describe('store hygiene: leftover .warm-* cleanup, hardlinking, and pruning (#1514)', () => {
  test('cleanLeftoverWarmDirs removes dead/unmarked .warm-* dirs and keeps live PID dirs unless forced', () => {
    const storeDir = tempDir();
    const deadWarm = join(storeDir, '.warm-abc-1');
    const unmarkedWarm = join(storeDir, '.warm-abc-2');
    const liveWarm = join(storeDir, '.warm-abc-3');
    const realEntry = join(storeDir, '0123456789abcdef01234567');
    mkdirSync(deadWarm);
    writeFileSync(join(deadWarm, '.pyric-warm'), 'abc\n99999999\n');
    mkdirSync(unmarkedWarm);
    mkdirSync(liveWarm);
    writeFileSync(join(liveWarm, '.pyric-warm'), `abc\n${process.pid}\n`);
    mkdirSync(realEntry);

    expect(cleanLeftoverWarmDirs(storeDir)).toEqual(['.warm-abc-1', '.warm-abc-2']);
    expect(existsSync(liveWarm)).toBe(true);
    expect(existsSync(realEntry)).toBe(true);
    expect(cleanLeftoverWarmDirs(storeDir, { force: true })).toEqual(['.warm-abc-3']);
    expect(existsSync(realEntry)).toBe(true);
  });

  test('hardlinkStoreEntries links identical files across node_modules and skips metadata & symlinks', () => {
    const storeDir = tempDir();
    for (const key of ['aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb']) {
      mkdirSync(join(storeDir, key, 'node_modules/shared/sub'), { recursive: true });
      writeFileSync(join(storeDir, key, 'store.json'), '{"format":1}\n');
      writeFileSync(join(storeDir, key, 'node_modules/shared/index.js'), 'export const shared = "identical payload";\n');
      writeFileSync(join(storeDir, key, 'node_modules/shared/unique.js'), `export const id = "${key}";\n`);
      symlinkSync('../shared', join(storeDir, key, 'node_modules/shared/sub/link'));
    }
    const stats = hardlinkStoreEntries(storeDir);
    expect(stats.linkedFiles).toBe(1);
    expect(stats.savedBytes).toBeGreaterThan(0);
    const aStat = statSync(join(storeDir, 'aaaaaaaaaaaaaaaaaaaaaaaa/node_modules/shared/index.js'));
    const bStat = statSync(join(storeDir, 'bbbbbbbbbbbbbbbbbbbbbbbb/node_modules/shared/index.js'));
    expect(aStat.ino).toBe(bStat.ino);
    expect(aStat.nlink).toBe(2);
    const aStore = statSync(join(storeDir, 'aaaaaaaaaaaaaaaaaaaaaaaa/store.json'));
    const bStore = statSync(join(storeDir, 'bbbbbbbbbbbbbbbbbbbbbbbb/store.json'));
    expect(aStore.ino).not.toBe(bStore.ino);
    expect(lstatSync(join(storeDir, 'bbbbbbbbbbbbbbbbbbbbbbbb/node_modules/shared/sub/link')).isSymbolicLink()).toBe(true);
  });

  test('pruneUnusedStoreEntries drops entries outside the active plan or missing store.json', () => {
    const storeDir = tempDir();
    for (const [name, complete] of [['keepme000000000000000001', true], ['dropme000000000000000002', true], ['broken000000000000000003', false]] as const) {
      mkdirSync(join(storeDir, name, 'node_modules'), { recursive: true });
      writeFileSync(join(storeDir, name, 'package.json'), '{}');
      if (complete) writeFileSync(join(storeDir, name, 'store.json'), '{}');
    }
    const removed = pruneUnusedStoreEntries(storeDir, new Set(['keepme000000000000000001']));
    expect(removed).toEqual(['broken000000000000000003', 'dropme000000000000000002']);
    expect(existsSync(join(storeDir, 'keepme000000000000000001'))).toBe(true);
  });
});

describe('solo app store support and deps planning (#1514)', () => {
  test('soloStoreKey and provideSoloProject warm workspace apps and materialize symlinks offline', async () => {
    const regUrl = await startMockRegistry([{ name: 'fake-lib', version: '1.0.0' }]);
    const storeDir = tempDir();
    const npmCache = tempDir();
    const makeWorkspaceApp = () => {
      const app = tempDir();
      mkdirSync(join(app, 'web'), { recursive: true });
      writeFileSync(join(app, 'package.json'), JSON.stringify({ private: true, workspaces: ['web'] }));
      writeFileSync(join(app, 'web/package.json'), JSON.stringify({ name: 'web', private: true, dependencies: { 'fake-lib': '1.0.0' } }));
      return app;
    };
    const appA = makeWorkspaceApp();
    const appB = makeWorkspaceApp();
    const pyricNames = new Set(['pyric']);
    const runNpm: RunNpm = (args, { cwd, timeoutMs }) =>
      runTimedCommand('npm', args, { cwd, timeoutMs, env: { ...process.env, npm_config_registry: regUrl, npm_config_update_notifier: 'false' } });

    expect(soloStoreKey(appA, STORE_FORMAT, PLATFORM, pyricNames)).toBe(soloStoreKey(appB, STORE_FORMAT, PLATFORM, pyricNames));
    const warmed = await provideSoloProject(appA, 'solo-ws', {
      dir: storeDir, format: STORE_FORMAT, offline: false, platform: PLATFORM, pyricNames, npmCache, runNpm, warmAttemptMs: 60_000, report: () => {},
    });
    expect(warmed.code).toBe(0);
    expect(lstatSync(join(appA, 'node_modules/web')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(appA, 'node_modules/web'))).toBe('../web');
    expect(existsSync(join(appA, 'node_modules/fake-lib/package.json'))).toBe(true);

    let npmCalledOffline = false;
    const materialized = await provideSoloProject(appB, 'solo-ws', {
      dir: storeDir,
      format: STORE_FORMAT,
      offline: true,
      platform: PLATFORM,
      pyricNames,
      npmCache,
      runNpm: async () => { npmCalledOffline = true; return { code: 1, output: 'unexpected npm', timedOut: false }; },
      warmAttemptMs: 60_000,
      report: () => {},
    });
    expect(materialized.code).toBe(0);
    expect(npmCalledOffline).toBe(false);
    expect(lstatSync(join(appB, 'node_modules/web')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(appB, 'node_modules/fake-lib/package.json'))).toBe(true);

    // Offline miss fails immediately with the store key.
    const miss = await provideSoloProject(appB, 'solo-ws', {
      dir: tempDir(), format: STORE_FORMAT, offline: true, platform: PLATFORM, pyricNames, npmCache,
      runNpm: async () => { npmCalledOffline = true; return { code: 1, output: '', timedOut: false }; },
      warmAttemptMs: 60_000, report: () => {},
    });
    expect(miss.code).not.toBe(0);
    expect(miss.output).toContain(soloStoreKey(appB, STORE_FORMAT, PLATFORM, pyricNames));
    expect(npmCalledOffline).toBe(false);
  }, 30_000);

  test('planStoreEntries deduplicates shared sets, includes solo apps, and produces an order-independent combinedKey', async () => {
    const fakeRoot = tempDir();
    const fakeApps = join(fakeRoot, 'test/apps');
    for (const [name, manifest] of [
      ['app-a', { private: true, dependencies: { firebase: '12.12.0', '@pyric/cli': '*' } }],
      ['app-b', { private: true, dependencies: { firebase: '12.12.0', '@pyric/cli': '^0.1.0' } }],
      ['solo-ws', { private: true, workspaces: ['web'] }],
    ] as const) {
      mkdirSync(join(fakeApps, name), { recursive: true });
      writeFileSync(join(fakeApps, name, 'package.json'), JSON.stringify(manifest));
      writeFileSync(join(fakeApps, name, 'scenario.ts'), 'export default async () => {};\n');
    }
    mkdirSync(join(fakeApps, 'solo-ws/web'), { recursive: true });
    writeFileSync(join(fakeApps, 'solo-ws/web/package.json'), JSON.stringify({ name: 'web', dependencies: { vite: '7.3.2' } }));
    const tarDir = tempDir();
    const tarballs: Tarballs = new Map();
    for (const pkg of ['pyric', 'pyric-admin', '@pyric/cli', '@pyric/ui', '@pyric/live', 'create-pyric']) {
      const file = join(tarDir, `${pkg.replace('@', '').replace('/', '-')}-0.1.0.tgz`);
      writeFileSync(file, tarGz({ 'package/package.json': JSON.stringify({ name: pkg, version: '0.1.0' }) }));
      tarballs.set(pkg, file);
    }
    const packedList = [packed('@pyric/cli', '0.1.0')];
    const planForward = await planStoreEntries({ root: fakeRoot, appsDir: fakeApps, tarballs, packed: packedList, platform: PLATFORM, apps: ['app-a', 'app-b', 'solo-ws'] });
    const planReverse = await planStoreEntries({ root: fakeRoot, appsDir: fakeApps, tarballs, packed: packedList, platform: PLATFORM, apps: ['solo-ws', 'app-b', 'app-a'] });
    expect(planForward.entries).toHaveLength(2);
    expect(planForward.entries.map((e) => e.kind).sort()).toEqual(['shared', 'solo']);
    expect(planForward.combinedKey).toBe(planReverse.combinedKey);
    expect(planForward.combinedKey).toBe(combinedPlanKey(planForward.entries.map((e) => e.key), STORE_FORMAT));
  });
});
