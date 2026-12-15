#!/usr/bin/env bun
/**
 * Plans and warms the app-scenario dependency store (`#1514`, `#1571`).
 *
 *   bun test/apps/deps.ts plan [--packages <dir>] [--store <dir>] [selection...]
 *   bun test/apps/deps.ts warm [--packages <dir>] [--store <dir>] [selection...]
 *
 * `plan` computes every store key the selected apps (plus their declared
 * nested projects in `nested-projects.ts`) require, scaffolding template
 * projects with the packed `create-pyric` tarball, and prints one combined
 * key (plus `GITHUB_OUTPUT` fields when run in CI).
 *
 * `warm` cleans leftover `.warm-*` directories, warms any missing store
 * entries from the registry, hardlinks identical files across entries, and
 * prunes entries no set in the plan uses (unless `--no-prune`).
 */
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  currentPlatform,
  DependencyStore,
  nestedProjectManifest,
  readPackedPackages,
  STORE_FORMAT,
  storeKey,
  WARM_ATTEMPT_MS,
  type PackedPackage,
  type Platform,
} from './dependency-store.ts';
import { touchDependencyStoreEntry } from './dependency-store-evict.ts';
import {
  cleanLeftoverWarmDirs,
  hardlinkStoreEntries,
  provideSoloProject,
  pruneUnusedStoreEntries,
  soloStoreKey,
} from './deps-helpers.ts';
import { pinPyricPackages, prepareApp, registryPublishCutoff, runCommand, runTimedCommand, tarballsIn, type Tarballs } from './install.ts';
import { NESTED_PROJECTS, type NestedProject } from './nested-projects.ts';
import { parseArguments, selectApps } from './selection.ts';
import { dependencySetKey, installManifest, type Manifest } from './shared-installs.ts';
import { readAppSelection, readPlan, shardApps, takeShardOptions } from './shard-plan.ts';

const SLOW_MARKER = /^export const slow = true;?\s*$/m;
const DEFAULT_WARM_JOBS = Math.min(4, Math.max(1, cpus().length));

export interface PlannedStoreEntry {
  key: string;
  kind: 'shared' | 'solo' | 'nested';
  /** Human-readable origin(s) for diagnostics, e.g. `create-pyric-chat-app-check/my-chat`. */
  origins: string[];
  prepare: (workDir: string, createPyric?: readonly string[]) => Promise<string>;
}

export interface DepsPlan {
  format: number;
  combinedKey: string;
  platform: Platform;
  apps: string[];
  entries: PlannedStoreEntry[];
}

export interface PlanOptions {
  root: string;
  appsDir?: string;
  tarballs: Tarballs;
  packed: readonly PackedPackage[];
  platform: Platform;
  apps: readonly string[];
  createPyric?: readonly string[];
}

export function discoverAppNames(appsDir: string): string[] {
  return readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(appsDir, entry.name, 'scenario.ts')))
    .map((entry) => entry.name)
    .sort();
}

function isSlowApp(appsDir: string, name: string): boolean {
  return SLOW_MARKER.test(readFileSync(join(appsDir, name, 'scenario.ts'), 'utf8'));
}

/** Extracts the packed `create-pyric` tarball and returns the command that runs its CLI bin. */
export async function extractPackedCreatePyric(tarballPath: string, destDir: string): Promise<string[]> {
  mkdirSync(destDir, { recursive: true });
  const result = await runCommand('tar', ['-xzf', tarballPath, '-C', destDir], { cwd: destDir });
  if (result.code !== 0) throw new Error(`extracting ${tarballPath} failed (exit ${result.code}):\n${result.output}`);
  const bin = join(destDir, 'package', 'dist', 'bin.js');
  if (!existsSync(bin)) throw new Error(`packed create-pyric has no dist/bin.js at ${bin}`);
  return ['node', bin];
}

export function combinedPlanKey(keys: readonly string[], format = STORE_FORMAT): string {
  const sorted = [...new Set(keys)].sort();
  return createHash('sha256').update(JSON.stringify({ format, keys: sorted })).digest('hex').slice(0, 24);
}

