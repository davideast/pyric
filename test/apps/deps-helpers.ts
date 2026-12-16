/**
 * Store hygiene, optional-dependency validation, cross-entry hardlinking, and
 * solo-app (`workspaces`, lockfile, etc.) store support for `deps.ts` and
 * `dependency-store.ts` (#1514).
 */
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { removeTree } from './cleanup.ts';
import { copyTree } from './copy-tree.ts';
import { touchDependencyStoreEntry } from './dependency-store-evict.ts';
import {
  boundWarmAttempt,
  debugLogTail,
  npmInstall,
  npmOfflineInstallArgs,
  runCommand,
  unresolvedOptionalPackages,
  type CommandResult,
  type TimedResult,
} from './install.ts';

const DRIVER_FILES = new Set(['scenario.ts', 'README.md', 'node_modules', '.pyric']);
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json'] as const;
const MAX_HARDLINKS_PER_INODE = 1000;
const MIN_HARDLINK_BYTES = 1;
const STORE_RECORD = 'store.json';
const WARM_ENTRY_MARKER = '.pyric-warm';
const NPM_LOG_TAIL_LINES = 40;

type LockEntry = Record<string, unknown>;

interface LockfileShape {
  packages?: Record<string, LockEntry>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Matches npm's `os` / `cpu` / `libc` constraint arrays (positive entries allow, `!x` forbids). */
export function matchesPlatformConstraint(constraints: unknown, current: string | undefined): boolean {
  if (!Array.isArray(constraints) || constraints.length === 0) return true;
  if (current === undefined || current.length === 0) return true;
  const rules = constraints.filter((item): item is string => typeof item === 'string');
  if (rules.length === 0) return true;
  const negated = new Set(rules.filter((rule) => rule.startsWith('!')).map((rule) => rule.slice(1)));
  if (negated.has(current)) return false;
  const positive = rules.filter((rule) => !rule.startsWith('!'));
  return positive.length === 0 || positive.includes(current);
}

export function currentLibc(os: string, mapsPath = '/proc/self/maps'): string | undefined {
  if (os !== 'linux') return undefined;
  const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
  if (report?.header?.glibcVersionRuntime) return 'glibc';
  // Older Bun runtimes omit header.glibcVersionRuntime; inspect this process's
  // own dynamic linker mappings rather than scanning /lib (glibc hosts with
  // musl-tools installed carry /lib/ld-musl-* while still running glibc).
  try {
    const maps = readFileSync(mapsPath, 'utf8');
    if (/ld-musl-/.test(maps)) return 'musl';
    if (/libc\.so\.6|ld-linux-/.test(maps)) return 'glibc';
  } catch {
    // Ignore missing /proc/self/maps and fall back to distro marker.
  }
  return existsSync('/etc/alpine-release') ? 'musl' : 'glibc';
}

function parentLockPath(pkgPath: string): string {
  const index = pkgPath.lastIndexOf('/node_modules/');
  return index === -1 ? '' : pkgPath.slice(0, index);
}

function inferredLibcConstraint(pkgPath: string, rawLibc: unknown): unknown {
  if (Array.isArray(rawLibc) && rawLibc.length > 0) return rawLibc;
  // npm 10 (Node 22.15) checks packument `libc` when installing optional
  // prebuilds, skipping mismatched musl/gnu packages without writing `libc`
  // into package-lock.json (npm 11 serializes `libc`). Infer from the standard
  // prebuild suffix when lockfile `libc` is omitted.
  const leaf = pkgPath.slice(pkgPath.lastIndexOf('node_modules/') + 'node_modules/'.length);
  if (/(?:^|[-/])(?:linux)?musl(?:[-/]|eabi|$)/.test(leaf)) return ['musl'];
  if (/(?:^|[-/])(?:linux)?(?:gnu|glibc)(?:[-/]|eabi|$)/.test(leaf)) return ['glibc'];
  return rawLibc;
}

/**
 * Optional packages that failed to resolve, fetch, or build during a warm:
 * either unresolved in `package-lock.json` or resolved for the current
 * platform (`os`/`cpu`/`libc`) with a present parent, yet absent from
 * `node_modules` because npm dropped the failing optional package and still
 * exited 0 (#1514).
 */
export function failedOptionalPackages(projectDir: string, platform: { os: string; arch: string }): string[] {
  const lockPath = join(projectDir, 'package-lock.json');
  if (!existsSync(lockPath)) return [];
  const lockText = readFileSync(lockPath, 'utf8');
  const failed = new Set<string>(unresolvedOptionalPackages(lockText));
  let parsed: LockfileShape;
  try {
    parsed = JSON.parse(lockText) as LockfileShape;
  } catch {
    return [...failed].sort();
  }
  const packages = parsed.packages;
  if (!isRecord(packages)) return [...failed].sort();
  const libc = currentLibc(platform.os);
  for (const [pkgPath, raw] of Object.entries(packages)) {
    if (pkgPath === '' || !pkgPath.includes('node_modules/')) continue;
    if (!isRecord(raw) || raw.link === true || raw.inBundle === true) continue;
    if (raw.optional !== true && raw.devOptional !== true) continue;
    if (typeof raw.version !== 'string' || raw.version.length === 0) continue;
    if (!matchesPlatformConstraint(raw.os, platform.os)) continue;
    if (!matchesPlatformConstraint(raw.cpu, platform.arch)) continue;
    if (!matchesPlatformConstraint(inferredLibcConstraint(pkgPath, raw.libc), libc)) continue;
    const parent = parentLockPath(pkgPath);
    if (parent !== '' && !existsSync(join(projectDir, parent))) continue;
    if (!existsSync(join(projectDir, pkgPath))) failed.add(pkgPath);
  }
  return [...failed].sort();
}

/**
 * Copies relative `file:./...` directories named in `overrides` (such as the
 * chat template's `stubs/empty-native-optional`) from `sourceDir` into
 * `targetDir` so warming resolves local optional stubs offline.
 */
export function copyRelativeOverrideDirs(sourceDir: string, targetDir: string, manifestText: string): void {
  let parsed: { overrides?: unknown };
  try {
    parsed = JSON.parse(manifestText) as { overrides?: unknown };
  } catch {
    return;
  }
  if (!isRecord(parsed.overrides)) return;
  const specs: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') specs.push(value);
    else if (isRecord(value)) Object.values(value).forEach(collect);
  };
  collect(parsed.overrides);
  const srcRoot = resolve(sourceDir);
  for (const spec of specs) {
    if (!spec.startsWith('file:.')) continue;
    const rel = spec.slice('file:'.length);
    const from = resolve(srcRoot, rel);
    const inside = relative(srcRoot, from);
    if (inside.startsWith('..') || !existsSync(from)) continue;
    const to = resolve(targetDir, inside);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function warmOwnerPid(dir: string): number | undefined {
  const marker = join(dir, WARM_ENTRY_MARKER);
  if (!existsSync(marker)) return undefined;
  const lines = readFileSync(marker, 'utf8').trim().split('\n');
  const pid = Number(lines[1]);
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

/**
 * Removes leftover `.warm-*` staging directories in `storeDir` when they have
 * no live owner process (or unconditionally when `force` is true, such as on CI).
 */
export function cleanLeftoverWarmDirs(storeDir: string, options: { force?: boolean } = {}): string[] {
  if (!existsSync(storeDir)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (!entry.name.startsWith('.warm-') || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const full = join(storeDir, entry.name);
    const owner = warmOwnerPid(full);
    if (options.force !== true && owner !== undefined && isPidAlive(owner)) continue;
    rmSync(full, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed.sort();
}

/** Removes store entries whose keys are not in `keepKeys` (and any incomplete entry missing `store.json`). */
export function pruneUnusedStoreEntries(storeDir: string, keepKeys: ReadonlySet<string>): string[] {
  if (!existsSync(storeDir)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const full = join(storeDir, entry.name);
    const isStoreEntry = existsSync(join(full, STORE_RECORD)) || existsSync(join(full, 'package.json'));
    if (!isStoreEntry) continue;
    const complete = existsSync(join(full, STORE_RECORD)) && existsSync(join(full, 'node_modules'));
    if (!complete || !keepKeys.has(entry.name)) {
      rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    }
  }
  return removed.sort();
}

export interface HardlinkStats {
  linkedFiles: number;
  savedBytes: number;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Hardlinks identical regular files across all active entries' `node_modules/`
 * in `storeDir`, shrinking Actions cache archives (#1514). Only `node_modules/`
 * is touched; symlinks and metadata files (`store.json`, `package-lock.json`)
 * are left independent.
 */
export function hardlinkStoreEntries(storeDir: string): HardlinkStats {
  if (!existsSync(storeDir)) return { linkedFiles: 0, savedBytes: 0 };
  interface FileInfo { path: string; size: number; ino: number; dev: number; nlink: number }
  const bySize = new Map<number, FileInfo[]>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) { walk(full); continue; }
      if (!st.isFile() || st.size < MIN_HARDLINK_BYTES) continue;
      const list = bySize.get(st.size) ?? [];
      list.push({ path: full, size: st.size, ino: st.ino, dev: st.dev, nlink: st.nlink });
      bySize.set(st.size, list);
    }
  };
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const modulesDir = join(storeDir, entry.name, 'node_modules');
    if (existsSync(modulesDir)) walk(modulesDir);
  }
  let linkedFiles = 0;
  let savedBytes = 0;
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    const canonicalByDigest = new Map<string, FileInfo>();
    for (const file of group) {
      const key = `${file.dev}:${sha256File(file.path)}`;
      const canonical = canonicalByDigest.get(key);
      if (canonical === undefined || canonical.nlink >= MAX_HARDLINKS_PER_INODE) {
        canonicalByDigest.set(key, file);
        continue;
      }
      if (file.ino === canonical.ino) continue;
      const tempLink = join(dirname(file.path), `.pyric-link-${process.pid}-${linkedFiles}`);
      try {
        linkSync(canonical.path, tempLink);
        renameSync(tempLink, file.path);
        canonical.nlink += 1;
        linkedFiles += 1;
        savedBytes += file.size;
      } catch {
        rmSync(tempLink, { force: true });
      }
    }
  }
  return { linkedFiles, savedBytes };
}

/** Collects install-relevant files for a solo app (`workspaces`, lockfile, etc.) in deterministic order. */
export function soloInstallFiles(projectDir: string): Array<{ path: string; content: string }> {
  const rootManifestPath = join(projectDir, 'package.json');
  const rootManifest = readFileSync(rootManifestPath, 'utf8');
  const files: Array<{ path: string; content: string }> = [{ path: 'package.json', content: rootManifest }];
  const optional = ['.npmrc', 'binding.gyp', ...LOCKFILES];
  for (const name of optional) {
    const full = join(projectDir, name);
    if (existsSync(full)) files.push({ path: name, content: readFileSync(full, 'utf8') });
  }
  const parsed = JSON.parse(rootManifest) as { workspaces?: unknown };
  const workspaces = Array.isArray(parsed.workspaces) ? parsed.workspaces.filter((w): w is string => typeof w === 'string') : [];
  for (const pattern of workspaces.sort()) {
    const candidate = join(projectDir, pattern, 'package.json');
    if (existsSync(candidate)) {
      files.push({ path: relative(projectDir, candidate), content: readFileSync(candidate, 'utf8') });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function soloStoreKey(
  projectDir: string,
  format: number,
  platform: { nodeMajor: string; npm: string; os: string; arch: string },
  pyricNames: ReadonlySet<string>,
): string {
  const files = soloInstallFiles(projectDir).map(({ path, content }) => {
    if (!path.endsWith('package.json')) return { path, content };
    const manifest = JSON.parse(content) as Record<string, unknown>;
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides']) {
      const value = manifest[field];
      if (!isRecord(value)) continue;
      manifest[field] = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, pyricNames.has(k) ? '<pyric tarball>' : v]),
      );
    }
    return { path, content: JSON.stringify(manifest) };
  });
  return createHash('sha256').update(JSON.stringify({ kind: 'solo', format, platform, files })).digest('hex').slice(0, 24);
}

export interface SoloProvideOptions {
  dir: string;
  format: number;
  offline: boolean;
  platform: { nodeMajor: string; npm: string; os: string; arch: string };
  pyricNames: ReadonlySet<string>;
  npmCache: string;
  runNpm: (args: string[], options: { cwd: string; timeoutMs: number }) => Promise<TimedResult>;
  before?: string | (() => string);
  networkRetryDelayMs?: number;
  warmAttemptMs: number;
  warmOnly?: boolean;
  report: (line: string) => void;
}

/**
 * Provides a solo app's `node_modules` from the dependency store (warming on
 * miss when online, failing fast on miss when `offline` is true). Preserves
 * workspace symlinks verbatim via `copyTree`.
 */
export async function provideSoloProject(projectDir: string, app: string | undefined, opts: SoloProvideOptions): Promise<CommandResult> {
  const key = soloStoreKey(projectDir, opts.format, opts.platform, opts.pyricNames);
  const entry = join(opts.dir, key);
  if (!existsSync(entry)) {
    if (opts.offline) {
      const forApp = app ? ` for ${app}` : '';
      return {
        code: 1,
        output: `[runner] the dependency store has no entry ${key}${forApp} in ${opts.dir}, and PYRIC_APPS_OFFLINE=1 installs nothing from the registry. Run without PYRIC_APPS_OFFLINE once to warm it.\n`,
      };
    }
    mkdirSync(opts.dir, { recursive: true });
    const building = mkdtempSync(join(opts.dir, `.warm-${key}-`));
    try {
      writeFileSync(join(building, WARM_ENTRY_MARKER), `${key}\n${process.pid}\n`);
      for (const file of readdirSync(projectDir)) {
        if (DRIVER_FILES.has(file)) continue;
        cpSync(join(projectDir, file), join(building, file), { recursive: true });
      }
      const logsDir = join(building, '.npm-logs');
      const before = typeof opts.before === 'function' ? opts.before() : opts.before;
      const runBounded = boundWarmAttempt(opts.runNpm, building, opts.warmAttemptMs);
      const result = await npmInstall(
        opts.npmCache,
        runBounded,
        logsDir,
        { cwd: building, before, networkRetryDelayMs: opts.networkRetryDelayMs, report: opts.report },
      );
      const tail = result.timedOut ? debugLogTail(logsDir, NPM_LOG_TAIL_LINES) : '';
      rmSync(logsDir, { recursive: true, force: true });
      if (result.code !== 0) return { code: result.code ?? 1, output: `${result.output}${tail}` };
      const failedOpts = failedOptionalPackages(building, opts.platform);
      if (failedOpts.length > 0) {
        return { code: 1, output: `${result.output}[runner] optional dependencies failed during warm: ${failedOpts.join(', ')}\n` };
      }
      writeFileSync(join(building, STORE_RECORD), `${JSON.stringify({ format: opts.format, key, kind: 'solo', warmedAt: new Date().toISOString(), optionalChecked: true }, null, 2)}\n`);
      try {
        renameSync(building, entry);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!((code === 'ENOTEMPTY' || code === 'EEXIST') && existsSync(entry))) throw err;
      }
    } finally {
      if (existsSync(building)) await removeTree(building);
    }
  } else {
    touchDependencyStoreEntry(entry);
  }
  if (opts.warmOnly) return { code: 0, output: `[runner] solo store entry ${key} ready\n` };
  await copyTree(join(entry, 'node_modules'), join(projectDir, 'node_modules'), { report: opts.report });
  const lock = join(entry, 'package-lock.json');
  if (existsSync(lock)) cpSync(lock, join(projectDir, 'package-lock.json'));
  const hasPyricDep = soloInstallFiles(projectDir).some(({ path, content }) => {
    if (!path.endsWith('package.json')) return false;
    const m = JSON.parse(content) as Record<string, unknown>;
    return ['dependencies', 'devDependencies'].some((f) => isRecord(m[f]) && Object.keys(m[f] as object).some((k) => opts.pyricNames.has(k)));
  });
  if (!hasPyricDep) return { code: 0, output: `[runner] solo project from store entry ${key}\n` };
  const cache = mkdtempSync(join(tmpdir(), 'pyric-solo-offline-'));
  try {
    const args = npmOfflineInstallArgs(cache, 'http://127.0.0.1:9/');
    const res = await opts.runNpm(args, { cwd: projectDir, timeoutMs: 60_000 });
    return { code: res.code ?? 1, output: res.output };
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}
