import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCacheKey, runBuildCached, type ToolchainInfo } from './build-cached.ts';
import { HELD_SLOT_ENV } from './lib/heavy-run-slots.ts';

const BUILD_CACHED_SCRIPT = fileURLToPath(new URL('./build-cached.ts', import.meta.url));
const TOOLCHAIN: ToolchainInfo = { bunVersion: '1.3.14', nodeVersion: 'v24.16.0', platform: 'linux', arch: 'x64' };

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const target = join(root, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function setupFixtureRepo(root: string, options: { counterFile: string; buildDelayMs?: number }): void {
  writeFile(root, 'packages/lib/src/index.ts', 'export const version = 1;\n');
  writeFile(root, 'packages/site-docs/dist/index.html', '<html>site</html>\n');
  writeFile(
    root,
    'scripts/ci/build-input-key.sh',
    `#!/usr/bin/env bash
set -euo pipefail
key=$(sha256sum packages/lib/src/index.ts | cut -d' ' -f1)
echo "packages-key=$key"
echo "site-key=$key"
`,
  );
  const sleepLine = options.buildDelayMs ? `sleep ${(options.buildDelayMs / 1000).toFixed(3)}\n` : '';
  writeFile(
    root,
    'scripts/build.sh',
    `#!/usr/bin/env bash
set -euo pipefail
echo build >> ${JSON.stringify(options.counterFile)}
${sleepLine}mkdir -p packages/lib/dist packages/cli/dist/serve/site-ui packages/cli/src/assurance/.generated packages/cli/src/cli
cp packages/lib/src/index.ts packages/lib/dist/index.js
printf 'cli-dist' > packages/cli/dist/index.js
printf 'stale-site-ui' > packages/cli/dist/serve/site-ui/index.html
printf 'export const ok = true;\n' > packages/cli/src/assurance/.generated/check.ts
printf 'export const cmd = 1;\n' > packages/cli/src/cli/service-commands.generated.ts
`,
  );
  chmodSync(join(root, 'scripts/ci/build-input-key.sh'), 0o755);
  chmodSync(join(root, 'scripts/build.sh'), 0o755);
}

function buildCount(counterFile: string): number {
  if (!existsSync(counterFile)) return 0;
  return readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean).length;
}

function isolatedEnv(homeDir: string, slotDir: string, cacheDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    PYRIC_HEAVY_RUN_DIR: slotDir,
    PYRIC_HEAVY_RUN_SLOTS: '2',
    PYRIC_DIST_CACHE_DIR: cacheDir,
  };
  delete env[HELD_SLOT_ENV];
  return env;
}

function runSubprocessBuild(repoRoot: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn('bun', [BUILD_CACHED_SCRIPT, `--root=${repoRoot}`], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.on('exit', (code) => resolvePromise({ code, output }));
  });
}