function readOptional(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

function appSharedInputs(appDir: string, tarballs: Tarballs): {
  key: string | undefined;
  manifest: string;
  name: string;
  npmrc?: string;
} {
  const work = mkdtempSync(join(tmpdir(), 'pyric-deps-key-'));
  try {
    const projectDir = join(work, 'app');
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, 'package.json'), readFileSync(join(appDir, 'package.json'), 'utf8'));
    for (const extra of ['.npmrc', 'package-lock.json', 'npm-shrinkwrap.json', 'binding.gyp']) {
      if (existsSync(join(appDir, extra))) cpSync(join(appDir, extra), join(projectDir, extra));
    }
    pinPyricPackages(projectDir, tarballs);
    const manifest = readFileSync(join(projectDir, 'package.json'), 'utf8');
    const declaredName = (JSON.parse(manifest) as { name?: unknown }).name;
    const name = typeof declaredName === 'string' ? declaredName : 'app';
    const npmrc = readOptional(join(projectDir, '.npmrc'));
    const key = dependencySetKey({
      manifest,
      name,
      npmrc,
      lockfile: existsSync(join(projectDir, 'package-lock.json')) || existsSync(join(projectDir, 'npm-shrinkwrap.json')),
      bindingGyp: existsSync(join(projectDir, 'binding.gyp')),
    });
    return { key, manifest, name, npmrc };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function prepareNestedDir(
  project: NestedProject,
  appsDir: string,
  workDir: string,
  createPyric: readonly string[],
  tarballs: Tarballs,
): Promise<string> {
  const projectDir = join(workDir, project.path);
  if ('dir' in project.manifest) {
    mkdirSync(projectDir, { recursive: true });
    cpSync(join(appsDir, project.app, project.manifest.dir), projectDir, { recursive: true });
  } else {
    const [command = 'node', ...args] = createPyric;
    const res = await runCommand(command, [...args, project.path, '--template', project.manifest.template], { cwd: workDir });
    if (res.code !== 0) throw new Error(`create-pyric --template ${project.manifest.template} exited with code ${res.code}:\n${res.output}`);
  }
  pinPyricPackages(projectDir, tarballs);
  return projectDir;
}

/** Computes every store entry required by `options.apps` and their declared nested projects. */
export async function planStoreEntries(options: PlanOptions): Promise<DepsPlan> {
  const appsDir = options.appsDir ?? join(options.root, 'test/apps');
  const pyricNames = new Set(options.packed.map((pack) => pack.name));
  const byKey = new Map<string, PlannedStoreEntry>();
  const add = (key: string, kind: PlannedStoreEntry['kind'], origin: string, prepare: PlannedStoreEntry['prepare']): void => {
    const existing = byKey.get(key);
    if (existing) { existing.origins.push(origin); return; }
    byKey.set(key, { key, kind, origins: [origin], prepare });
  };

  for (const app of options.apps) {
    const appDir = join(appsDir, app);
    const shared = appSharedInputs(appDir, options.tarballs);
    if (shared.key !== undefined) {
      const normalized = JSON.stringify({ name: shared.name, private: true, ...installManifest(JSON.parse(shared.manifest) as Manifest) }, null, 2);
      const key = storeKey({ manifest: normalized, npmrc: shared.npmrc, packed: options.packed, platform: options.platform });
      add(key, 'shared', app, async (workDir) => {
        const dir = join(workDir, 'app');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), `${normalized}\n`);
        if (shared.npmrc !== undefined) writeFileSync(join(dir, '.npmrc'), shared.npmrc);
        return dir;
      });
      continue;
    }
    const soloWork = mkdtempSync(join(tmpdir(), 'pyric-deps-solo-'));
    let soloKey: string;
    try {
      const dir = join(soloWork, 'app');
      mkdirSync(dir);
      prepareApp({ appDir, projectDir: dir, tarballs: options.tarballs });
      soloKey = soloStoreKey(dir, STORE_FORMAT, options.platform, pyricNames);
    } finally {
      rmSync(soloWork, { recursive: true, force: true });
    }
    add(soloKey, 'solo', app, async (workDir) => {
      const dir = join(workDir, 'app');
      mkdirSync(dir, { recursive: true });
      prepareApp({ appDir, projectDir: dir, tarballs: options.tarballs });
      return dir;
    });
  }

  let extractedDir: string | undefined;
  try {
    let createPyric = options.createPyric;
    const appSet = new Set(options.apps);
    const nested = NESTED_PROJECTS.filter((project) => appSet.has(project.app));
    if (createPyric === undefined && nested.some((project) => 'template' in project.manifest)) {
      const tarball = options.tarballs.get('create-pyric');
      if (!tarball) throw new Error('missing packed create-pyric tarball');
      extractedDir = mkdtempSync(join(tmpdir(), 'pyric-deps-create-'));
      createPyric = await extractPackedCreatePyric(tarball, extractedDir);
    }
    const pyricCmd = createPyric ?? ['node'];
    for (const project of nested) {
      const manifest = await nestedProjectManifest(project, { appsDir, createPyric: pyricCmd, tarballs: options.tarballs });
      const key = storeKey({ ...manifest, packed: options.packed, platform: options.platform });
      add(key, 'nested', `${project.app}/${project.path}`, (workDir, warmCreatePyric) =>
        prepareNestedDir(project, appsDir, workDir, warmCreatePyric ?? ['node'], options.tarballs),
      );
    }
  } finally {
    if (extractedDir !== undefined) rmSync(extractedDir, { recursive: true, force: true });
  }

  const entries = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
  return {
    format: STORE_FORMAT,
    combinedKey: combinedPlanKey(entries.map((entry) => entry.key), STORE_FORMAT),
    platform: options.platform,
    apps: [...options.apps],
    entries,
  };
}

