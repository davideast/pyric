/**
 * Per-package build dependency graph and content-key hashing (#1571 Phase 4).
 *
 * Uses node:* APIs only so scripts/build-cached.ts can import it cleanly.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export type PackageName =
  | 'rules'
  | 'create-pyric'
  | 'pyric'
  | 'pyric-admin'
  | 'ui'
  | 'cli'
  | 'live'
  | 'studio';

export interface PackageDep {
  pkg: PackageName;
  /** 'types' hashes package.json + dist/**\/*.d.ts (early cutoff); 'full' hashes package.json + all dist/**. */
  mode: 'types' | 'full';
}

export interface PackageSpec {
  name: PackageName;
  stage: 0 | 1 | 2 | 3 | 4;
  dir: string;
  deps: readonly PackageDep[];
  outputs: readonly string[];
  extraInputDirs?: readonly string[];
  includesTestLineAnchors?: boolean;
}

export interface ToolchainInfo {
  bunVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

const SCHEMA_VERSION = 'v1';
export const SITE_UI_REL = 'packages/cli/dist/serve/site-ui';
const SHARED_BUILD_INPUTS = [
  'scripts/build.sh',
  'bun.lock',
  'scripts/ci/per-package-graph.ts',
  'scripts/ci/per-package-build.ts',
] as const;

export const CLI_GENERATED_OUTPUTS: readonly string[] = [
  'packages/cli/src/assurance/.generated',
  'packages/cli/src/conformance/.generated',
  'packages/cli/src/cli/service-commands.generated.ts',
  'packages/cli/src/bridge/tool-families.generated.ts',
  'packages/cli/src/bridge/surface/manifest.generated.ts',
  'packages/cli/src/bridge/surface/manifest.sandbox.generated.ts',
  'packages/cli/src/bridge/surface/descriptions.generated.ts',
];

export const PACKAGE_GRAPH: readonly PackageSpec[] = [
  { name: 'rules', stage: 0, dir: 'packages/rules', deps: [], outputs: ['packages/rules/dist'] },
  { name: 'create-pyric', stage: 0, dir: 'packages/create-pyric', deps: [], outputs: ['packages/create-pyric/dist'] },
  {
    name: 'pyric',
    stage: 1,
    dir: 'packages/pyric',
    deps: [{ pkg: 'rules', mode: 'full' }],
    outputs: ['packages/pyric/dist'],
  },
  {
    name: 'pyric-admin',
    stage: 2,
    dir: 'packages/pyric-admin',
    deps: [{ pkg: 'rules', mode: 'types' }, { pkg: 'pyric', mode: 'types' }],
    outputs: ['packages/pyric-admin/dist'],
  },
  {
    name: 'ui',
    stage: 3,
    dir: 'packages/ui',
    deps: [{ pkg: 'rules', mode: 'types' }, { pkg: 'pyric', mode: 'types' }, { pkg: 'pyric-admin', mode: 'types' }],
    outputs: ['packages/ui/dist'],
  },
  {
    name: 'cli',
    stage: 3,
    dir: 'packages/cli',
    deps: [
      { pkg: 'rules', mode: 'types' },
      { pkg: 'pyric', mode: 'types' },
      { pkg: 'pyric-admin', mode: 'types' },
      { pkg: 'create-pyric', mode: 'types' },
    ],
    outputs: ['packages/cli/dist', ...CLI_GENERATED_OUTPUTS],
    extraInputDirs: ['packages/conformance'],
    includesTestLineAnchors: true,
  },
  {
    name: 'live',
    stage: 4,
    dir: 'packages/live',
    deps: [
      { pkg: 'rules', mode: 'types' },
      { pkg: 'pyric', mode: 'types' },
      { pkg: 'pyric-admin', mode: 'types' },
      { pkg: 'create-pyric', mode: 'types' },
      { pkg: 'cli', mode: 'types' },
    ],
    outputs: ['packages/live/dist'],
  },
  {
    name: 'studio',
    stage: 4,
    dir: 'packages/studio',
    deps: [
      { pkg: 'rules', mode: 'types' },
      { pkg: 'pyric', mode: 'types' },
      { pkg: 'pyric-admin', mode: 'types' },
      { pkg: 'create-pyric', mode: 'types' },
      { pkg: 'cli', mode: 'types' },
      { pkg: 'ui', mode: 'types' },
    ],
    outputs: ['packages/studio/dist'],
  },
];

export const PACKAGE_BY_NAME = new Map<PackageName, PackageSpec>(PACKAGE_GRAPH.map((spec) => [spec.name, spec]));

export function sortLex(paths: string[]): string[] {
  return paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function toPosix(rel: string): string {
  return rel.replaceAll('\\', '/');
}

export function sha256File(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

function isExcludedOwnInput(relPath: string): boolean {
  if (/^packages\/[^/]+\/(?:test|dist)\//.test(relPath)) return true;
  if (CLI_GENERATED_OUTPUTS.some((out) => relPath === out || relPath.startsWith(`${out}/`))) return true;
  return false;
}

export function walkFiles(absDir: string, repoRoot: string, out: string[], skipRel?: string): void {
  if (!existsSync(absDir)) return;
  const st = lstatSync(absDir);
  if (!st.isDirectory()) {
    const rel = toPosix(relative(repoRoot, absDir));
    if (skipRel && (rel === skipRel || rel.startsWith(`${skipRel}/`))) return;
    out.push(rel);
    return;
  }
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const childAbs = join(absDir, entry.name);
    const childRel = toPosix(relative(repoRoot, childAbs));
    if (skipRel && (childRel === skipRel || childRel.startsWith(`${skipRel}/`))) continue;
    if (entry.isDirectory()) {
      walkFiles(childAbs, repoRoot, out, skipRel);
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
}

function listTrackedAndUntracked(repoRoot: string, pathspecs: readonly string[]): string[] {
  if (existsSync(join(repoRoot, '.git'))) {
    const raw = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecs],
      { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    return sortLex(raw.split('\0').filter((p) => p.length > 0 && !isExcludedOwnInput(p)));
  }
  const files: string[] = [];
  for (const spec of pathspecs) {
    walkFiles(join(repoRoot, spec), repoRoot, files);
  }
  return sortLex([...new Set(files)].filter((p) => !isExcludedOwnInput(p)));
}

export function readToolchain(env: NodeJS.ProcessEnv = process.env): ToolchainInfo {
  const bunVersion = execFileSync('bun', ['--version'], { env, encoding: 'utf8' }).trim();
  const nodeVersion = execFileSync('node', ['--version'], { env, encoding: 'utf8' }).trim();
  return { bunVersion, nodeVersion, platform: process.platform, arch: process.arch };
}

function readTestLineAnchors(repoRoot: string, env: NodeJS.ProcessEnv): string {
  const out = execFileSync('bun', ['packages/conformance/src/test-line-anchors.ts'], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (out.trim() === '') {
    throw new Error('per-package-build: packages/conformance/src/test-line-anchors.ts listed no cited test lines');
  }
  return createHash('sha256').update(out).digest('hex');
}

function isDeclarationFile(relPath: string): boolean {
  return /\.(?:d\.ts|d\.mts|d\.cts)$/.test(relPath);
}

function hashDependency(hash: ReturnType<typeof createHash>, repoRoot: string, dep: PackageDep): void {
  const pkgRoot = `packages/${dep.pkg}`;
  const manifestRel = `${pkgRoot}/package.json`;
  const manifestAbs = join(repoRoot, manifestRel);
  if (!existsSync(manifestAbs)) {
    throw new Error(`per-package-build: missing dependency manifest ${manifestRel}`);
  }
  hash.update(`DEP\0${dep.pkg}\0${dep.mode}\0${manifestRel}\0${sha256File(manifestAbs)}\n`);

  const distRel = `${pkgRoot}/dist`;
  const distAbs = join(repoRoot, distRel);
  if (!existsSync(distAbs)) {
    throw new Error(`per-package-build: missing dependency dist ${distRel}`);
  }
  const files: string[] = [];
  walkFiles(distAbs, repoRoot, files, dep.pkg === 'cli' ? SITE_UI_REL : undefined);
  const selected = sortLex(dep.mode === 'types' ? files.filter(isDeclarationFile) : files);
  if (selected.length === 0) {
    throw new Error(`per-package-build: dependency ${dep.pkg} produced no ${dep.mode} files in ${distRel}`);
  }
  for (const rel of selected) {
    hash.update(`DEPF\0${rel}\0${sha256File(join(repoRoot, rel))}\n`);
  }
}

export function computePackageKey(options: {
  pkg: PackageName;
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  toolchain?: ToolchainInfo;
}): string {
  const spec = PACKAGE_BY_NAME.get(options.pkg);
  if (!spec) throw new Error(`per-package-build: unknown package ${options.pkg}`);
  const env = options.env ?? process.env;
  const toolchain = options.toolchain ?? readToolchain(env);
  const hash = createHash('sha256');
  hash.update(`SCHEMA\0${SCHEMA_VERSION}\0PKG\0${spec.name}\n`);
  hash.update(`TOOLCHAIN\0${JSON.stringify(toolchain)}\n`);

  const inputSpecs = [spec.dir, ...(spec.extraInputDirs ?? []), ...SHARED_BUILD_INPUTS];
  const ownFiles = listTrackedAndUntracked(options.repoRoot, inputSpecs);
  for (const rel of ownFiles) {
    const abs = join(options.repoRoot, rel);
    if (existsSync(abs)) {
      hash.update(`F\0${rel}\0${sha256File(abs)}\n`);
    } else {
      hash.update(`D\0${rel}\n`);
    }
  }
  if (spec.includesTestLineAnchors) {
    hash.update(`ANCHORS\0${readTestLineAnchors(options.repoRoot, env)}\n`);
  }
  for (const dep of spec.deps) {
    hashDependency(hash, options.repoRoot, dep);
  }
  return hash.digest('hex');
}
