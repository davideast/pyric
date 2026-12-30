/**
 * Workspace manifest and module import graph selector for CI proof planning (#1571 Phase 5).
 *
 * Replaces hand-maintained directory regex lists in scripts/ci/plan.ts with a
 * static/dynamic import graph rooted at each gate and published runtime entry.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { ChangedPath } from './check-set.ts';

export interface WorkspacePackage {
  name: string;
  relDir: string;
  private: boolean;
  entrySources: string[];
  manifestPath: string;
}

export interface WorkspaceGraph {
  repoRoot: string;
  packages: readonly WorkspacePackage[];
  files: ReadonlySet<string>;
  adj: ReadonlyMap<string, readonly string[]>;
  dirFiles: ReadonlyMap<string, readonly string[]>;
}

const DEFAULT_REPO_ROOT = resolve(import.meta.dir, '../..');
const TRANSPILER = new Bun.Transpiler({ loader: 'tsx' });
const GRAPH_CACHE = new Map<string, WorkspaceGraph>();
const DYNAMIC_IMPORT_RE = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const WORKER_SPAWN_EDGES: Readonly<Record<string, readonly string[]>> = {
  'packages/cli/src/serve/server.ts': ['packages/cli/src/serve/worker/entry.ts'],
  'packages/cli/src/serve/hosted/runtime.ts': ['packages/cli/src/serve/worker/entry.ts'],
  'packages/pyric/src/rules/internal/index.ts': ['packages/pyric/src/rules/index.ts'],
};

const INFRA_FAIL_CLOSED_FILES = new Set([
  'package.json',
  'bun.lock',
  'scripts/build.sh',
  'scripts/pack-packages.sh',
  'scripts/lib/rewrite-workspace-deps.mjs',
]);

const INFRA_FAIL_CLOSED_PREFIXES = [
  '.github/workflows/',
  '.github/actions/restore-dist/',
  'scripts/ci/',
  'scripts/fixtures/',
] as const;

const RTDB_GATE_DIR = 'packages/cli/test/serve/rtdb-differential';
const FIRESTORE_GATE_DIR = 'packages/cli/test/serve/firestore-differential';
const AUTH_GATE_DIR = 'packages/cli/test/serve/auth-differential';
const STORAGE_GATE_DIR = 'packages/cli/test/serve/storage-differential';
const POLICY_ORACLE_DIR = 'experiments/policy-oracle';
const POLICY_ORACLE_OWNED_DIRS = [
  POLICY_ORACLE_DIR,
  'packages/rules/src/modules/stdlib',
  'packages/rules/scripts',
] as const;

const RTDB_SIBLING_PRUNE = (path: string): boolean =>
  /^packages\/pyric\/src\/(firestore|storage|messaging|ai|app-check|analytics|performance|remote-config|crashlytics|functions)\//.test(path)
  || /^packages\/cli\/src\/serve\/(storage|firestore)-/.test(path);

const FIRESTORE_SIBLING_PRUNE = (path: string): boolean =>
  /^packages\/pyric\/src\/(database|storage|messaging|ai|app-check|analytics|performance|remote-config|crashlytics|functions)\//.test(path)
  || /^packages\/cli\/src\/serve\/(storage|database)-/.test(path);

const AUTH_SIBLING_PRUNE = (path: string): boolean =>
  /^packages\/pyric\/src\/(database|firestore|storage|messaging|ai|app-check|analytics|performance|remote-config|crashlytics|functions)\//.test(path)
  || /^packages\/cli\/src\/serve\/(storage|database|firestore)-/.test(path);

const STORAGE_SIBLING_PRUNE = (path: string): boolean =>
  /^packages\/pyric\/src\/(database|firestore|messaging|ai|app-check|analytics|performance|remote-config|crashlytics|functions)\//.test(path)
  || /^packages\/cli\/src\/serve\/(database|firestore)-/.test(path);

const VERIFY_BOUNDARY_PATHS = [
  /^packages\/cli\/src\/verify\//,
  /^packages\/cli\/src\/bridge\/surface\/(fixture|seed-apply)\.ts$/,
  /^packages\/cli\/src\/bridge\/surface\/methods\/sandbox\/(reset|restore|saveCapture|openCapture|exportFixture|seedFromFixture)\.ts$/,
];

const VERIFY_CAPTURE_SERVE_PATHS = [
  /^packages\/cli\/src\/serve\/(session-capture-fixture|capture-store|state-capture-route|storage-rules-install|database-instance-rules-host)\.ts$/,
  /^packages\/cli\/src\/serve\/hosted\/(capture-preservation|runtime)\.ts$/,
  /^packages\/cli\/src\/serve\/worker\/(serve-init|worker-boot|entry)\.ts$/,
  /^packages\/cli\/src\/serve\/worker\/host\/rules\.ts$/,
  /^packages\/cli\/src\/serve\/entries\/runtime\.ts$/,
];

interface RawManifest {
  name?: string;
  private?: boolean;
  bin?: string | Record<string, string>;
  exports?: Record<string, unknown>;
}

function collectDistTargets(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value as Record<string, unknown>)) {
    collectDistTargets(child, out);
  }
}

function distToSourceCandidates(relDir: string, distRel: string): string[] {
  const normalized = distRel.replace(/^\.\//, '');
  if (!normalized.startsWith('dist/') || !normalized.endsWith('.js')) return [];
  const stem = `${relDir}/src/${normalized.slice('dist/'.length).replace(/\.js$/, '')}`;
  return [`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}.mjs`];
}

function listGraphSourceFiles(repoRoot: string): Set<string> {
  const roots = ['packages/', 'scripts/lib/', 'test/apps/'];
  const paths: string[] = [];
  if (existsSync(join(repoRoot, '.git'))) {
    const raw = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...roots],
      { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    for (const p of raw.split('\0')) {
      if (p) paths.push(p);
    }
  } else {
    const walk = (abs: string) => {
      if (!existsSync(abs)) return;
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        const next = join(abs, entry.name);
        if (entry.isDirectory()) walk(next);
        else if (entry.isFile()) paths.push(relative(repoRoot, next).replaceAll('\\', '/'));
      }
    };
    for (const r of roots) walk(join(repoRoot, r));
  }

  const files = new Set<string>();
  for (const p of paths) {
    if (!/\.[cm]?[jt]sx?$/.test(p)) continue;
    if (p.includes('/dist/') || p.includes('/node_modules/')) continue;
    if (p.startsWith('packages/playground/') || p.startsWith('packages/site-docs/')) continue;
    if (/^packages\/conformance\/(?:observations|baselines|rules-corpus|probes|assurance-node-counts)\//.test(p)) continue;
    if (
      /^packages\/[^/]+\/test\//.test(p)
      && !p.startsWith(`${RTDB_GATE_DIR}/`)
      && !p.startsWith(`${FIRESTORE_GATE_DIR}/`)
      && !p.startsWith(`${AUTH_GATE_DIR}/`)
      && !p.startsWith(`${STORAGE_GATE_DIR}/`)
    ) {
      continue;
    }
    files.add(p);
  }
  return files;
}

export function readWorkspacePackages(repoRoot: string, files: ReadonlySet<string>): WorkspacePackage[] {
  const packagesDir = join(repoRoot, 'packages');
  if (!existsSync(packagesDir)) return [];
  const packages: WorkspacePackage[] = [];
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const relDir = `packages/${entry.name}`;
    const manifestPath = `${relDir}/package.json`;
    const abs = join(repoRoot, manifestPath);
    if (!existsSync(abs)) continue;
    const raw = JSON.parse(readFileSync(abs, 'utf8')) as RawManifest;
    if (typeof raw.name !== 'string') continue;
    const targets: string[] = [];
    if (raw.exports) collectDistTargets(raw.exports, targets);
    if (raw.bin) collectDistTargets(raw.bin, targets);
    const entrySources = new Set<string>();
    for (const target of targets) {
      const hit = distToSourceCandidates(relDir, target).find((c) => files.has(c));
      if (hit) entrySources.add(hit);
    }
    packages.push({
      name: raw.name,
      relDir,
      private: raw.private === true,
      entrySources: [...entrySources].sort(),
      manifestPath,
    });
  }
  return packages.sort((a, b) => b.name.length - a.name.length);
}

function importTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.import === 'string') return obj.import;
  if (obj.node) {
    const nodeTarget = importTarget(obj.node);
    if (nodeTarget) return nodeTarget;
  }
  return importTarget(obj.default);
}

export function buildWorkspaceGraph(repoRoot: string = DEFAULT_REPO_ROOT): WorkspaceGraph {
  const cached = GRAPH_CACHE.get(repoRoot);
  if (cached) return cached;

  const files = listGraphSourceFiles(repoRoot);
  const packages = readWorkspacePackages(repoRoot, files);
  const manifestByName = new Map<string, RawManifest>();
  for (const pkg of packages) {
    manifestByName.set(pkg.name, JSON.parse(readFileSync(join(repoRoot, pkg.manifestPath), 'utf8')) as RawManifest);
  }

  const specCache = new Map<string, string | null>();
  const resolveWorkspaceSpec = (spec: string): string | null => {
    if (specCache.has(spec)) return specCache.get(spec)!;
    let resolved: string | null = null;
    const pkg = packages.find((p) => spec === p.name || spec.startsWith(`${p.name}/`));
    if (pkg) {
      const subpath = spec === pkg.name ? '.' : `.${spec.slice(pkg.name.length)}`;
      const raw = manifestByName.get(pkg.name);
      const target = importTarget(raw?.exports?.[subpath]);
      if (target) {
        resolved = distToSourceCandidates(pkg.relDir, target).find((c) => files.has(c)) ?? null;
      }
    }
    specCache.set(spec, resolved);
    return resolved;
  };

  const resolveImport = (fromRel: string, spec: string): string | null => {
    if (spec.startsWith('node:') || spec.startsWith('bun')) return null;
    if (spec.startsWith('.')) {
      const base = relative(repoRoot, resolve(repoRoot, dirname(fromRel), spec)).replaceAll('\\', '/');
      const stripped = base.replace(/\.[cm]?js$/, '');
      const candidates = [
        base,
        `${stripped}.ts`,
        `${stripped}.tsx`,
        `${stripped}.mts`,
        `${stripped}.js`,
        `${stripped}.mjs`,
        `${stripped}/index.ts`,
        `${stripped}/index.tsx`,
        `${stripped}/index.js`,
      ];
      return candidates.find((c) => files.has(c)) ?? null;
    }
    return resolveWorkspaceSpec(spec);
  };

  const adj = new Map<string, string[]>();
  const dirFiles = new Map<string, string[]>();
  for (const file of files) {
    const dir = dirname(file);
    const list = dirFiles.get(dir) ?? [];
    list.push(file);
    dirFiles.set(dir, list);

    const abs = join(repoRoot, file);
    if (!existsSync(abs)) continue;
    const code = readFileSync(abs, 'utf8');
    const deps = new Set<string>();
    try {
      for (const imp of TRANSPILER.scanImports(code)) {
        const target = resolveImport(file, imp.path);
        if (target) deps.add(target);
      }
    } catch {
      // Non-parseable fixture/template files still participate via sibling dir placement.
    }
    for (const match of code.matchAll(DYNAMIC_IMPORT_RE)) {
      const target = resolveImport(file, match[1]!);
      if (target) deps.add(target);
    }
    for (const extra of WORKER_SPAWN_EDGES[file] ?? []) {
      if (files.has(extra)) deps.add(extra);
    }
    adj.set(file, [...deps]);
  }

  const graph: WorkspaceGraph = { repoRoot, packages, files, adj, dirFiles };
  GRAPH_CACHE.set(repoRoot, graph);
  return graph;
}

export function forwardClosure(
  graph: WorkspaceGraph,
  roots: readonly string[],
  prune?: (path: string) => boolean,
): Set<string> {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (seen.has(current) || prune?.(current)) continue;
    seen.add(current);
    for (const next of graph.adj.get(current) ?? []) {
      if (!seen.has(next) && !prune?.(next)) queue.push(next);
    }
  }
  return seen;
}

function isInfraFailClosed(path: string): boolean {
  return INFRA_FAIL_CLOSED_FILES.has(path)
    || INFRA_FAIL_CLOSED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function touchedPaths(paths: readonly ChangedPath[]): string[] {
  return paths.flatMap(({ path, previousPath }) => (previousPath === undefined ? [path] : [path, previousPath]));
}

function pathHitsClosure(
  graph: WorkspaceGraph,
  closure: ReadonlySet<string>,
  path: string,
  ownedDirs: readonly string[] = [],
  prune?: (candidate: string) => boolean,
): boolean {
  if (ownedDirs.some((dir) => path.startsWith(`${dir}/`))) return true;
  if (graph.files.has(path)) return closure.has(path);
  if (prune?.(path)) return false;
  const siblings = graph.dirFiles.get(dirname(path)) ?? [];
  return siblings.some((sibling) => closure.has(sibling) && !prune?.(sibling));
}

export function matchesRtdbDifferentialGraph(
  paths: readonly ChangedPath[],
  repoRoot: string = DEFAULT_REPO_ROOT,
): boolean {
  const graph = buildWorkspaceGraph(repoRoot);
  const roots = [...graph.files].filter((f) => f.startsWith(`${RTDB_GATE_DIR}/`));
  const closure = forwardClosure(graph, roots, RTDB_SIBLING_PRUNE);
  return touchedPaths(paths).some((path) =>
    path === '.github/workflows/build.yml'
    || path === 'scripts/ci/plan.ts'
    || path === 'scripts/ci/graph-plan.ts'
    || path === 'bun.lock'
    || pathHitsClosure(graph, closure, path, [RTDB_GATE_DIR], RTDB_SIBLING_PRUNE));
}

export function matchesFirestoreDifferentialGraph(
  paths: readonly ChangedPath[],
  repoRoot: string = DEFAULT_REPO_ROOT,
): boolean {
  const graph = buildWorkspaceGraph(repoRoot);
  const roots = [...graph.files].filter((f) => f.startsWith(`${FIRESTORE_GATE_DIR}/`));
  const closure = forwardClosure(graph, roots, FIRESTORE_SIBLING_PRUNE);
  return touchedPaths(paths).some((path) =>
    path === '.github/workflows/build.yml'
    || path === 'scripts/ci/plan.ts'
    || path === 'scripts/ci/graph-plan.ts'
    || path === 'bun.lock'
    || pathHitsClosure(graph, closure, path, [FIRESTORE_GATE_DIR], FIRESTORE_SIBLING_PRUNE));
}

export function matchesAuthDifferentialGraph(
  paths: readonly ChangedPath[],
  repoRoot: string = DEFAULT_REPO_ROOT,
): boolean {
  const graph = buildWorkspaceGraph(repoRoot);
  const roots = [...graph.files].filter((f) => f.startsWith(`${AUTH_GATE_DIR}/`));
  const closure = forwardClosure(graph, roots, AUTH_SIBLING_PRUNE);
  return touchedPaths(paths).some((path) =>
    path === '.github/workflows/build.yml'
    || path === 'scripts/ci/plan.ts'
    || path === 'scripts/ci/graph-plan.ts'
    || path === 'bun.lock'
    || pathHitsClosure(graph, closure, path, [AUTH_GATE_DIR], AUTH_SIBLING_PRUNE));
}

export function matchesStorageDifferentialGraph(
  paths: readonly ChangedPath[],
  repoRoot: string = DEFAULT_REPO_ROOT,
): boolean {
  const graph = buildWorkspaceGraph(repoRoot);
  const roots = [...graph.files].filter((f) => f.startsWith(`${STORAGE_GATE_DIR}/`));
  const closure = forwardClosure(graph, roots, STORAGE_SIBLING_PRUNE);
  return touchedPaths(paths).some((path) =>
    path === '.github/workflows/build.yml'
    || path === 'scripts/ci/plan.ts'
    || path === 'scripts/ci/graph-plan.ts'
    || path === 'bun.lock'
    || pathHitsClosure(graph, closure, path, [STORAGE_GATE_DIR], STORAGE_SIBLING_PRUNE));
}

export function matchesPolicyOracleGraph(
  paths: readonly ChangedPath[],
  repoRoot: string = DEFAULT_REPO_ROOT,
): boolean {
  const graph = buildWorkspaceGraph(repoRoot);
  const rulesPkg = graph.packages.find((pkg) => pkg.name === '@pyric/rules');
  const closure = forwardClosure(graph, rulesPkg ? rulesPkg.entrySources : []);
  return touchedPaths(paths).some((path) =>
    path === '.github/workflows/build.yml'
    || path === 'scripts/ci/plan.ts'
    || path === 'scripts/ci/graph-plan.ts'
    || path === 'scripts/ci/policy-oracle.sh'
    || path === 'packages/rules/package.json'
    || path === 'packages/rules/tsconfig.json'
    || path === 'bun.lock'
    || pathHitsClosure(graph, closure, path, POLICY_ORACLE_OWNED_DIRS));
}

export function isEveryAppPipelineInput(path: string, repoRoot: string = DEFAULT_REPO_ROOT): boolean {
  if (isInfraFailClosed(path)) return true;
  const graph = buildWorkspaceGraph(repoRoot);
  return graph.packages.some((pkg) => !pkg.private && pkg.manifestPath === path);
}

function isVerifyOnlyPath(path: string): boolean {
  return VERIFY_BOUNDARY_PATHS.some((pattern) => pattern.test(path));
}

export function selectGraphAppSignals(
  touched: readonly string[],
  repoRoot: string = DEFAULT_REPO_ROOT,
): {
  everyApp: boolean;
  smoke: boolean;
  createPyric: boolean;
  remoteCli: boolean;
  verify: boolean;
} {
  if (touched.some((path) => isEveryAppPipelineInput(path, repoRoot))) {
    return { everyApp: true, smoke: false, createPyric: false, remoteCli: false, verify: false };
  }
  const graph = buildWorkspaceGraph(repoRoot);

  const manifestSmokeRoots = graph.packages.flatMap((pkg) => {
    if (pkg.name === '@pyric/live' || pkg.name === 'pyric-admin') return pkg.entrySources;
    if (pkg.name === '@pyric/cli') {
      return pkg.entrySources.filter((src) =>
        !/^packages\/cli\/src\/(?:verify|conformance|assurance|discover)\//.test(src));
    }
    if (pkg.name === 'pyric') {
      return pkg.entrySources.filter((src) => src.startsWith('packages/pyric/src/ai/'));
    }
    return [];
  });
  const smokeRoots = [...new Set([
    ...manifestSmokeRoots,
    ...[...graph.files].filter((f) =>
      /^packages\/cli\/src\/(serve|register|remote|next|bundler|functions)\//.test(f)
      || (/^packages\/cli\/src\/cli\//.test(f) && !f.endsWith('/verify.ts'))
      || /^packages\/live\/src\//.test(f)
      || /^packages\/pyric-admin\/src\//.test(f)
      || /^packages\/pyric\/src\/ai\//.test(f)),
  ])];
  const smokeClosure = forwardClosure(graph, smokeRoots, isVerifyOnlyPath);

  const verifyRoots = [...graph.files].filter((f) =>
    isVerifyOnlyPath(f) || VERIFY_CAPTURE_SERVE_PATHS.some((pattern) => pattern.test(f)));
  const verifyClosure = forwardClosure(graph, verifyRoots);

  const createPyricPkg = graph.packages.find((pkg) => pkg.name === 'create-pyric');
  const createPyricDir = createPyricPkg?.relDir ?? 'packages/create-pyric';

  let smoke = false;
  let createPyric = false;
  let remoteCli = false;
  let verify = false;

  for (const path of touched) {
    if (path.startsWith(`${createPyricDir}/`)) {
      createPyric = true;
      continue;
    }
    if (/^packages\/cli\/src\/(cli|remote)\//.test(path)) {
      remoteCli = true;
    }
    if (VERIFY_BOUNDARY_PATHS.some((pattern) => pattern.test(path))) {
      verify = true;
      continue;
    }
    if (VERIFY_CAPTURE_SERVE_PATHS.some((pattern) => pattern.test(path))) {
      verify = true;
      smoke = true;
      continue;
    }
    if (
      pathHitsClosure(graph, smokeClosure, path, [], isVerifyOnlyPath)
      || /^packages\/cli\/src\/(serve|register|remote|cli|next|bundler|functions)\//.test(path)
      || /^packages\/live\/src\//.test(path)
      || /^packages\/pyric-admin\/src\//.test(path)
      || /^packages\/pyric\/src\/ai\//.test(path)
    ) {
      smoke = true;
    } else if (verifyClosure.has(path) && isVerifyOnlyPath(path)) {
      verify = true;
    }
  }
  return { everyApp: false, smoke, createPyric, remoteCli, verify };
}
