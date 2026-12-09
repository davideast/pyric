/**
 * Safe staging directory allocation and deletion for the Kotlin/Android Maven
 * publisher script.
 *
 * Enforces both:
 *   1. Allowlisted parent location strictly inside `~/.cache/pyric-kt-maven`
 *      verified via `realpathSync` and non-symlink `lstatSync` (never `/`,
 *      `/tmp`, `tmpdir()`, `/var/tmp`, `/run`, `/dev/shm`, `XDG_RUNTIME_DIR`,
 *      or `$HOME`).
 *   2. Regular, non-symlink ownership marker file (`.pyric-kt-maven-owner`)
 *      inside the target directory before invoking `rmSync`.
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MAVEN_OWNER_MARKER = '.pyric-kt-maven-owner';
export const MAVEN_STAGING_CACHE_DIR = 'pyric-kt-maven';

const POSIX_SHARED_TEMP_DIRS = [
  '/tmp',
  '/var/tmp',
  '/private/tmp',
  '/private/var/tmp',
  '/run',
  '/dev/shm',
];

function resolveExistingRealPath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isFilesystemRoot(targetPath: string): boolean {
  return dirname(targetPath) === targetPath;
}

function addProtectedPath(paths: Set<string>, targetPath: string): void {
  const resolved = resolve(targetPath);
  paths.add(resolved);
  const real = resolveExistingRealPath(resolved);
  if (real !== null) {
    paths.add(real);
  }
}

function isEqualOrInsideDir(parentDir: string, candidatePath: string): boolean {
  let parentBase = resolve(parentDir);
  const parentReal = resolveExistingRealPath(parentBase);
  if (parentReal !== null) {
    parentBase = parentReal;
  }
  const rel = relative(parentBase, candidatePath);
  return rel === '' || (rel.startsWith('..') === false && isAbsolute(rel) === false);
}

function isRealDirectory(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath, { throwIfNoEntry: false });
    return st !== undefined && st.isSymbolicLink() === false && st.isDirectory();
  } catch {
    return false;
  }
}

function isRegularFile(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath, { throwIfNoEntry: false });
    return st !== undefined && st.isSymbolicLink() === false && st.isFile();
  } catch {
    return false;
  }
}

function buildBlockedDeletionPaths(home: string): Set<string> {
  const blocked = new Set<string>();
  addProtectedPath(blocked, tmpdir());
  addProtectedPath(blocked, home);
  addProtectedPath(blocked, dirname(resolve(home)));
  addProtectedPath(blocked, join(home, '.cache'));
  addProtectedPath(blocked, join(home, '.pyric'));
  const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
  if (xdgRuntimeDir !== undefined && xdgRuntimeDir.trim() !== '') {
    addProtectedPath(blocked, xdgRuntimeDir);
  }
  if (process.platform !== 'win32') {
    for (const sharedTempDir of POSIX_SHARED_TEMP_DIRS) {
      addProtectedPath(blocked, sharedTempDir);
    }
    if (typeof process.getuid === 'function') {
      addProtectedPath(blocked, `/run/user/${String(process.getuid())}`);
    }
  }
  return blocked;
}

export function resolveMavenStagingParent(home: string = homedir()): string {
  return resolve(join(home, '.cache', MAVEN_STAGING_CACHE_DIR));
}

export function isAllowlistedMavenStagingChild(
  dir: string,
  home: string = homedir(),
): boolean {
  if (dir.trim() === '') {
    return false;
  }
  const resolvedDir = resolve(dir);
  if (isFilesystemRoot(resolvedDir) || isRealDirectory(resolvedDir) === false) {
    return false;
  }
  const realDir = resolveExistingRealPath(resolvedDir);
  if (realDir === null || isFilesystemRoot(realDir)) {
    return false;
  }
  const blocked = buildBlockedDeletionPaths(home);
  if (blocked.has(resolvedDir) || blocked.has(realDir) || isEqualOrInsideDir(tmpdir(), realDir)) {
    return false;
  }

  const parentDir = resolveMavenStagingParent(home);
  if (isRealDirectory(parentDir) === false) {
    return false;
  }
  const realParent = resolveExistingRealPath(parentDir);
  if (realParent === null || blocked.has(realParent) || isEqualOrInsideDir(tmpdir(), realParent)) {
    return false;
  }

  const cacheDir = resolve(join(home, '.cache'));
  const realCacheDir = resolveExistingRealPath(cacheDir);
  if (realCacheDir === null) {
    return false;
  }
  const parentRelFromCache = relative(realCacheDir, realParent);
  const isPyricCacheSubdir =
    parentRelFromCache === MAVEN_STAGING_CACHE_DIR &&
    parentRelFromCache.startsWith('pyric-') &&
    parentRelFromCache.includes(sep) === false;
  if (!isPyricCacheSubdir) {
    return false;
  }

  const relChild = relative(realParent, realDir);
  if (relChild === '' || relChild.startsWith('..') || isAbsolute(relChild)) {
    return false;
  }
  return relChild.includes(sep) === false;
}

export function createMavenStagingDir(prefix = 'run-', home: string = homedir()): string {
  const parent = resolveMavenStagingParent(home);
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, prefix));
  writeFileSync(join(dir, MAVEN_OWNER_MARKER), `${String(process.pid)}\n`, 'utf8');
  return dir;
}

export function removeMavenStagingDir(dir: string, home: string = homedir()): boolean {
  if (isAllowlistedMavenStagingChild(dir, home) === false) {
    return false;
  }
  if (isRegularFile(join(dir, MAVEN_OWNER_MARKER)) === false) {
    return false;
  }
  rmSync(dir, { recursive: true, force: true });
  return true;
}
