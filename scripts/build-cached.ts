#!/usr/bin/env bun
/**
 * Shared local build cache for `scripts/build.sh --packages-only`.
 *
 * Computes the exact packages build-input key via `scripts/ci/build-input-key.sh`
 * combined with the local toolchain (bun, node, OS, arch). On a hit in
 * `~/.cache/pyric/dist/<key>/`, copies cached artifacts into the worktree and
 * refreshes the entry's LRU mtime. On a miss, acquires a per-key lock so
 * concurrent worktrees on the same missing key wait and restore instead of
 * double-building, acquires a heavy-run slot, runs `scripts/build.sh --packages-only`,
 * publishes atomically via a sibling staging directory, and retains the 10 most
 * recently used keys under lock.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takeHeavyRunSlot } from './lib/heavy-run-slots.ts';
import { runPerPackageBuildCached } from './ci/per-package-build.ts';

/**
 * Single source of truth for the `packages` build outputs cached locally and
 * in CI (`.github/actions/restore-dist/action.yml`, pinned by
 * `scripts/ci/dist-cache.test.ts`).
 */
export const CACHED_DIST_PATHS: readonly string[] = [
  'packages/*/dist',
  'packages/cli/src/assurance/.generated',
  'packages/cli/src/conformance/.generated',
  'packages/cli/src/cli/service-commands.generated.ts',
  'packages/cli/src/bridge/tool-families.generated.ts',
  'packages/cli/src/bridge/surface/manifest.generated.ts',
  'packages/cli/src/bridge/surface/manifest.sandbox.generated.ts',
  'packages/cli/src/bridge/surface/descriptions.generated.ts',
];

export const MAX_CACHED_KEYS = 10;

const COMPLETE_FILE = '.complete';
const OWNER_FILE = 'owner.json';
const LOCK_STALE_MS = 180_000;
const LOCK_HEARTBEAT_MS = 10_000;
const LOCK_POLL_MS = 50;
const LOCK_WAIT_MS = 600_000;
const SITE_UI_REL = 'packages/cli/dist/serve/site-ui';
const STOP_SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
type StopSignal = keyof typeof STOP_SIGNALS;

export interface ToolchainInfo {
  bunVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

export interface CacheKeyInfo {
  key: string;
  packagesKey: string;
  toolchain: ToolchainInfo;
}

interface CacheCompleteMeta {
  version: 1;
  key: string;
  packagesKey: string;
  toolchain: ToolchainInfo;
  createdAt: number;
  paths: string[];
}

interface LockOwner {
  pid: number;
  host: string;
  pidNamespace?: string;
  token: string;
}

export interface BuildCachedOptions {
  repoRoot?: string;
  cacheRoot?: string;
  keyScript?: string;
  buildScript?: string;
  env?: NodeJS.ProcessEnv;
  maxEntries?: number;
  staleMs?: number;
  waitMs?: number;
  pollMs?: number;
  toolchain?: ToolchainInfo;
  log?: (line: string) => void;
}

export interface BuildCachedResult {
  hit: boolean;
  key: string;
  packagesKey: string;
  entryDir: string;
  restoredPaths: string[];
}

const SCRIPT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function isCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

export function defaultCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PYRIC_DIST_CACHE_DIR?.trim();
  if (override !== undefined && override !== '') return resolve(override);
  const home = env.HOME?.trim();
  return join(home !== undefined && home !== '' ? home : homedir(), '.cache', 'pyric', 'dist');
}

export function readToolchain(env: NodeJS.ProcessEnv = process.env): ToolchainInfo {
  const bunVersion = execFileSync('bun', ['--version'], { env, encoding: 'utf8' }).trim();
  const nodeVersion = execFileSync('node', ['--version'], { env, encoding: 'utf8' }).trim();
  return { bunVersion, nodeVersion, platform: process.platform, arch: process.arch };
}

export function readPackagesInputKey(
  repoRoot: string,
  keyScript = join(repoRoot, 'scripts', 'ci', 'build-input-key.sh'),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const out = execFileSync('bash', [keyScript], { cwd: repoRoot, env, encoding: 'utf8' });
  const match = /^packages-key=([a-f0-9]+)$/m.exec(out);
  if (match?.[1] === undefined) {
    throw new Error(`build-cached: ${keyScript} did not emit packages-key`);
  }
  return match[1];
}

export function computeCacheKey(options: {
  repoRoot: string;
  keyScript?: string;
  env?: NodeJS.ProcessEnv;
  toolchain?: ToolchainInfo;
}): CacheKeyInfo {
  const env = options.env ?? process.env;
  const packagesKey = readPackagesInputKey(options.repoRoot, options.keyScript, env);
  const toolchain = options.toolchain ?? readToolchain(env);
  const payload = JSON.stringify({
    packagesKey,
    bunVersion: toolchain.bunVersion,
    nodeVersion: toolchain.nodeVersion,
    platform: toolchain.platform,
    arch: toolchain.arch,
  });
  const key = createHash('sha256').update(payload).digest('hex');
  return { key, packagesKey, toolchain };
}

