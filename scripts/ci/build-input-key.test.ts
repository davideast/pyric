import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const script = resolve(import.meta.dir, 'build-input-key.sh');

let repo: string;

function git(...args: string[]): void {
  const run = Bun.spawnSync(['git', ...args], { cwd: repo });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
}

function write(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function keys(): { packages: string; site: string } {
  const run = Bun.spawnSync(['bash', script], { cwd: repo });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  const out = run.stdout.toString();
  return {
    packages: /^packages-key=(\w+)$/m.exec(out)![1]!,
    site: /^site-key=(\w+)$/m.exec(out)![1]!,
  };
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'build-input-key-'));
  git('init', '-q');
  write('packages/lib/src/index.ts', 'export const a = 1;\n');
  write('packages/lib/test/index.test.ts', 'test\n');
  write('packages/lib/test/unit/deep/nested.test.ts', 'nested\n');
  write('packages/lib/test/fixtures/data.json', '{}\n');
  write('scripts/build.sh', '#!/bin/sh\n');
  write('scripts/build-site.sh', '#!/bin/sh\n');
  write('scripts/site/page.ts', 'site\n');
  write('bun.lock', 'lock\n');
  // Stands in for the conformance projection's line finder: it reports the
  // line the evidence link to the one cited test file points at.
  write('packages/conformance/src/test-line-anchors.ts', [
    "import { readFileSync } from 'node:fs';",
    "const lines = readFileSync('packages/lib/test/cited.test.ts', 'utf8').split('\\n');",
    "console.log(`lib#M1\\tpackages/lib/test/cited.test.ts\\t${lines.findIndex((line) => line.includes('lib#M1')) + 1}`);",
    '',
  ].join('\n'));
  write('packages/lib/test/cited.test.ts', "test('lib#M1 reads the thing')\n");
  git('add', '-A');
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('build input key', () => {
  test('a test-only edit leaves both keys unchanged', () => {
    const before = keys();
    write('packages/lib/test/index.test.ts', 'edited\n');
    write('packages/lib/test/unit/deep/nested.test.ts', 'edited nested\n');
    write('packages/lib/test/fixtures/data.json', '{"edited":true}\n');
    git('add', '-A');
    expect(keys()).toEqual(before);
  });

  test('moving a line the conformance projection links to changes both keys', () => {
    const before = keys();
    write('packages/lib/test/cited.test.ts', "// a new first line\ntest('lib#M1 reads the thing')\n");
    git('add', '-A');
    const after = keys();
    expect(after.packages).not.toBe(before.packages);
    expect(after.site).not.toBe(before.site);
  });

  test('editing a cited test file below the linked line leaves both keys unchanged', () => {
    const before = keys();
    write('packages/lib/test/cited.test.ts', "// a new first line\ntest('lib#M1 reads the thing')\ntest('another case')\n");
    git('add', '-A');
    expect(keys()).toEqual(before);
  });

  test('the keys are not computed when the cited test lines cannot be listed, or the list is empty', () => {
    const finder = join(repo, 'packages/conformance/src/test-line-anchors.ts');
    const source = readFileSync(finder, 'utf8');
    try {
      for (const broken of ['process.exit(3);\n', '// prints nothing\n']) {
        writeFileSync(finder, broken);
        const run = Bun.spawnSync(['bash', script], { cwd: repo });
        expect(run.exitCode).not.toBe(0);
      }
    } finally {
      writeFileSync(finder, source);
    }
  });

  test('a source edit changes both keys', () => {
    const before = keys();
    write('packages/lib/src/index.ts', 'export const a = 2;\n');
    git('add', '-A');
    const after = keys();
    expect(after.packages).not.toBe(before.packages);
    expect(after.site).not.toBe(before.site);
  });

  test('on a clean tree with no untracked files, both keys match the tracked-only sha256sum pipeline', () => {
    const trackedOnlyKey = (pathspecs: string[]): string => {
      const listed = Bun.spawnSync(['git', 'ls-files', '-z', '--', ...pathspecs], { cwd: repo });
      if (listed.exitCode !== 0) throw new Error(listed.stderr.toString());
      const files = listed.stdout
        .toString()
        .split('\0')
        .filter((entry) => entry.length > 0)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const hashed = Bun.spawnSync(['sha256sum', ...files], { cwd: repo });
      if (hashed.exitCode !== 0) throw new Error(hashed.stderr.toString());
      const treeHash = createHash('sha256').update(hashed.stdout).digest('hex');
      const anchorsRun = Bun.spawnSync(['bun', 'packages/conformance/src/test-line-anchors.ts'], { cwd: repo });
      if (anchorsRun.exitCode !== 0) throw new Error(anchorsRun.stderr.toString());
      const anchorsHash = createHash('sha256').update(anchorsRun.stdout).digest('hex');
      return createHash('sha256').update(`${treeHash} ${anchorsHash}`).digest('hex');
    };

    const actual = keys();
    expect(actual.packages).toBe(
      trackedOnlyKey([
        'packages/',
        ':(glob,exclude)packages/*/test/**',
        ':!packages/playground',
        ':!packages/site-docs',
        'scripts/build.sh',
        'bun.lock',
      ]),
    );
    expect(actual.site).toBe(
      trackedOnlyKey([
        'packages/',
        ':(glob,exclude)packages/*/test/**',
        ':!packages/playground',
        'scripts/build.sh',
        'scripts/build-site.sh',
        'scripts/site/',
        'bun.lock',
      ]),
    );
  });

  test('an untracked non-ignored file under packages/ changes both keys, while an ignored or test file does not', () => {
    write('.gitignore', '*.ignored\npackages/lib/dist/\n');
    git('add', '.gitignore');
    const before = keys();

    // Ignored files under packages/ must not change either key.
    write('packages/lib/src/local.ignored', 'ignore me\n');
    write('packages/lib/dist/index.js', 'compiled\n');
    expect(keys()).toEqual(before);

    // Untracked test files under packages/*/test/** remain excluded.
    write('packages/lib/test/untracked.test.ts', 'test\n');
    expect(keys()).toEqual(before);

    // Untracked non-ignored source file under packages/ changes both keys.
    write('packages/lib/src/untracked.ts', 'export const b = 1;\n');
    try {
      const after = keys();
      expect(after.packages).not.toBe(before.packages);
      expect(after.site).not.toBe(before.site);
    } finally {
      rmSync(join(repo, 'packages/lib/src/untracked.ts'), { force: true });
      rmSync(join(repo, 'packages/lib/src/local.ignored'), { force: true });
      rmSync(join(repo, 'packages/lib/dist'), { recursive: true, force: true });
      rmSync(join(repo, 'packages/lib/test/untracked.test.ts'), { force: true });
    }
    expect(keys()).toEqual(before);
  });

  test('a tracked file deleted in the worktree is hashed cleanly without crashing and changes both keys', () => {
    const target = join(repo, 'packages/lib/src/index.ts');
    const original = readFileSync(target, 'utf8');
    const before = keys();

    rmSync(target);
    try {
      const after = keys();
      expect(after.packages).not.toBe(before.packages);
      expect(after.site).not.toBe(before.site);
    } finally {
      writeFileSync(target, original);
    }
    expect(keys()).toEqual(before);
  });
});
