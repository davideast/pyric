import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CACHED_DIST_PATHS } from '../build-cached.ts';
import {
  CLI_GENERATED_OUTPUTS,
  computePackageKey,
  PACKAGE_GRAPH,
  type ToolchainInfo,
} from './per-package-graph.ts';
import {
  compareOutputSnapshots,
  hashAllPackageOutputs,
  parseMissingPairs,
  readFlagValue,
  runPerPackageBuildCached,
  type PackageOutputSnapshot,
} from './per-package-build.ts';

const TOOLCHAIN: ToolchainInfo = { bunVersion: '1.3.14', nodeVersion: 'v22.15.0', platform: 'linux', arch: 'x64' };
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

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function setupFakeMonorepo(root: string): void {
  write(root, 'bun.lock', 'lock-v1\n');
  write(root, 'scripts/build.sh', '#!/usr/bin/env bash\n');
  write(root, 'packages/conformance/src/test-line-anchors.ts', [
    "import { readFileSync } from 'node:fs';",
    "const lines = readFileSync('packages/pyric/test/cited.test.ts', 'utf8').split('\\n');",
    "console.log(`pyric#M1\\tpackages/pyric/test/cited.test.ts\\t${lines.findIndex((l) => l.includes('pyric#M1')) + 1}`);",
  ].join('\n'));
  write(root, 'packages/pyric/test/cited.test.ts', "test('pyric#M1')\n");
  write(root, 'packages/pyric/test/uncited.test.ts', "test('other')\n");

  const pkgs = ['rules', 'create-pyric', 'pyric', 'pyric-admin', 'ui', 'cli', 'live', 'studio'] as const;
  for (const pkg of pkgs) {
    const buildCmd = pkg === 'cli'
      ? "bun -e \"const fs=require('node:fs'); fs.mkdirSync('dist',{recursive:true}); fs.mkdirSync('src/assurance/.generated',{recursive:true}); fs.mkdirSync('src/conformance/.generated',{recursive:true}); fs.writeFileSync('dist/index.js', fs.readFileSync('src/index.ts','utf8')); fs.writeFileSync('dist/index.d.ts', fs.readFileSync('src/types.d.ts','utf8')); for (const f of ['src/assurance/.generated/v.ts','src/conformance/.generated/c.ts','src/cli/service-commands.generated.ts','src/bridge/tool-families.generated.ts','src/bridge/surface/manifest.generated.ts','src/bridge/surface/manifest.sandbox.generated.ts','src/bridge/surface/descriptions.generated.ts']) { fs.mkdirSync(require('node:path').dirname(f),{recursive:true}); fs.writeFileSync(f,'// gen'); }\""
      : "bun -e \"const fs=require('node:fs'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/index.js', fs.readFileSync('src/index.ts','utf8')); fs.writeFileSync('dist/index.d.ts', fs.readFileSync('src/types.d.ts','utf8'));\"";
    write(root, `packages/${pkg}/package.json`, JSON.stringify({ name: pkg, scripts: { build: buildCmd } }));
    write(root, `packages/${pkg}/src/index.ts`, `export const ${pkg.replace('-', '_')} = 1;\n`);
    write(root, `packages/${pkg}/src/types.d.ts`, `export declare const ${pkg.replace('-', '_')}: number;\n`);
    write(root, `packages/${pkg}/dist/index.js`, `export const ${pkg.replace('-', '_')} = 1;\n`);
    write(root, `packages/${pkg}/dist/index.d.ts`, `export declare const ${pkg.replace('-', '_')}: number;\n`);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
}

function allKeys(repoRoot: string): Record<string, string> {
  return Object.fromEntries(
    PACKAGE_GRAPH.map((spec) => [
      spec.name,
      computePackageKey({ pkg: spec.name, repoRoot, toolchain: TOOLCHAIN }),
    ]),
  );
}

describe('per-package build graph and keys', () => {
  test('topological stages are strictly ordered and cover every CACHED_DIST_PATHS target', () => {
    const stageOf = new Map(PACKAGE_GRAPH.map((spec) => [spec.name, spec.stage]));
    for (const spec of PACKAGE_GRAPH) {
      for (const dep of spec.deps) {
        expect(stageOf.get(dep.pkg)!).toBeLessThan(spec.stage);
      }
    }
    const allOutputs = new Set(PACKAGE_GRAPH.flatMap((spec) => spec.outputs));
    for (const pattern of CACHED_DIST_PATHS) {
      if (pattern === 'packages/*/dist') {
        for (const spec of PACKAGE_GRAPH) {
          expect(allOutputs.has(`${spec.dir}/dist`)).toBe(true);
        }
      } else {
        expect(allOutputs.has(pattern)).toBe(true);
      }
    }
    for (const gen of CLI_GENERATED_OUTPUTS) {
      expect(allOutputs.has(gen)).toBe(true);
    }
  });

  test('early cutoff: pyric body-only edit keeps pyric-admin, ui, cli, live, studio keys unchanged', () => {
    const repo = tempDir('pkg-keys-cutoff-');
    setupFakeMonorepo(repo);
    const before = allKeys(repo);

    // Body-only change: src/index.ts changes, dist/index.d.ts stays identical.
    write(repo, 'packages/pyric/src/index.ts', 'export const pyric = 2;\n');
    const afterBody = allKeys(repo);
    expect(afterBody.pyric).not.toBe(before.pyric);
    expect(afterBody.rules).toBe(before.rules);
    expect(afterBody['create-pyric']).toBe(before['create-pyric']);
    expect(afterBody['pyric-admin']).toBe(before['pyric-admin']);
    expect(afterBody.ui).toBe(before.ui);
    expect(afterBody.cli).toBe(before.cli);
    expect(afterBody.live).toBe(before.live);
    expect(afterBody.studio).toBe(before.studio);

    // Declaration change on pyric invalidates pyric-admin, ui, cli, live, studio.
    write(repo, 'packages/pyric/dist/index.d.ts', 'export declare const pyric: string;\n');
    const afterDts = allKeys(repo);
    expect(afterDts['pyric-admin']).not.toBe(before['pyric-admin']);
    expect(afterDts.ui).not.toBe(before.ui);
    expect(afterDts.cli).not.toBe(before.cli);
    expect(afterDts.live).not.toBe(before.live);
    expect(afterDts.studio).not.toBe(before.studio);
    expect(afterDts['create-pyric']).toBe(before['create-pyric']);
  });

  test('early cutoff on cli keeps live and studio keys unchanged when cli declarations stay identical', () => {
    const repo = tempDir('pkg-keys-cli-');
    setupFakeMonorepo(repo);
    const before = allKeys(repo);

    write(repo, 'packages/cli/src/index.ts', 'export const cli = 99;\n');
    const afterBody = allKeys(repo);
    expect(afterBody.cli).not.toBe(before.cli);
    expect(afterBody.live).toBe(before.live);
    expect(afterBody.studio).toBe(before.studio);

    write(repo, 'packages/cli/dist/index.d.ts', 'export declare const cli: string;\n');
    const afterDts = allKeys(repo);
    expect(afterDts.live).not.toBe(before.live);
    expect(afterDts.studio).not.toBe(before.studio);
  });

  test('rules full-output dep invalidates pyric on JS change; cited test line anchor invalidates only cli', () => {
    const repo = tempDir('pkg-keys-rules-');
    setupFakeMonorepo(repo);
    const before = allKeys(repo);

    // Uncited test change leaves every key unchanged.
    write(repo, 'packages/pyric/test/uncited.test.ts', "test('edited')\n");
    expect(allKeys(repo)).toEqual(before);

    // Cited test line shift invalidates only cli.
    write(repo, 'packages/pyric/test/cited.test.ts', "// shifted\ntest('pyric#M1')\n");
    const afterAnchor = allKeys(repo);
    expect(afterAnchor.cli).not.toBe(before.cli);
    expect(afterAnchor.pyric).toBe(before.pyric);
    expect(afterAnchor.rules).toBe(before.rules);

    // rules JS change invalidates pyric (full dep) even without rules .d.ts change.
    write(repo, 'packages/rules/dist/index.js', 'export const rules = 42;\n');
    const afterRulesJs = allKeys(repo);
    expect(afterRulesJs.pyric).not.toBe(before.pyric);
  });

  test('fails closed when test-line-anchors output is empty or dependency dist is missing', () => {
    const repo = tempDir('pkg-keys-failclosed-');
    setupFakeMonorepo(repo);
    write(repo, 'packages/conformance/src/test-line-anchors.ts', '// empty\n');
    expect(() => computePackageKey({ pkg: 'cli', repoRoot: repo, toolchain: TOOLCHAIN })).toThrow();

    rmSync(join(repo, 'packages/rules/dist'), { recursive: true, force: true });
    expect(() => computePackageKey({ pkg: 'pyric', repoRoot: repo, toolchain: TOOLCHAIN })).toThrow();
  });

  test('local per-package cache restores unchanged packages, rebuilds only changed ones, and preserves site-ui', () => {
    const base = tempDir('pkg-cache-run-');
    const repo = join(base, 'repo');
    const cacheRoot = join(base, 'cache');
    setupFakeMonorepo(repo);
    for (const spec of PACKAGE_GRAPH) {
      rmSync(join(repo, spec.dir, 'dist'), { recursive: true, force: true });
    }

    const first = runPerPackageBuildCached({ repoRoot: repo, cacheRoot, toolchain: TOOLCHAIN, log: () => {} });
    expect(first.rebuilt).toEqual(PACKAGE_GRAPH.map((s) => s.name));
    expect(first.hits).toEqual([]);

    // Preserve site-ui across cli cache hit restore.
    write(repo, 'packages/cli/dist/serve/site-ui/keep.html', 'keep-me');
    const second = runPerPackageBuildCached({ repoRoot: repo, cacheRoot, toolchain: TOOLCHAIN, log: () => {} });
    expect(second.rebuilt).toEqual([]);
    expect(second.hits).toEqual(PACKAGE_GRAPH.map((s) => s.name));
    expect(readFileSync(join(repo, 'packages/cli/dist/serve/site-ui/keep.html'), 'utf8')).toBe('keep-me');

    // Body-only change to pyric rebuilds ONLY pyric; all 7 others hit cache.
    write(repo, 'packages/pyric/src/index.ts', 'export const pyric = 999;\n');
    const third = runPerPackageBuildCached({ repoRoot: repo, cacheRoot, toolchain: TOOLCHAIN, log: () => {} });
    expect(third.rebuilt).toEqual(['pyric']);
    expect(third.hits).toEqual(['rules', 'create-pyric', 'pyric-admin', 'ui', 'cli', 'live', 'studio']);
    expect(readFileSync(join(repo, 'packages/pyric/dist/index.js'), 'utf8')).toBe('export const pyric = 999;\n');
    expect(readFileSync(join(repo, 'packages/cli/dist/serve/site-ui/keep.html'), 'utf8')).toBe('keep-me');
    expect(existsSync(join(repo, 'packages/cli/src/assurance/.generated/v.ts'))).toBe(true);
  });

  test('compareOutputSnapshots catches mismatches and tolerates Bun minifier jitter only when non-min pyric + rules match', () => {
    const repo = tempDir('pkg-parity-cmp-');
    setupFakeMonorepo(repo);
    const bigValidJs = `${'/* pad */\n'.repeat(6000)}var a = 1;\n`;
    write(repo, 'packages/pyric/dist/browser/pyric.iife.min.js', bigValidJs);
    const snapA = hashAllPackageOutputs(repo);
    const snapB: PackageOutputSnapshot = structuredClone(snapA);
    expect(compareOutputSnapshots(snapA, snapB, repo).ok).toBe(true);

    // Ordinary file mismatch fails loudly.
    snapB.cli['packages/cli/dist/index.js']!.sha256 = 'deadbeef';
    const badCli = compareOutputSnapshots(snapA, snapB, repo);
    expect(badCli.ok).toBe(false);
    expect(badCli.mismatches[0]).toContain('cli: sha256 mismatch');

    // Bun minifier jitter on pyric.iife.min.js is noted when non-min pyric + rules match.
    const snapC: PackageOutputSnapshot = structuredClone(snapA);
    snapC.pyric['packages/pyric/dist/browser/pyric.iife.min.js']!.sha256 = 'cafebabe';
    const okJitter = compareOutputSnapshots(snapA, snapC, repo);
    expect(okJitter.ok).toBe(true);
    expect(okJitter.notes).toHaveLength(1);

    // If non-min pyric also differs, pyric.iife.min.js mismatch fails.
    snapC.pyric['packages/pyric/dist/index.js']!.sha256 = 'deadbeef';
    const badBoth = compareOutputSnapshots(snapA, snapC, repo);
    expect(badBoth.ok).toBe(false);
  });

  test('build-input-key.sh --stage=0 prints stage 0 per-package keys', () => {
    const root = resolve(import.meta.dir, '../..');
    const out = execFileSync('bash', ['scripts/ci/build-input-key.sh', '--stage=0'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(out).toMatch(/^rules=[a-f0-9]{64}$/m);
    expect(out).toMatch(/^create-pyric=[a-f0-9]{64}$/m);
  });

  test('CLI flag parsing accepts both --flag=value and space-separated --flag value forms', () => {
    expect(readFlagValue(['--missing', 'rules:,create-pyric:true'], '--missing')).toBe('rules:,create-pyric:true');
    expect(readFlagValue(['--missing=rules:,create-pyric:'], '--missing')).toBe('rules:,create-pyric:');
    expect(readFlagValue(['--packages', 'pyric'], '--packages')).toBe('pyric');
    expect(readFlagValue(['--packages=pyric,cli'], '--packages')).toBe('pyric,cli');
    expect(readFlagValue(['--stage', '1'], '--stage')).toBe('1');
    expect(readFlagValue(['--stage=2'], '--stage')).toBe('2');
    expect(parseMissingPairs('rules:,create-pyric:true')).toEqual(['rules']);
    expect(parseMissingPairs('rules:,create-pyric:')).toEqual(['rules', 'create-pyric']);
  });
});
