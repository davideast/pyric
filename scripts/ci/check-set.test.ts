import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DOCS_CONTENT_READER_TESTS,
  requiresPackagingProof,
  RULES_DATA_READERS_OUTSIDE_PACKAGES,
  RULES_ONLY_PROOF,
  selectPrCheckSet,
  selectShadowCheckSet,
  type ChangedPath,
  type CheckSetInput,
  type PrCheckSet,
} from './check-set.ts';
import { runDocsContentTests } from './docs-tests.ts';

const changed = (path: string, previousPath?: string): ChangedPath => ({ path, previousPath });

describe('PR check-set selection', () => {
  test('uses the release proof only when every changed path has a release contract', () => {
    expect(selectPrCheckSet({
      event: 'pull_request',
      labels: [],
      paths: [changed('scripts/publish-alpha.sh')],
    })).toBe('release-only');
  });

  test('uses the docs proof only for authored Markdown content and internal repo docs', () => {
    expect(selectPrCheckSet({
      event: 'pull_request',
      labels: [],
      paths: [changed('packages/site-docs/src/content/get-started.md')],
    })).toBe('docs-only');
    expect(selectPrCheckSet({
      event: 'pull_request',
      labels: [],
      paths: [changed('PRIORITIES.md')],
    })).toBe('docs-only');
    expect(selectPrCheckSet({
      event: 'pull_request',
      labels: [],
      paths: [changed('CONTEXT.md'), changed('AGENTS.md')],
    })).toBe('docs-only');
    expect(selectPrCheckSet({
      event: 'pull_request',
      labels: [],
      paths: [changed('.github/pull_request_template.md')],
    })).toBe('docs-only');
  });

  test.each([
    ['mixed release and docs', [changed('scripts/publish-alpha.sh'), changed('packages/site-docs/src/content/get-started.md')]],
    ['non-Markdown docs file', [changed('packages/site-docs/src/content/component.ts')]],
    ['published README', [changed('README.md')]],
    ['untested release wrapper', [changed('scripts/prepare-release.sh')]],
    ['unknown file', [changed('new-area/config.txt')]],
    ['rename into an exemption', [changed('scripts/publish-alpha.sh', 'scripts/old-publisher.sh')]],
  ])('falls back to full CI for %s', (_name, paths) => {
    expect(selectPrCheckSet({ event: 'pull_request', labels: [], paths })).toBe('full');
  });

  test('full-proof labels and non-PR events always select full CI', () => {
    const paths = [changed('scripts/publish-alpha.sh')];
    expect(selectPrCheckSet({ event: 'pull_request', labels: ['ci-full'], paths })).toBe('full');
    expect(selectPrCheckSet({ event: 'pull_request', labels: ['ci-packaging'], paths })).toBe('full');
    expect(selectPrCheckSet({ event: 'push', labels: [], paths })).toBe('full');
  });

  test('a merge group selects full CI even when every path would take a fast path', () => {
    for (const path of ['scripts/publish-alpha.sh', 'PRIORITIES.md']) {
      expect(selectPrCheckSet({ event: 'merge_group', labels: [], paths: [changed(path)] })).toBe('full');
    }
  });

  test('adding any non-exempt path revokes an exemption', () => {
    const exemptSets: ChangedPath[][] = [
      [changed('scripts/publish-alpha.sh')],
      [changed('packages/site-docs/src/content/overview.md')],
    ];
    for (const paths of exemptSets) {
      expect(selectPrCheckSet({
        event: 'pull_request',
        labels: [],
        paths: [...paths, changed('package.json')],
      })).toBe('full');
    }
  });
});