export function resolveCachedPaths(repoRoot: string): string[] {
  const resolved: string[] = [];
  for (const pattern of CACHED_DIST_PATHS) {
    if (pattern === 'packages/*/dist') {
      const packagesDir = join(repoRoot, 'packages');
      if (!existsSync(packagesDir)) continue;
      const dirs = readdirSync(packagesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== 'site-docs')
        .map((entry) => entry.name)
        .sort();
      for (const name of dirs) {
        const rel = `packages/${name}/dist`;
        if (existsSync(join(repoRoot, rel))) resolved.push(rel);
      }
      continue;
    }
    if (existsSync(join(repoRoot, pattern))) resolved.push(pattern);
  }
  return resolved;
}

/** Recursively copy a file or directory using real file copies (never symlinks/hardlinks). */
function copyTree(src: string, dest: string, skipAbsPath?: string): void {
  if (skipAbsPath !== undefined && resolve(src) === resolve(skipAbsPath)) return;
  const st = lstatSync(src);
  if (st.isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src)) {
      copyTree(join(src, entry), join(dest, entry), skipAbsPath);
    }
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  chmodSync(dest, st.mode & 0o777);
}

function readCompleteMeta(entryDir: string, expectedKey: string): CacheCompleteMeta | null {
  try {
    const raw = readFileSync(join(entryDir, COMPLETE_FILE), 'utf8');
    const meta = JSON.parse(raw) as Partial<CacheCompleteMeta>;
    if (meta.version !== 1 || meta.key !== expectedKey || !Array.isArray(meta.paths) || meta.paths.length === 0) {
      return null;
    }
    for (const rel of meta.paths) {
      if (typeof rel !== 'string' || rel.startsWith('/') || rel.includes('..')) return null;
      if (!existsSync(join(entryDir, 'files', rel))) return null;
    }
    return meta as CacheCompleteMeta;
  } catch {
    return null;
  }
}

function touchMtime(path: string, nowMs = Date.now()): void {
  try {
    const secs = nowMs / 1000;
    utimesSync(path, secs, secs);
  } catch {
    // Best-effort LRU touch.
  }
}

function cleanWorktreeOutputs(repoRoot: string): void {
  const packagesDir = join(repoRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'site-docs') continue;
      rmSync(join(packagesDir, entry.name, 'dist'), { recursive: true, force: true });
    }
  }
  for (const pattern of CACHED_DIST_PATHS) {
    if (pattern === 'packages/*/dist') continue;
    rmSync(join(repoRoot, pattern), { recursive: true, force: true });
  }
}

function restoreFromEntry(entryDir: string, meta: CacheCompleteMeta, repoRoot: string): string[] {
  touchMtime(entryDir);
  const siteUiAbs = join(repoRoot, SITE_UI_REL);
  let preservedSiteUi: string | undefined;
  if (existsSync(siteUiAbs)) {
    preservedSiteUi = mkdtempSync(join(tmpdir(), 'pyric-site-ui-'));
    copyTree(siteUiAbs, join(preservedSiteUi, 'site-ui'));
  }
  try {
    cleanWorktreeOutputs(repoRoot);
    for (const rel of meta.paths) {
      copyTree(join(entryDir, 'files', rel), join(repoRoot, rel));
    }
    if (preservedSiteUi !== undefined) {
      copyTree(join(preservedSiteUi, 'site-ui'), siteUiAbs);
    }
    return [...meta.paths];
  } finally {
    if (preservedSiteUi !== undefined) {
      rmSync(preservedSiteUi, { recursive: true, force: true });
    }
  }
}

function tryRestore(cacheRoot: string, key: string, repoRoot: string): string[] | null {
  const entryDir = join(cacheRoot, key);
  const meta = readCompleteMeta(entryDir, key);
  if (meta === null) return null;
  try {
    return restoreFromEntry(entryDir, meta, repoRoot);
  } catch (error) {
    if (isCode(error, 'ENOENT')) return null;
    throw error;
  }
}

function readPidNamespace(): string | undefined {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
}

const PID_NAMESPACE = readPidNamespace();

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isCode(error, 'EPERM');
  }
}

function readLockOwner(lockDir: string): LockOwner | null {
  try {
    return JSON.parse(readFileSync(join(lockDir, OWNER_FILE), 'utf8')) as LockOwner;
  } catch {
    return null;
  }
}