describe('scripts/build-cached.ts', () => {
  test('uses node:* APIs only (no Bun globals or bun:* imports)', () => {
    const source = readFileSync(BUILD_CACHED_SCRIPT, 'utf8');
    expect(source).not.toMatch(/\bBun\./);
    expect(source).not.toMatch(/from\s+['"]bun:/);
  });

  test('cache miss builds once, cache hit restores byte-identical copies into a clean worktree without linking', async () => {
    const base = tempDir('pyric-build-cache-hit-');
    const homeDir = join(base, 'home');
    const slotDir = join(base, 'slots');
    const cacheDir = join(base, 'cache');
    const counterFile = join(base, 'builds.log');
    const repoA = join(base, 'wt-a');
    const repoB = join(base, 'wt-b');
    setupFixtureRepo(repoA, { counterFile });
    setupFixtureRepo(repoB, { counterFile });
    const env = isolatedEnv(homeDir, slotDir, cacheDir);

    const first = await runBuildCached({ repoRoot: repoA, cacheRoot: cacheDir, env, toolchain: TOOLCHAIN, log: () => {} });
    expect(first.hit).toBe(false);
    expect(buildCount(counterFile)).toBe(1);
    expect(existsSync(join(first.entryDir, '.complete'))).toBe(true);
    // site-docs/dist and packages/cli/dist/serve/site-ui are excluded from packages-only cache entries.
    expect(existsSync(join(first.entryDir, 'files/packages/site-docs/dist'))).toBe(false);
    expect(existsSync(join(first.entryDir, 'files/packages/cli/dist/serve/site-ui'))).toBe(false);

    // Preserve pre-existing site-ui in target worktree on restore.
    writeFile(repoB, 'packages/cli/dist/serve/site-ui/keep.html', 'keep-me');
    const second = await runBuildCached({ repoRoot: repoB, cacheRoot: cacheDir, env, toolchain: TOOLCHAIN, log: () => {} });
    expect(second.hit).toBe(true);
    expect(second.key).toBe(first.key);
    expect(buildCount(counterFile)).toBe(1);

    const cachedFile = join(first.entryDir, 'files/packages/lib/dist/index.js');
    const restoredFile = join(repoB, 'packages/lib/dist/index.js');
    expect(readFileSync(restoredFile, 'utf8')).toBe('export const version = 1;\n');
    expect(readFileSync(join(repoB, 'packages/cli/src/assurance/.generated/check.ts'), 'utf8')).toBe('export const ok = true;\n');
    expect(readFileSync(join(repoB, 'packages/cli/dist/serve/site-ui/keep.html'), 'utf8')).toBe('keep-me');
    expect(lstatSync(restoredFile).isSymbolicLink()).toBe(false);
    expect(statSync(restoredFile).ino).not.toBe(statSync(cachedFile).ino);

    // Mutating restored dist/ must not mutate the shared cache entry.
    writeFileSync(restoredFile, 'mutated-by-test');
    expect(readFileSync(cachedFile, 'utf8')).toBe('export const version = 1;\n');
  });

  test('modifying a source file or toolchain misses and creates a distinct entry', async () => {
    const base = tempDir('pyric-build-cache-miss-');
    const homeDir = join(base, 'home');
    const slotDir = join(base, 'slots');
    const cacheDir = join(base, 'cache');
    const counterFile = join(base, 'builds.log');
    const repo = join(base, 'wt');
    setupFixtureRepo(repo, { counterFile });
    const env = isolatedEnv(homeDir, slotDir, cacheDir);

    const v1 = await runBuildCached({ repoRoot: repo, cacheRoot: cacheDir, env, toolchain: TOOLCHAIN, log: () => {} });
    expect(v1.hit).toBe(false);

    writeFile(repo, 'packages/lib/src/index.ts', 'export const version = 2;\n');
    const v2 = await runBuildCached({ repoRoot: repo, cacheRoot: cacheDir, env, toolchain: TOOLCHAIN, log: () => {} });
    expect(v2.hit).toBe(false);
    expect(v2.key).not.toBe(v1.key);
    expect(buildCount(counterFile)).toBe(2);
    expect(readFileSync(join(repo, 'packages/lib/dist/index.js'), 'utf8')).toBe('export const version = 2;\n');

    const otherToolchain = await runBuildCached({
      repoRoot: repo,
      cacheRoot: cacheDir,
      env,
      toolchain: { ...TOOLCHAIN, bunVersion: '1.3.99' },
      log: () => {},
    });
    expect(otherToolchain.hit).toBe(false);
    expect(otherToolchain.key).not.toBe(v2.key);
    expect(buildCount(counterFile)).toBe(3);
  });

  test('two concurrent processes missing the same key build it once', async () => {
    const base = tempDir('pyric-build-cache-concurrent-');
    const homeDir = join(base, 'home');
    const slotDir = join(base, 'slots');
    const cacheDir = join(base, 'cache');
    const counterFile = join(base, 'builds.log');
    const repoA = join(base, 'wt-a');
    const repoB = join(base, 'wt-b');
    setupFixtureRepo(repoA, { counterFile, buildDelayMs: 400 });
    setupFixtureRepo(repoB, { counterFile, buildDelayMs: 400 });
    const env = isolatedEnv(homeDir, slotDir, cacheDir);

    const [resA, resB] = await Promise.all([runSubprocessBuild(repoA, env), runSubprocessBuild(repoB, env)]);
    expect(resA.code).toBe(0);
    expect(resB.code).toBe(0);
    expect(buildCount(counterFile)).toBe(1);
    expect(readFileSync(join(repoA, 'packages/lib/dist/index.js'), 'utf8')).toBe('export const version = 1;\n');
    expect(readFileSync(join(repoB, 'packages/lib/dist/index.js'), 'utf8')).toBe('export const version = 1;\n');
  }, 20_000);

  test('a killed builder or stale incomplete entry never serves partial artifacts', async () => {
    const base = tempDir('pyric-build-cache-crash-');
    const homeDir = join(base, 'home');
    const slotDir = join(base, 'slots');
    const cacheDir = join(base, 'cache');
    const counterFile = join(base, 'builds.log');
    const repo = join(base, 'wt');
    setupFixtureRepo(repo, { counterFile, buildDelayMs: 5000 });
    const env = isolatedEnv(homeDir, slotDir, cacheDir);

    const { key } = computeCacheKey({ repoRoot: repo, env });

    // Start a real child builder and kill it with SIGKILL mid-build.
    const child = spawn('bun', [BUILD_CACHED_SCRIPT, `--root=${repo}`], { cwd: repo, env, stdio: 'pipe' });
    const started = await new Promise<boolean>((resolvePromise) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (buildCount(counterFile) >= 1) {
          clearInterval(timer);
          resolvePromise(true);
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          resolvePromise(false);
        }
      }, 25);
    });
    expect(started).toBe(true);
    child.kill('SIGKILL');
    await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));

    // No completed entry may exist for a reader to use.
    expect(existsSync(join(cacheDir, key, '.complete'))).toBe(false);

    // Plant an incomplete directory without .complete and a stale staging dir, then switch to fast build.
    mkdirSync(join(cacheDir, key, 'files/packages/lib/dist'), { recursive: true });
    writeFileSync(join(cacheDir, key, 'files/packages/lib/dist/index.js'), 'corrupt-partial');
    const staleStaging = join(cacheDir, `.staging-${key}-999999-dead`);
    mkdirSync(staleStaging, { recursive: true });
    const oldSecs = (Date.now() - 300_000) / 1000;
    utimesSync(staleStaging, oldSecs, oldSecs);

    setupFixtureRepo(repo, { counterFile, buildDelayMs: 0 });
    const recovered = await runSubprocessBuild(repo, env);
    expect(recovered.code).toBe(0);
    expect(existsSync(join(cacheDir, key, '.complete'))).toBe(true);
    expect(existsSync(staleStaging)).toBe(false);
    expect(readFileSync(join(repo, 'packages/lib/dist/index.js'), 'utf8')).toBe('export const version = 1;\n');
  }, 20_000);

  test('retains the 10 most recently used keys under lock and prunes older keys', async () => {
    const base = tempDir('pyric-build-cache-lru-');
    const homeDir = join(base, 'home');
    const slotDir = join(base, 'slots');
    const cacheDir = join(base, 'cache');
    const counterFile = join(base, 'builds.log');
    const repo = join(base, 'wt');
    setupFixtureRepo(repo, { counterFile });
    const env = isolatedEnv(homeDir, slotDir, cacheDir);

    const keys: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      writeFile(repo, 'packages/lib/src/index.ts', `export const version = ${i};\n`);
      const res = await runBuildCached({ repoRoot: repo, cacheRoot: cacheDir, env, toolchain: TOOLCHAIN, log: () => {} });
      keys.push(res.key);
      const t = (Date.now() - (20 - i) * 10_000) / 1000;
      utimesSync(res.entryDir, t, t);
    }

    // Hit key #1 (oldest so far) so its LRU mtime becomes newer than keys #2 and #3.
    writeFile(repo, 'packages/lib/src/index.ts', 'export const version = 1;\n');
    const hitOne = await runBuildCached({ repoRoot: repo, cacheRoot: cacheDir, env, toolchain: TOOLCHAIN, log: () => {} });
    expect(hitOne.hit).toBe(true);
    expect(hitOne.key).toBe(keys[0]);

    // Build keys #11 and #12; keys #2 and #3 (now oldest) should be evicted, leaving 10 keys including #1.
    for (let i = 11; i <= 12; i += 1) {
      writeFile(repo, 'packages/lib/src/index.ts', `export const version = ${i};\n`);
      const res = await runBuildCached({ repoRoot: repo, cacheRoot: cacheDir, env, toolchain: TOOLCHAIN, log: () => {} });
      keys.push(res.key);
    }

    const retained = readdirSync(cacheDir).filter((name) => !name.startsWith('.')).sort();
    expect(retained).toHaveLength(10);
    expect(retained).toContain(keys[0]);
    expect(retained).not.toContain(keys[1]);
    expect(retained).not.toContain(keys[2]);
    expect(retained).toContain(keys[10]);
    expect(retained).toContain(keys[11]);
  }, 20_000);
});