export function isStoreEntryComplete(storeDir: string, key: string): boolean {
  const dir = join(storeDir, key);
  return existsSync(join(dir, 'store.json')) && existsSync(join(dir, 'node_modules'));
}

interface ParsedCli {
  command: 'plan' | 'warm';
  packagesDir: string;
  storeDir: string;
  npmCache: string;
  appsArg?: string;
  names: string[];
  slowFilter: 'all' | 'skip' | 'only';
  shard?: { planFile: string; index: number };
  jobs: number;
  prune: boolean;
  hardlink: boolean;
  json: boolean;
}

function takeFlagValue(argv: readonly string[], name: string): { value?: string; rest: string[] } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) value = argv[++i];
    else rest.push(argv[i]!);
  }
  return { value, rest };
}

function takeBoolFlag(argv: readonly string[], name: string): { present: boolean; rest: string[] } {
  const rest = argv.filter((arg) => arg !== name);
  return { present: rest.length !== argv.length, rest };
}

function parseDepsArgs(argv: readonly string[], root: string, env: NodeJS.ProcessEnv): ParsedCli {
  const [command, ...rawRest] = argv;
  if (command !== 'plan' && command !== 'warm') {
    throw new Error('usage: bun test/apps/deps.ts plan|warm [--packages <dir>] [--store <dir>] [--apps <file>] [--skip-slow|--only-slow] [--shard-plan <file> --shard <n>] [--jobs <n>] [--no-prune] [--no-hardlink] [--json] [<app>...]');
  }
  const { argv: afterShard, shard } = takeShardOptions(rawRest);
  const storeFlag = takeFlagValue(afterShard, '--store');
  const npmCacheFlag = takeFlagValue(storeFlag.rest, '--npm-cache');
  const appsFlag = takeFlagValue(npmCacheFlag.rest, '--apps');
  const allFlag = takeBoolFlag(appsFlag.rest, '--all');
  const noPrune = takeBoolFlag(allFlag.rest, '--no-prune');
  const noHardlink = takeBoolFlag(noPrune.rest, '--no-hardlink');
  const jsonFlag = takeBoolFlag(noHardlink.rest, '--json');
  const parsed = parseArguments(jsonFlag.rest, env);

  const slowFilter = parsed.slow === 'skip' ? 'skip' : parsed.slow === 'only' ? 'only' : allFlag.present ? 'all' : 'all';
  return {
    command,
    packagesDir: resolve(parsed.packages ?? join(root, 'dist/packages')),
    storeDir: resolve(storeFlag.value ?? env.PYRIC_APPS_DEPS_STORE ?? join(homedir(), '.cache', 'pyric-app-scenarios', 'deps')),
    npmCache: resolve(npmCacheFlag.value ?? env.PYRIC_APPS_NPM_CACHE ?? join(homedir(), '.cache', 'pyric-app-scenarios-npm')),
    appsArg: appsFlag.value,
    names: parsed.names,
    slowFilter,
    shard,
    jobs: parsed.jobs ?? DEFAULT_WARM_JOBS,
    prune: !noPrune.present,
    hardlink: !noHardlink.present,
    json: jsonFlag.present,
  };
}