function isLockAbandoned(lockDir: string, staleMs: number): boolean {
  const owner = readLockOwner(lockDir);
  const sameNamespace = owner !== null && owner.host === hostname() && owner.pidNamespace === PID_NAMESPACE;
  if (sameNamespace && !isProcessAlive(owner.pid)) return true;
  try {
    return Date.now() - statSync(lockDir).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function breakLock(lockDir: string): boolean {
  const aside = `${lockDir}.abandoned-${randomBytes(4).toString('hex')}`;
  try {
    renameSync(lockDir, aside);
  } catch (error) {
    if (isCode(error, 'ENOENT')) return false;
    throw error;
  }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

function tryAcquireLock(lockDir: string, owner: LockOwner): boolean {
  try {
    mkdirSync(lockDir);
  } catch (error) {
    if (isCode(error, 'EEXIST')) return false;
    throw error;
  }
  try {
    writeFileSync(join(lockDir, OWNER_FILE), JSON.stringify(owner));
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }
  return true;
}

async function withDirLock<T>(
  lockDir: string,
  options: { staleMs?: number; waitMs?: number; pollMs?: number; cleanups?: Set<() => void> },
  work: () => Promise<T>,
): Promise<T> {
  mkdirSync(dirname(lockDir), { recursive: true });
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const owner: LockOwner = {
    pid: process.pid,
    host: hostname(),
    pidNamespace: PID_NAMESPACE,
    token: randomBytes(8).toString('hex'),
  };
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryAcquireLock(lockDir, owner)) break;
    if (isLockAbandoned(lockDir, staleMs) && breakLock(lockDir)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`build-cached: timed out waiting for lock ${lockDir}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollMs));
  }

  const release = (): void => {
    if (readLockOwner(lockDir)?.token !== owner.token) return;
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // Best-effort lock release.
    }
  };
  const heartbeat = setInterval(() => {
    if (readLockOwner(lockDir)?.token === owner.token) touchMtime(lockDir);
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();

  options.cleanups?.add(release);
  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    options.cleanups?.delete(release);
    release();
  }
}

function publishBuild(
  cacheRoot: string,
  repoRoot: string,
  keyInfo: CacheKeyInfo,
  cleanups?: Set<() => void>,
): string[] {
  const paths = resolveCachedPaths(repoRoot);
  if (paths.length === 0) {
    throw new Error('build-cached: build produced no cacheable paths');
  }
  const stagingDir = join(cacheRoot, `.staging-${keyInfo.key}-${process.pid}-${randomBytes(4).toString('hex')}`);
  const entryDir = join(cacheRoot, keyInfo.key);
  const siteUiAbs = join(repoRoot, SITE_UI_REL);
  const cleanupStaging = (): void => rmSync(stagingDir, { recursive: true, force: true });
  cleanups?.add(cleanupStaging);

  try {
    mkdirSync(join(stagingDir, 'files'), { recursive: true });
    for (const rel of paths) {
      copyTree(join(repoRoot, rel), join(stagingDir, 'files', rel), siteUiAbs);
    }
    const meta: CacheCompleteMeta = {
      version: 1,
      key: keyInfo.key,
      packagesKey: keyInfo.packagesKey,
      toolchain: keyInfo.toolchain,
      createdAt: Date.now(),
      paths,
    };
    writeFileSync(join(stagingDir, COMPLETE_FILE), JSON.stringify(meta));

    if (existsSync(entryDir)) {
      if (readCompleteMeta(entryDir, keyInfo.key) !== null) {
        touchMtime(entryDir);
        return paths;
      }
      const broken = join(cacheRoot, `.broken-${keyInfo.key}-${randomBytes(4).toString('hex')}`);
      renameSync(entryDir, broken);
      rmSync(broken, { recursive: true, force: true });
    }
    renameSync(stagingDir, entryDir);
    touchMtime(entryDir);
    return paths;
  } finally {
    cleanups?.delete(cleanupStaging);
    cleanupStaging();
  }
}

function cleanupStaleStagingDirs(cacheRoot: string, staleMs: number): void {
  const now = Date.now();
  for (const name of readdirSync(cacheRoot)) {
    if (!name.startsWith('.staging-') && !name.startsWith('.broken-')) continue;
    const full = join(cacheRoot, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st !== undefined && st.isDirectory() && now - st.mtimeMs > staleMs) {
      rmSync(full, { recursive: true, force: true });
    }
  }
}

export async function pruneCache(
  cacheRoot: string,
  keepKey: string,
  maxEntries = MAX_CACHED_KEYS,
  options: { staleMs?: number; waitMs?: number; pollMs?: number; cleanups?: Set<() => void> } = {},
): Promise<string[]> {
  if (!existsSync(cacheRoot)) return [];
  const lockDir = join(cacheRoot, '.locks', 'prune.lock');
  return withDirLock(lockDir, options, async () => {
    cleanupStaleStagingDirs(cacheRoot, options.staleMs ?? LOCK_STALE_MS);
    const entries: Array<{ name: string; full: string; mtimeMs: number }> = [];
    for (const name of readdirSync(cacheRoot)) {
      if (name.startsWith('.')) continue;
      const full = join(cacheRoot, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) continue;
      if (existsSync(join(cacheRoot, '.locks', `${name}.lock`))) continue;
      if (readCompleteMeta(full, name) === null) {
        if (name !== keepKey) rmSync(full, { recursive: true, force: true });
        continue;
      }
      if (name !== keepKey) entries.push({ name, full, mtimeMs: st.mtimeMs });
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keepBudget = Math.max(0, maxEntries - 1);
    const removed: string[] = [];
    for (const entry of entries.slice(keepBudget)) {
      rmSync(entry.full, { recursive: true, force: true });
      removed.push(entry.name);
    }
    return removed;
  });
}

function runPackagesBuild(repoRoot: string, buildScript: string, env: NodeJS.ProcessEnv): void {
  const result = spawnSync('bash', [buildScript, '--packages-only'], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`build-cached: ${buildScript} --packages-only exited with status ${result.status ?? 'null'}`);
  }
}

export async function runBuildCached(options: BuildCachedOptions = {}): Promise<BuildCachedResult> {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? (existsSync(join(process.cwd(), 'scripts/build.sh')) ? process.cwd() : SCRIPT_REPO_ROOT));
  const cacheRoot = resolve(options.cacheRoot ?? defaultCacheRoot(env));
  const buildScript = options.buildScript ?? join(repoRoot, 'scripts', 'build.sh');
  const maxEntries = options.maxEntries ?? MAX_CACHED_KEYS;
  const log = options.log ?? ((line: string) => console.log(line));

  mkdirSync(cacheRoot, { recursive: true });
  const keyInfo = computeCacheKey({ repoRoot, keyScript: options.keyScript, env, toolchain: options.toolchain });
  const entryDir = join(cacheRoot, keyInfo.key);

  const fastHit = tryRestore(cacheRoot, keyInfo.key, repoRoot);
  if (fastHit !== null) {
    log(`build-cached: cache hit (${keyInfo.key.slice(0, 12)}) — restored ${fastHit.length} path(s)`);
    return { hit: true, key: keyInfo.key, packagesKey: keyInfo.packagesKey, entryDir, restoredPaths: fastHit };
  }

  const cleanups = new Set<() => void>();
  const signalHandlers = new Map<StopSignal, () => void>();
  for (const signal of Object.keys(STOP_SIGNALS) as StopSignal[]) {
    const handler = (): void => {
      for (const cleanup of [...cleanups].reverse()) {
        try {
          cleanup();
        } catch {
          // Best-effort cleanup on signal exit.
        }
      }
      process.exit(STOP_SIGNALS[signal]);
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  try {
    const keyLockDir = join(cacheRoot, '.locks', `${keyInfo.key}.lock`);
    return await withDirLock(keyLockDir, { ...options, cleanups }, async () => {
      const lockedHit = tryRestore(cacheRoot, keyInfo.key, repoRoot);
      if (lockedHit !== null) {
        log(`build-cached: cache hit after wait (${keyInfo.key.slice(0, 12)}) — restored ${lockedHit.length} path(s)`);
        return { hit: true, key: keyInfo.key, packagesKey: keyInfo.packagesKey, entryDir, restoredPaths: lockedHit };
      }

      log(`build-cached: cache miss (${keyInfo.key.slice(0, 12)}) — building packages`);
      const usePerPackage = !options.buildScript && !options.keyScript && existsSync(join(repoRoot, 'packages/rules/package.json'));
      const slot = await takeHeavyRunSlot({ command: 'bash scripts/build.sh --packages-only', env, log });
      cleanups.add(slot.release);
      let builtPaths: string[];
      try {
        if (usePerPackage) {
          runPerPackageBuildCached({ repoRoot, cacheRoot, env, toolchain: keyInfo.toolchain, log });
        } else {
          runPackagesBuild(repoRoot, buildScript, env);
        }
        builtPaths = publishBuild(cacheRoot, repoRoot, keyInfo, cleanups);
      } finally {
        cleanups.delete(slot.release);
        slot.release();
      }
      await pruneCache(cacheRoot, keyInfo.key, maxEntries, { ...options, cleanups });
      return { hit: false, key: keyInfo.key, packagesKey: keyInfo.packagesKey, entryDir, restoredPaths: builtPaths };
    });
  } finally {
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  }
}

function parseRootArg(args: readonly string[]): string | undefined {
  for (const arg of args) {
    if (arg.startsWith('--root=')) return resolve(arg.slice('--root='.length));
    throw new Error(`build-cached: unknown argument "${arg}"`);
  }
  return undefined;
}

if (import.meta.main) {
  const repoRoot = parseRootArg(process.argv.slice(2));
  await runBuildCached({ repoRoot });
}