describe('packaging proof selection', () => {
  test('a scaffolder change requires it, with no label', () => {
    // The case that shipped broken: #580 edited the scaffolded vite config and
    // the packaging gate, which asserts that file's shape, never ran.
    expect(requiresPackagingProof([changed('packages/create-pyric/src/templates.ts')])).toBe(true);
  });

  test('a published package manifest requires it', () => {
    expect(requiresPackagingProof([changed('packages/cli/package.json')])).toBe(true);
    expect(requiresPackagingProof([changed('packages/pyric/package.json')])).toBe(true);
  });

  test('the packaging scripts themselves require it', () => {
    for (const path of [
      'scripts/packaging-test.sh',
      'scripts/install-matrix.sh',
      'scripts/lib/package-artifact-manifest.ts',
      'scripts/packed-cli-smoke.mjs',
      'scripts/packed-mcp-smoke.mjs',
      'scripts/packed-resolution-smoke.mjs',
      'scripts/audit-packed-cli.mjs',
    ]) {
      expect(requiresPackagingProof([changed(path)])).toBe(true);
    }
  });

  test('a CLI bin or command flag change requires it, with no label', () => {
    // PR #2498 edited packages/cli/src/cli/seed-from-live.ts, skipped the
    // packaging gate on the PR, and broke packed-cli-smoke.mjs on main.
    expect(requiresPackagingProof([changed('packages/cli/src/cli/seed-from-live.ts')])).toBe(true);
    expect(requiresPackagingProof([changed('packages/cli/bin/pyric.js')])).toBe(true);
  });

  test('ordinary source and doc changes do not', () => {
    expect(requiresPackagingProof([
      changed('packages/cli/src/serve/namespace.ts'),
      changed('packages/site-docs/src/content/overview.md'),
      changed('package.json'),
    ])).toBe(false);
  });

  test('a rename counts on either side', () => {
    expect(requiresPackagingProof([
      changed('packages/cli/src/moved.ts', 'packages/create-pyric/src/templates.ts'),
    ])).toBe(true);
  });

  test('one qualifying path among many is enough', () => {
    expect(requiresPackagingProof([
      changed('README.md'),
      changed('packages/create-pyric/src/templates.ts'),
    ])).toBe(true);
  });
});