function resolveTargetApps(appsDir: string, cli: ParsedCli): string[] {
  const available = discoverAppNames(appsDir);
  if (cli.shard) {
    return shardApps(readPlan(readFileSync(cli.shard.planFile, 'utf8')), cli.shard.index);
  }
  if (cli.appsArg !== undefined) {
    if (cli.appsArg.endsWith('.json') && existsSync(cli.appsArg)) {
      const sel = readAppSelection(readFileSync(cli.appsArg, 'utf8'));
      if (sel !== 'all') return [...sel];
    } else {
      const picked = [cli.appsArg, ...cli.names];
      const unknown = picked.filter((n) => !available.includes(n));
      if (unknown.length > 0) throw new Error(`unknown app: ${unknown.join(', ')}`);
      return picked;
    }
  }
  if (cli.names.length > 0) {
    const unknown = cli.names.filter((n) => !available.includes(n));
    if (unknown.length > 0) throw new Error(`unknown app: ${unknown.join(', ')}`);
    return cli.names;
  }
  if (cli.slowFilter === 'all') return available;
  const slow = new Set(available.filter((name) => isSlowApp(appsDir, name)));
  return selectApps({ available, names: [], slow, filter: cli.slowFilter }).run;
}

async function pool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (firstError === undefined && next < items.length) {
      const item = items[next++];
      if (item === undefined) continue;
      try {
        await work(item);
      } catch (error) {
        firstError ??= error;
      }
    }
  });
  await Promise.allSettled(workers);
  if (firstError !== undefined) throw firstError;
}

async function warmEntries(plan: DepsPlan, cli: ParsedCli, tarballs: Tarballs, packed: PackedPackage[]): Promise<string[]> {
  mkdirSync(cli.storeDir, { recursive: true });
  cleanLeftoverWarmDirs(cli.storeDir, { force: Boolean(process.env.CI || process.env.GITHUB_ACTIONS) });
  const missing = plan.entries.filter((entry) => !isStoreEntryComplete(cli.storeDir, entry.key));
  for (const entry of plan.entries) {
    if (isStoreEntryComplete(cli.storeDir, entry.key)) touchDependencyStoreEntry(join(cli.storeDir, entry.key));
  }
  if (missing.length === 0) {
    console.log(`[deps] all ${plan.entries.length} store entries present for key ${plan.combinedKey}`);
  } else {
    console.log(`[deps] warming ${missing.length} of ${plan.entries.length} store entries (key ${plan.combinedKey})`);
    const store = new DependencyStore({
      dir: cli.storeDir,
      offline: false,
      packed,
      platform: plan.platform,
      npmCache: cli.npmCache,
      before: registryPublishCutoff,
      runNpm: (args, { cwd, timeoutMs }) => runTimedCommand('npm', args, { cwd, timeoutMs }),
      report: (line) => console.log(line),
    });
    const pyricNames = new Set(packed.map((pack) => pack.name));
    let createPyricDir: string | undefined;
    let createPyric: string[] | undefined;
    if (missing.some((entry) => entry.kind === 'nested')) {
      const tarball = tarballs.get('create-pyric');
      if (tarball) {
        createPyricDir = mkdtempSync(join(tmpdir(), 'pyric-deps-warm-cp-'));
        createPyric = await extractPackedCreatePyric(tarball, createPyricDir);
      }
    }
    const workRoot = mkdtempSync(join(tmpdir(), 'pyric-deps-warm-'));
    try {
      await pool(missing, cli.jobs, async (entry) => {
        const entryWork = mkdtempSync(join(workRoot, `${entry.key}-`));
        const projectDir = await entry.prepare(entryWork, createPyric);
        if (entry.kind === 'solo') {
          const res = await provideSoloProject(projectDir, entry.origins[0], {
            dir: cli.storeDir,
            format: STORE_FORMAT,
            offline: false,
            platform: plan.platform,
            pyricNames,
            npmCache: cli.npmCache,
            before: registryPublishCutoff,
            warmAttemptMs: WARM_ATTEMPT_MS,
            warmOnly: true,
            runNpm: (args, { cwd, timeoutMs }) => runTimedCommand('npm', args, { cwd, timeoutMs }),
            report: (line) => console.log(line),
          });
          if (res.code !== 0) throw new Error(`warming solo entry ${entry.key} (${entry.origins[0]}) failed:\n${res.output}`);
          return;
        }
        let res = await store.provide(projectDir, entry.origins[0], { warmOnly: true });
        if (res.code !== 0 && res.retryable) {
          console.log(`[deps] retrying timed-out warm for ${entry.key} (${entry.origins[0]})`);
          res = await store.provide(projectDir, entry.origins[0], { warmOnly: true });
        }
        if (res.code !== 0) throw new Error(`warming entry ${entry.key} (${entry.origins.join(', ')}) failed:\n${res.output}`);
      });
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
      if (createPyricDir !== undefined) rmSync(createPyricDir, { recursive: true, force: true });
    }
  }
  if (cli.hardlink) {
    const stats = hardlinkStoreEntries(cli.storeDir);
    const savedMib = (stats.savedBytes / (1024 * 1024)).toFixed(1);
    console.log(`[deps] hardlinked ${stats.linkedFiles} duplicate files across store entries (saved ${savedMib} MiB)`);
  }
  if (cli.prune) {
    const pruned = pruneUnusedStoreEntries(cli.storeDir, new Set(plan.entries.map((entry) => entry.key)));
    if (pruned.length > 0) console.log(`[deps] pruned ${pruned.length} unused store entries`);
  }
  cleanLeftoverWarmDirs(cli.storeDir, { force: Boolean(process.env.CI || process.env.GITHUB_ACTIONS) });
  return missing.map((entry) => entry.key);
}

