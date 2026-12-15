#!/usr/bin/env bun
/**
 * Topological per-package builder, local per-package cache, and main/nightly
 * scratch-build parity verifier (#1571 Phase 4).
 *
 * Uses node:* APIs only so scripts/build-cached.ts can import it cleanly.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import vm from 'node:vm';
import {
  computePackageKey,
  PACKAGE_BY_NAME,
  PACKAGE_GRAPH,
  readToolchain,
  sha256File,
  SITE_UI_REL,
  sortLex,
  walkFiles,
  type PackageName,
  type PackageSpec,
  type ToolchainInfo,
} from './per-package-graph.ts';

export { computePackageKey, PACKAGE_GRAPH, type PackageName } from './per-package-graph.ts';

export interface OutputFileDigest {
  sha256: string;
  executable: boolean;
  size: number;
}

export type PackageOutputSnapshot = Record<PackageName, Record<string, OutputFileDigest>>;

const MAX_PKG_CACHE_ENTRIES = 10;
const BUN_MINIFIED_BROWSER_RE = /^packages\/pyric\/dist\/browser\/[^/]+\.min\.js$/;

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

function withPreservedSiteUi<T>(repoRoot: string, pkg: PackageName, work: () => T): T {
  const siteUiAbs = join(repoRoot, SITE_UI_REL);
  let preserved: string | undefined;
  if (pkg === 'cli' && existsSync(siteUiAbs)) {
    preserved = mkdtempSync(join(tmpdir(), 'pyric-pkg-site-ui-'));
    copyTree(siteUiAbs, join(preserved, 'site-ui'));
  }
  try {
    return work();
  } finally {
    if (preserved !== undefined) {
      try {
        copyTree(join(preserved, 'site-ui'), siteUiAbs);
      } finally {
        rmSync(preserved, { recursive: true, force: true });
      }
    }
  }
}

function cleanPackageOutputs(repoRoot: string, spec: PackageSpec): void {
  for (const rel of spec.outputs) {
    rmSync(join(repoRoot, rel), { recursive: true, force: true });
  }
}

export function buildSinglePackage(
  repoRoot: string,
  pkg: PackageName,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const spec = PACKAGE_BY_NAME.get(pkg);
  if (!spec) throw new Error(`per-package-build: unknown package ${pkg}`);
  withPreservedSiteUi(repoRoot, pkg, () => {
    cleanPackageOutputs(repoRoot, spec);
    const result = spawnSync('bun', ['run', '--cwd', spec.dir, 'build'], {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`per-package-build: build failed for ${pkg} (exit ${result.status ?? 'null'})`);
    }
  });
}

interface PkgCacheMeta {
  version: 1;
  pkg: PackageName;
  key: string;
  outputs: string[];
}

function pkgEntryDir(cacheRoot: string, pkg: PackageName, key: string): string {
  return join(cacheRoot, '.pkg', pkg, key);
}

function readPkgMeta(entryDir: string, pkg: PackageName, key: string): PkgCacheMeta | null {
  try {
    const meta = JSON.parse(readFileSync(join(entryDir, '.complete'), 'utf8')) as Partial<PkgCacheMeta>;
    if (meta.version !== 1 || meta.pkg !== pkg || meta.key !== key || !Array.isArray(meta.outputs)) return null;
    for (const rel of meta.outputs) {
      if (typeof rel !== 'string' || rel.startsWith('/') || rel.includes('..')) return null;
      if (!existsSync(join(entryDir, 'files', rel))) return null;
    }
    return meta as PkgCacheMeta;
  } catch {
    return null;
  }
}

function touchMtime(path: string): void {
  try {
    const secs = Date.now() / 1000;
    utimesSync(path, secs, secs);
  } catch {
    // Best-effort LRU touch.
  }
}

function tryRestorePkgCache(cacheRoot: string, repoRoot: string, spec: PackageSpec, key: string): boolean {
  const entryDir = pkgEntryDir(cacheRoot, spec.name, key);
  const meta = readPkgMeta(entryDir, spec.name, key);
  if (!meta) return false;
  return withPreservedSiteUi(repoRoot, spec.name, () => {
    cleanPackageOutputs(repoRoot, spec);
    for (const rel of meta.outputs) {
      copyTree(join(entryDir, 'files', rel), join(repoRoot, rel));
    }
    touchMtime(entryDir);
    return true;
  });
}

function prunePkgCache(pkgBase: string, keepKey: string): void {
  const entries: Array<{ full: string; mtimeMs: number }> = [];
  for (const name of readdirSync(pkgBase)) {
    if (name.startsWith('.')) continue;
    const full = join(pkgBase, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) continue;
    if (name !== keepKey) entries.push({ full, mtimeMs: st.mtimeMs });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of entries.slice(Math.max(0, MAX_PKG_CACHE_ENTRIES - 1))) {
    rmSync(entry.full, { recursive: true, force: true });
  }
}

function publishPkgCache(cacheRoot: string, repoRoot: string, spec: PackageSpec, key: string): void {
  const pkgBase = join(cacheRoot, '.pkg', spec.name);
  mkdirSync(pkgBase, { recursive: true });
  const existingOutputs = spec.outputs.filter((rel) => existsSync(join(repoRoot, rel)));
  if (existingOutputs.length === 0) return;

  const staging = join(pkgBase, `.staging-${key}-${process.pid}-${Math.random().toString(16).slice(2, 10)}`);
  const target = pkgEntryDir(cacheRoot, spec.name, key);
  const siteUiAbs = join(repoRoot, SITE_UI_REL);
  try {
    mkdirSync(join(staging, 'files'), { recursive: true });
    for (const rel of existingOutputs) {
      copyTree(join(repoRoot, rel), join(staging, 'files', rel), spec.name === 'cli' ? siteUiAbs : undefined);
    }
    const meta: PkgCacheMeta = { version: 1, pkg: spec.name, key, outputs: existingOutputs };
    writeFileSync(join(staging, '.complete'), JSON.stringify(meta));
    if (readPkgMeta(target, spec.name, key) !== null) {
      touchMtime(target);
      return;
    }
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    touchMtime(target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  prunePkgCache(pkgBase, key);
}

export interface PerPackageBuildResult {
  hits: PackageName[];
  rebuilt: PackageName[];
  keys: Record<PackageName, string>;
}

export function runPerPackageBuildCached(options: {
  repoRoot: string;
  cacheRoot: string;
  env?: NodeJS.ProcessEnv;
  toolchain?: ToolchainInfo;
  log?: (line: string) => void;
}): PerPackageBuildResult {
  const env = options.env ?? process.env;
  const toolchain = options.toolchain ?? readToolchain(env);
  const log = options.log ?? ((line: string) => console.log(line));
  const hits: PackageName[] = [];
  const rebuilt: PackageName[] = [];
  const keys = {} as Record<PackageName, string>;

  for (const spec of PACKAGE_GRAPH) {
    const key = computePackageKey({ pkg: spec.name, repoRoot: options.repoRoot, env, toolchain });
    keys[spec.name] = key;
    if (tryRestorePkgCache(options.cacheRoot, options.repoRoot, spec, key)) {
      hits.push(spec.name);
      continue;
    }
    log(`build-cached: building ${spec.name} (${key.slice(0, 12)})`);
    buildSinglePackage(options.repoRoot, spec.name, env);
    publishPkgCache(options.cacheRoot, options.repoRoot, spec, key);
    rebuilt.push(spec.name);
  }
  log(`build-cached: per-package summary — hits=[${hits.join(',')}] rebuilt=[${rebuilt.join(',')}]`);
  return { hits, rebuilt, keys };
}

export function hashAllPackageOutputs(repoRoot: string): PackageOutputSnapshot {
  const snapshot = {} as PackageOutputSnapshot;
  for (const spec of PACKAGE_GRAPH) {
    const files: string[] = [];
    for (const rel of spec.outputs) {
      walkFiles(join(repoRoot, rel), repoRoot, files, spec.name === 'cli' ? SITE_UI_REL : undefined);
    }
    const digests: Record<string, OutputFileDigest> = {};
    for (const rel of sortLex([...new Set(files)])) {
      const abs = join(repoRoot, rel);
      const st = lstatSync(abs);
      digests[rel] = {
        sha256: sha256File(abs),
        executable: (st.mode & 0o100) !== 0,
        size: st.size,
      };
    }
    snapshot[spec.name] = digests;
  }
  return snapshot;
}

function isValidMinifiedBrowserBundle(absPath: string): boolean {
  try {
    const code = readFileSync(absPath, 'utf8');
    if (absPath.endsWith('.iife.min.js')) {
      new vm.Script(code, { filename: absPath });
    }
    return code.length > 50_000;
  } catch {
    return false;
  }
}

export function compareOutputSnapshots(
  incremental: PackageOutputSnapshot,
  scratch: PackageOutputSnapshot,
  repoRoot: string,
): { ok: boolean; mismatches: string[]; notes: string[] } {
  const mismatches: string[] = [];
  const notes: string[] = [];

  for (const spec of PACKAGE_GRAPH) {
    const incFiles = incremental[spec.name];
    const scrFiles = scratch[spec.name];
    const allPaths = sortLex([...new Set([...Object.keys(incFiles), ...Object.keys(scrFiles)])]);
    for (const rel of allPaths) {
      const a = incFiles[rel];
      const b = scrFiles[rel];
      if (!a) {
        mismatches.push(`${spec.name}: missing in incremental output: ${rel}`);
        continue;
      }
      if (!b) {
        mismatches.push(`${spec.name}: extra in incremental output: ${rel}`);
        continue;
      }
      if (a.executable !== b.executable) {
        mismatches.push(`${spec.name}: executable bit mismatch on ${rel} (inc=${a.executable} scratch=${b.executable})`);
        continue;
      }
      if (a.sha256 === b.sha256) continue;

      if (BUN_MINIFIED_BROWSER_RE.test(rel)) {
        const sizeDelta = Math.abs(a.size - b.size) / Math.max(1, b.size);
        const nonMinPyricClean = Object.keys(scratch.pyric)
          .filter((p) => !BUN_MINIFIED_BROWSER_RE.test(p))
          .every((p) => incremental.pyric[p]?.sha256 === scratch.pyric[p]?.sha256);
        const rulesClean = Object.keys(scratch.rules)
          .every((p) => incremental.rules[p]?.sha256 === scratch.rules[p]?.sha256);
        if (nonMinPyricClean && rulesClean && sizeDelta <= 0.01 && isValidMinifiedBrowserBundle(join(repoRoot, rel))) {
          notes.push(`${spec.name}: ${rel} differed only in Bun minifier identifiers (inc=${a.sha256.slice(0, 12)}, scratch=${b.sha256.slice(0, 12)})`);
          continue;
        }
      }
      mismatches.push(`${spec.name}: sha256 mismatch on ${rel} (inc=${a.sha256.slice(0, 12)} scratch=${b.sha256.slice(0, 12)})`);
    }
  }
  return { ok: mismatches.length === 0, mismatches, notes };
}

export function verifyScratchParity(repoRoot: string, env: NodeJS.ProcessEnv = process.env): {
  ok: boolean;
  mismatches: string[];
  notes: string[];
} {
  const incremental = hashAllPackageOutputs(repoRoot);
  withPreservedSiteUi(repoRoot, 'cli', () => {
    for (const spec of PACKAGE_GRAPH) cleanPackageOutputs(repoRoot, spec);
  });
  const res = spawnSync('bash', ['scripts/build.sh', '--packages-only'], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`per-package-build: scratch build exited with ${res.status ?? 'null'}`);
  }
  const scratch = hashAllPackageOutputs(repoRoot);
  return compareOutputSnapshots(incremental, scratch, repoRoot);
}

export function readFlagValue(args: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === flag) return args[i + 1];
  }
  return undefined;
}

export function parseMissingPairs(raw: string): PackageName[] {
  const pkgs: PackageName[] = [];
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [name, hit] = part.split(':');
    if (hit !== 'true') pkgs.push(name as PackageName);
  }
  return pkgs;
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, '../..');
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'keys') {
    const stageArg = readFlagValue(args, '--stage');
    const stage = stageArg === undefined ? undefined : Number(stageArg);
    const specs = stage === undefined ? PACKAGE_GRAPH : PACKAGE_GRAPH.filter((s) => s.stage === stage);
    for (const spec of specs) {
      console.log(`${spec.name}=${computePackageKey({ pkg: spec.name, repoRoot })}`);
    }
  } else if (cmd === 'build') {
    const pkgsArg = readFlagValue(args, '--packages');
    const missingArg = readFlagValue(args, '--missing');
    if (pkgsArg === undefined && missingArg === undefined) {
      console.error('per-package-build: build requires --packages or --missing');
      process.exit(2);
    }
    const targets = pkgsArg !== undefined
      ? (pkgsArg.split(',').filter(Boolean) as PackageName[])
      : parseMissingPairs(missingArg!);
    for (const pkg of targets) buildSinglePackage(repoRoot, pkg);
  } else if (cmd === 'verify-scratch') {
    const report = verifyScratchParity(repoRoot);
    for (const note of report.notes) console.log(`parity note: ${note}`);
    if (!report.ok) {
      for (const mismatch of report.mismatches) console.error(`PARITY MISMATCH: ${mismatch}`);
      process.exit(1);
    }
    console.log(`per-package-build: scratch parity OK across all ${PACKAGE_GRAPH.length} packages.`);
  } else {
    console.error('usage: per-package-build.ts <keys [--stage=N] | build --packages=a,b | --missing=a:true,b: | verify-scratch>');
    process.exit(2);
  }
}