describe('rules-only shadow selection', () => {
  const pr = (paths: ChangedPath[], labels: string[] = []): CheckSetInput => ({ event: 'pull_request', labels, paths });
  const rulesOnlySets: Array<[string, ChangedPath[]]> = [
    ['rules engine source', [changed('packages/rules/src/simulator/evaluation-builtins.ts')]],
    ['rules package test', [changed('packages/rules/test/simulator/lookup-path.test.ts')]],
    ['rules-language snapshot', [changed('packages/conformance/rules-language/firestore.json')]],
    ['rules corpus case', [changed('packages/conformance/rules-corpus/firestore/astral-range-matches.ts')]],
    ['rules observations', [
      changed('packages/conformance/observations/firestore-rules/rules-firestore-astral-range-matches.json'),
      changed('packages/conformance/observations/storage-rules/x.json'),
      changed('packages/conformance/observations/rtdb-rules/x.json'),
    ]],
    ['Storage rules exception and scorecard baselines', [
      changed('packages/conformance/storage-rules-exceptions/x.json'),
      changed('packages/conformance/baselines/firestore-rules-scorecard/_universe.json'),
      changed('packages/conformance/baselines/firestore-rules-scorecard/firestore.operator.add.json'),
      changed('packages/conformance/baselines/storage-rules-scorecard/storage.operator.add.json'),
      changed('packages/conformance/baselines/rtdb-rules-scorecard/rtdb.operator.add.json'),
    ]],
    ['rename inside the rules package', [changed('packages/rules/src/new.ts', 'packages/rules/src/old.ts')]],
  ];

  test.each(rulesOnlySets)('picks rules-only for a %s change, while the gating set stays full', (_name, paths) => {
    expect(selectShadowCheckSet(pr(paths))).toBe('rules-only');
    expect(selectPrCheckSet(pr(paths))).toBe('full');
  });

  test.each([
    ['pyric', 'packages/pyric/src/firestore/index.ts'],
    ['cli', 'packages/cli/src/serve/rules.ts'],
    ['a workflow', '.github/workflows/build.yml'],
    ['the CI planner', 'scripts/ci/plan.ts'],
    ['conformance code', 'packages/conformance/src/firestore-rules-scorecard.ts'],
    ['assurance node counts', 'packages/conformance/assurance-node-counts/firestore-rules/2600.json'],
    ['another service observation', 'packages/conformance/observations/firestore/x.json'],
    ['the root manifest', 'package.json'],
  ])('does not pick rules-only when the change also touches %s', (_name, path) => {
    const paths = [changed('packages/rules/src/simulator/evaluation-builtins.ts'), changed(path)];
    expect(selectShadowCheckSet(pr(paths))).toBe('none');
  });

  test('a rules package manifest needs the packaging proof, so it is not rules-only', () => {
    expect(selectShadowCheckSet(pr([changed('packages/rules/package.json')]))).toBe('none');
    expect(selectShadowCheckSet(pr([changed('packages/rules/src/index.ts'), changed('packages/rules/package.json')]))).toBe('none');
  });

  test('a lockfile change beside a rules change is not rules-only', () => {
    expect(selectShadowCheckSet(pr([changed('packages/rules/src/index.ts'), changed('bun.lock')]))).toBe('none');
  });

  test('a rename into the rules package from outside it is not rules-only', () => {
    expect(selectShadowCheckSet(pr([changed('packages/rules/src/moved.ts', 'packages/pyric/src/moved.ts')]))).toBe('none');
  });

  test('an empty change, full-proof labels and non-PR events record none', () => {
    const paths = [changed('packages/rules/src/index.ts')];
    expect(selectShadowCheckSet(pr([]))).toBe('none');
    expect(selectShadowCheckSet(pr(paths, ['ci-full']))).toBe('none');
    expect(selectShadowCheckSet(pr(paths, ['ci-packaging']))).toBe('none');
    for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch'] as const) {
      expect(selectShadowCheckSet({ event, labels: [], paths })).toBe('none');
    }
  });

  test('the gating selection is unchanged for every case the selection tests cover', () => {
    const cases: Array<[CheckSetInput, PrCheckSet]> = [
      [pr([changed('scripts/publish-alpha.sh')]), 'release-only'],
      [pr([changed('packages/site-docs/src/content/get-started.md')]), 'docs-only'],
      [pr([changed('PRIORITIES.md')]), 'docs-only'],
      [pr([changed('CONTEXT.md'), changed('AGENTS.md')]), 'docs-only'],
      [pr([changed('.github/pull_request_template.md')]), 'docs-only'],
      [pr([changed('scripts/publish-alpha.sh'), changed('packages/site-docs/src/content/get-started.md')]), 'full'],
      [pr([changed('packages/site-docs/src/content/component.ts')]), 'full'],
      [pr([changed('README.md')]), 'full'],
      [pr([changed('scripts/prepare-release.sh')]), 'full'],
      [pr([changed('new-area/config.txt')]), 'full'],
      [pr([changed('scripts/publish-alpha.sh', 'scripts/old-publisher.sh')]), 'full'],
      [pr([changed('scripts/publish-alpha.sh')], ['ci-full']), 'full'],
      [pr([changed('scripts/publish-alpha.sh')], ['ci-packaging']), 'full'],
      [{ event: 'push', labels: [], paths: [changed('scripts/publish-alpha.sh')] }, 'full'],
      [{ event: 'merge_group', labels: [], paths: [changed('scripts/publish-alpha.sh')] }, 'full'],
      [{ event: 'merge_group', labels: [], paths: [changed('PRIORITIES.md')] }, 'full'],
      [pr([changed('scripts/publish-alpha.sh'), changed('package.json')]), 'full'],
      [pr([changed('packages/site-docs/src/content/overview.md'), changed('package.json')]), 'full'],
    ];
    for (const [input, gating] of cases) {
      expect(selectPrCheckSet(input)).toBe(gating);
      expect(selectShadowCheckSet(input)).toBe('none');
    }
  });

  test('every file the rules-only proof names exists', () => {
    const root = resolve(import.meta.dir, '../..');
    const files = RULES_ONLY_PROOF.flatMap((command) => command.split(' ').filter((word) => word.endsWith('.ts')));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(existsSync(resolve(root, file))).toBe(true);
    const scriptsOf = (dir: string) =>
      (JSON.parse(readFileSync(resolve(root, dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scriptsOf('.')['compat:rules-score']).toBeDefined();
    expect(scriptsOf('packages/rules').typecheck).toBeDefined();
    expect(scriptsOf('packages/rules').build).toBeDefined();
  });

  test('every test outside the rules and conformance packages that reads rules data is in the proof', () => {
    const root = resolve(import.meta.dir, '../..');
    // An import or path literal naming the rules corpus or language data, or
    // a path joined from 'observations' and a '<service>-rules' segment.
    const namesRulesData = /['"`][^'"`]*(rules-corpus|rules-language|storage-rules-exceptions|rules-scorecard\/)[^'"`]*['"`]/;
    const joinsRulesObservations = /'observations',\s*'(firestore|storage|rtdb)-rules'/;
    const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);
    const readers = [...new Bun.Glob('packages/*/test/**/*.test.ts').scanSync({ cwd: root })]
      .filter((file) => !/^packages\/(rules|conformance)\//.test(file))
      .filter((file) => readFileSync(resolve(root, file), 'utf8').split('\n')
        .some((line) => !isComment(line) && (namesRulesData.test(line) || joinsRulesObservations.test(line))))
      .sort();
    expect(readers).toEqual([...RULES_DATA_READERS_OUTSIDE_PACKAGES].sort());
  });
});

function isDocsContentReaderSource(source: string): boolean {
  const isComment = (line: string): boolean => /^\s*(\/\/|\*|\/\*)/.test(line);
  const namesDocsContent = /site-docs\/src\/content|['"`]site-docs['"`]\s*,\s*['"`]src['"`]\s*,\s*['"`]content['"`]/;
  const readsFilesystem = /\b(readFileSync|readdirSync|readFile|readdir|Bun\.file|Glob)\b/;
  const nonCommentLines = source.split('\n').filter((line) => !isComment(line));
  const referencesDocsContent = nonCommentLines.some((line) => namesDocsContent.test(line));
  if (!referencesDocsContent) {
    return false;
  }
  return nonCommentLines.some((line) => readsFilesystem.test(line));
}

describe('docs-only content reader tests (#2111)', () => {
  test('every test in the repository that reads site-docs/src/content is in DOCS_CONTENT_READER_TESTS', () => {
    const root = resolve(import.meta.dir, '../..');
    for (const file of DOCS_CONTENT_READER_TESTS) {
      expect(existsSync(resolve(root, file))).toBe(true);
    }
    expect(DOCS_CONTENT_READER_TESTS).toContain('packages/cli/test/docs-production-claims.test.ts');
    expect(DOCS_CONTENT_READER_TESTS).toContain('packages/rules/test/modules/docs-examples.test.ts');
    expect(DOCS_CONTENT_READER_TESTS).toContain('packages/rules/test/stdlib-modules.test.ts');

    const globs = [
      'packages/*/test/**/*.test.{ts,mjs}',
      'scripts/**/*.test.{ts,mjs}',
      'test/**/*.test.{ts,mjs}',
    ];
    const candidates = new Set<string>();
    for (const pattern of globs) {
      for (const file of new Bun.Glob(pattern).scanSync({ cwd: root })) {
        if (file === 'scripts/ci/check-set.test.ts') continue;
        if (file.split('/').includes('node_modules')) continue;
        candidates.add(file);
      }
    }
    const readers = [...candidates]
      .filter((file) => isDocsContentReaderSource(readFileSync(resolve(root, file), 'utf8')))
      .sort();
    expect(readers).toEqual([...DOCS_CONTENT_READER_TESTS].sort());
  });

  test('completeness detector catches repo-rooted, relative, and segmented paths while ignoring comments and pure string tables', () => {
    expect(isDocsContentReaderSource(
      "import { readFileSync } from 'node:fs';\nreadFileSync('packages/site-docs/src/content/build/cloud-storage.md', 'utf8');",
    )).toBe(true);
    expect(isDocsContentReaderSource(
      "import { readFileSync } from 'node:fs';\nconst p = join(dir, '../../../site-docs/src/content/secure/guide.md');",
    )).toBe(true);
    expect(isDocsContentReaderSource(
      "import { readdirSync } from 'node:fs';\nreaddirSync(join(root, 'site-docs', 'src', 'content'));",
    )).toBe(true);
    expect(isDocsContentReaderSource(
      "// See packages/site-docs/src/content/build/cloud-storage.md\nreadFileSync('other.txt', 'utf8');",
    )).toBe(false);
    expect(isDocsContentReaderSource(
      "expect(isInsideBoundary('packages/site-docs/src/content/secure/simulate-and-lint.md')).toBe(false);",
    )).toBe(false);
  });

  test('runDocsContentTests invokes every docs-content reader test and propagates failure exit codes', async () => {
    const calls: Array<{ args: string[]; suite: string }> = [];
    const code = await runDocsContentTests(async (options) => {
      calls.push({ args: options.args, suite: options.suite });
      return 1;
    });
    expect(code).toBe(1);
    expect(calls).toEqual([
      {
        args: [...DOCS_CONTENT_READER_TESTS],
        suite: 'docs-tests',
      },
    ]);
  });
});
