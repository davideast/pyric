import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTests, shardedPackages } from '../../ci/test-shard.ts';
import { ISOLATED_RULES_FILES as RELEASE_ISOLATED_RULES_FILES, planRulesProofJobs } from '../rules-release-gate.ts';
import { isCliGradleTest, ISOLATED_RULES_FILES, planJobs, readSerialChain, splitChain } from './plan.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const serialChain = readSerialChain(root, (path) => readFileSync(path, 'utf8'));

/** The files `bun test` discovers in a directory: its documented name patterns, outside node_modules, not through symlinks. */
function bunDiscoveredTests(directory: string, prefix = '.'): string[] {
  const pattern = /(\.test|_test|\.spec|_spec)\.(c|m)?(j|t)sx?$/;
  const found: string[] = [];
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const path = `${prefix}/${entry.name}`;
    const isSearchedDirectory = entry.isDirectory() && entry.name !== 'node_modules';
    if (isSearchedDirectory) found.push(...bunDiscoveredTests(directory, path));
    else if (entry.isFile() && pattern.test(entry.name)) found.push(path);
  }
  return found.sort();
}

describe('the test-all plan', () => {
  test('the serial plan runs every command of the serial chain, in order, from the repository root', () => {
    const jobs = planJobs(serialChain, { root, shards: 1 });
    expect(jobs.map((job) => [job.command, ...job.args].join(' '))).toEqual(serialChain.split(' && '));
    expect(jobs.every((job) => job.cwd === root)).toBe(true);
  });

  test('the parallel plan runs each sharded suite as shards whose files are exactly the suite', () => {
    expect(ISOLATED_RULES_FILES).toBe(RELEASE_ISOLATED_RULES_FILES);
    const jobs = planJobs(serialChain, { root, shards: 6 });
    for (const [name, packageRoot] of Object.entries(shardedPackages)) {
      const shards = jobs.filter((job) => job.cwd === packageRoot);
      if (name === 'rules') {
        expect(ISOLATED_RULES_FILES).toContain('./test/linter/linter.test.ts');
        expect(ISOLATED_RULES_FILES).toContain('./test/rtdb/grammar/logical-chains.test.ts');
        const expectedIsolatedNames = ISOLATED_RULES_FILES.map((file) => `rules ${file.replace(/^\.\/test\//, '')}`);
        expect(shards.slice(0, ISOLATED_RULES_FILES.length).map((job) => job.name)).toEqual(expectedIsolatedNames);
        expect(shards.slice(0, ISOLATED_RULES_FILES.length).every((job) => job.expectedFiles === 1)).toBe(true);
        expect(shards.slice(ISOLATED_RULES_FILES.length).map((job) => job.name)).toEqual(
          [1, 2, 3, 4, 5, 6].map((index) => `rules ${index}/6`),
        );
        const proofRulesJobs = planRulesProofJobs(root).filter((job) => job.cwd === packageRoot);
        expect(shards).toEqual(proofRulesJobs);
        const proofFiles = proofRulesJobs.flatMap((job) => job.args.slice(1));
        expect(new Set(proofFiles).size).toBe(proofFiles.length);
        expect([...proofFiles].sort()).toEqual(bunDiscoveredTests(packageRoot));
      } else if (name === 'cli') {
        expect(shards[0]?.name).toBe('cli kotlin-gradle');
        const gradleFiles = shards[0]?.args.slice(1) ?? [];
        expect(gradleFiles.length).toBeGreaterThan(0);
        expect(gradleFiles.every(isCliGradleTest)).toBe(true);
        const nonGradleShards = shards.slice(1);
        expect(nonGradleShards.map((job) => job.name)).toEqual([1, 2, 3, 4, 5, 6].map((index) => `cli ${index}/6`));
        expect(nonGradleShards.flatMap((job) => job.args.slice(1)).some(isCliGradleTest)).toBe(false);
      } else {
        expect(shards.map((job) => job.name)).toEqual([1, 2, 3, 4, 5, 6].map((index) => `${name} ${index}/6`));
      }
      const files = shards.flatMap((job) => job.args.slice(1));
      expect(new Set(files).size).toBe(files.length);
      expect([...files].sort()).toEqual(listTests(packageRoot));
      expect(shards.every((job) => job.command === 'bun' && job.args[0] === 'test' && job.runsBunTest)).toBe(true);
      expect(shards.map((job) => job.expectedFiles)).toEqual(shards.map((job) => job.args.length - 1));
    }
  });

  test('the shards hold every file bun test itself would discover in each sharded package', () => {
    for (const packageRoot of Object.values(shardedPackages)) {
      expect(listTests(packageRoot)).toEqual(bunDiscoveredTests(packageRoot));
    }
  });

  test('the parallel plan keeps every other command of the serial chain unchanged, after the shards', () => {
    const jobs = planJobs(serialChain, { root, shards: 6 });
    const unsharded = jobs.filter((job) => job.cwd === root);
    const shardedCommands = Object.keys(shardedPackages).map((name) => `bun test --cwd packages/${name}`);
    const expected = serialChain.split(' && ').filter((command) => !shardedCommands.includes(command));
    expect(unsharded.map((job) => [job.command, ...job.args].join(' '))).toEqual(expected);
    expect(jobs.slice(0, 12).every((job) => job.cwd !== root)).toBe(true);
  });

  test('a job is named for the package or script it runs, and only bun test jobs are checked for a summary', () => {
    const jobs = planJobs('bun test --cwd packages/pyric-admin && bun run test:chat-template && bun run --cwd packages/ui test && bun test scripts/a.test.ts', { root, shards: 1 });
    expect(jobs.map((job) => job.name)).toEqual(['pyric-admin', 'test:chat-template', 'ui', 'scripts']);
    expect(jobs.map((job) => job.runsBunTest)).toEqual([true, false, false, true]);
  });

  test('the serial plan knows how many files every bun test job runs (#1207)', () => {
    const jobs = planJobs(serialChain, { root, shards: 1 });
    const cli = jobs.find((job) => job.args.join(' ') === 'test --cwd packages/cli');
    expect(cli?.expectedFiles).toBe(listTests(shardedPackages.cli).length);
    const admin = jobs.find((job) => job.args.join(' ') === 'test --cwd packages/pyric-admin');
    expect(admin?.expectedFiles).toBe(bunDiscoveredTests(join(root, 'packages/pyric-admin')).length);
    const scriptsJob = jobs.find((job) => job.name === 'scripts');
    expect(scriptsJob?.expectedFiles).toBe((scriptsJob?.args.length ?? 1) - 1);
    for (const job of jobs.filter((each) => each.runsBunTest)) {
      expect(job.expectedFiles).toBeGreaterThan(0);
    }
  });

  test('a chain the runner cannot run without a shell is refused, and an option with a value is not', () => {
    for (const chain of ['bun test | tee log', 'bun test; bun test', 'FOO=1 bun test', 'bun test "a b"', '', 'bun test &&  && bun test']) {
      expect(() => splitChain(chain)).toThrow();
    }
    expect(splitChain('bun test --timeout=20000 scripts')).toEqual([['bun', 'test', '--timeout=20000', 'scripts']]);
  });
});