async function main(): Promise<void> {
  const root = resolve(import.meta.dir, '../..');
  const appsDir = join(root, 'test/apps');
  const cli = parseDepsArgs(process.argv.slice(2), root, process.env);
  const npmVersion = await runCommand('npm', ['--version'], { cwd: root });
  if (npmVersion.code !== 0) throw new Error(`npm --version exited with code ${npmVersion.code}:\n${npmVersion.output}`);
  const platform = currentPlatform(npmVersion.output);
  const tarballs = tarballsIn(root, cli.packagesDir);
  const packed = readPackedPackages(tarballs);
  const apps = resolveTargetApps(appsDir, cli);
  const plan = await planStoreEntries({ root, appsDir, tarballs, packed, platform, apps });

  if (cli.command === 'plan') {
    const missing = plan.entries.filter((entry) => !isStoreEntryComplete(cli.storeDir, entry.key)).map((entry) => entry.key);
    if (cli.json) {
      console.log(JSON.stringify({ format: plan.format, key: plan.combinedKey, platform: plan.platform, total: plan.entries.length, missing, entries: plan.entries.map(({ key, kind, origins }) => ({ key, kind, origins })) }, null, 2));
    } else {
      console.log(`[deps] plan key ${plan.combinedKey} (${plan.entries.length} entries across ${plan.apps.length} apps, ${missing.length} missing in ${cli.storeDir})`);
      for (const entry of plan.entries) {
        const state = missing.includes(entry.key) ? 'missing' : 'present';
        console.log(`  ${entry.key} [${entry.kind}, ${state}] ${entry.origins.join(', ')}`);
      }
    }
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `key=${plan.combinedKey}\ntotal=${plan.entries.length}\nmissing=${missing.length}\nmissing-keys=${missing.join(' ')}\nkeys=${plan.entries.map((e) => e.key).join(' ')}\n`);
    }
    return;
  }

  const warmed = await warmEntries(plan, cli, tarballs, packed);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `key=${plan.combinedKey}\nwarmed=${warmed.length}\nwarmed-keys=${warmed.join(' ')}\n`);
  }
}

if (import.meta.main) {
  await main();
}
