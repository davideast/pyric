import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkOversize,
  countLines,
  findOversizeExemption,
  isGeneratedSource,
  isLineLimitCheckedPath,
  scanLine,
  scanText,
  scanUnifiedDiff,
  verdict,
} from './privacy-generic.ts';

const j = (...parts: string[]): string => parts.join('');
const scriptPath = resolve(import.meta.dir, 'privacy-generic.ts');

function ids(line: string): string[] {
  return scanLine(line, 'diff', 'x:1').map((f) => f.ruleId);
}

describe('privacy-generic hygiene rules', () => {
  test('flags workstation/workspace paths, corp hosts, internal trailers, and discovery tag', () => {
    expect(ids(j('see /', 'usr/', 'local/', 'google/home/user/repo'))).toContain('workstation-path');
    expect(ids(j('/', 'google/', 'src/', 'cloud/user/ws'))).toContain('cloud-workspace-path');
    expect(ids(j('https://box.c.', 'googlers', '.com:8080/'))).toContain('corp-proxy-host');
    expect(ids(j('note #Discovered', 'WithOrion'))).toContain('discovery-tag');
    expect(ids(j('TAG', '=agy'))).toContain('internal-tag');
    expect(ids(j('CONV', '=deadbeef-1234-5678-90ab-cdef00001111'))).toContain('conversation-trailer');
  });

  test('flags non-placeholder secrets and redacts them from snippets', () => {
    const ghp = j('ghp_', 'Ab3kLm9Qr2Vx7Zn4Yp6Ws8Df1Gh5Jk0Cu3Er');
    const pat = j('github_pat_', '11ABCDE0fgHiJkLmNoPqRsTuVwXyZ123456789AbCd');
    const npm = j('npm_', 'Xy9Qw2Er5Ty8Ui1Op4As7Df0Gh3Jk6Lz9Xc2');
    const aws = j('AKIA', 'QWER2TYU9IOP5ASD');
    const gcp = j('AIzaSy', 'BRx4Lm7Qp2Vn9Zk3Yw6Hc8Fj1Gd5Ns_8Q');
    expect(ids(`token=${ghp}`)).toContain('github-token');
    expect(ids(pat)).toContain('github-pat');
    expect(ids(`_authToken=${npm}`)).toEqual(expect.arrayContaining(['npm-token', 'npmrc-auth-token']));
    expect(ids(aws)).toContain('aws-access-key');
    const gcpFindings = scanLine(`apiKey: '${gcp}'`, 'diff', 'x:1');
    expect(gcpFindings.map((f) => f.ruleId)).toEqual(['gcp-api-key']);
    expect(gcpFindings[0]!.snippet).not.toContain(gcp.slice(10));
  });

  test('allows placeholder credentials, npm env vars, bare npmrc mentions, and non-corp hosts', () => {
    const clean = [
      'configure ~/.npmrc and use $npm_config_user_agent or npm_lifecycle_event',
      '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}',
      '//registry.example.test/:_authToken=blocked',
      j('aws=AKIA', 'IOSFODNN7EXAMPLE'),
      j("apiKey: 'AIzaSy", "DemoRobolectricSmokeKey00000000000'"),
      j("apiKey: 'AIzaSy", "FakeKeyForRedactionCheckInTests00'"),
      j('ghp_', '1234567890abcdefghijklmnopqrstuvwxyz'),
      'CONV=abc and TAG=stable are unrelated',
      'https://example.com/google/docs',
    ];
    for (const line of clean) {
      expect(ids(line)).toEqual([]);
    }
  });

  test('does not self-match on its own script or test source', () => {
    expect(scanText(readFileSync(scriptPath, 'utf8'), 'diff', 'script')).toEqual([]);
    expect(scanText(readFileSync(resolve(import.meta.dir, 'privacy-generic.test.ts'), 'utf8'), 'diff', 'test')).toEqual([]);
  });

  test('unified diff ignores removed and context lines and scans destination paths', () => {
    const removed = j('/', 'usr/', 'local/', 'google/home/old');
    const added = j('TAG', '=agy');
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,2 @@',
      ` ${removed}`,
      `-${removed}`,
      `+// ${added}`,
    ].join('\n');
    expect(scanUnifiedDiff(diff).map((f) => f.ruleId)).toEqual(['internal-tag']);
  });
});

describe('privacy-generic line-limit rules', () => {
  const makeFile = (n: number): string => 'x\n'.repeat(n);

  test('path exclusions cover workflows, docs, changelogs, observations, and non-code assets', () => {
    expect(isLineLimitCheckedPath('packages/pyric/src/foo.ts')).toBe(true);
    expect(isLineLimitCheckedPath('scripts/ci/foo.sh')).toBe(true);
    expect(isLineLimitCheckedPath('test/apps/demo/main.js')).toBe(true);
    expect(isLineLimitCheckedPath('.github/workflows/build.yml')).toBe(false);
    expect(isLineLimitCheckedPath('docs/code-conventions.md')).toBe(false);
    expect(isLineLimitCheckedPath('packages/conformance/docs/how-to-run.md')).toBe(false);
    expect(isLineLimitCheckedPath('CHANGELOG.md')).toBe(false);
    expect(isLineLimitCheckedPath('packages/pyric/CHANGELOG.md')).toBe(false);
    expect(isLineLimitCheckedPath('packages/conformance/observations/a.json')).toBe(false);
    expect(isLineLimitCheckedPath('bun.lock')).toBe(false);
  });

  test('countLines and generated-header detection', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('a\nb\n')).toBe(2);
    expect(countLines('a\nb')).toBe(2);
    expect(isGeneratedSource('// GENERATED FILE - do not edit by hand.\nexport const x = 1;\n')).toBe(true);
    expect(isGeneratedSource('// This parser emits generated values.\n')).toBe(false);
  });

  test('rejects oversize adds, boundary crossings, and legacy growth but allows shrinkage/rename/generated', () => {
    const blobs: Record<string, string> = {
      'head:packages/a/new.ts': makeFile(601),
      'head:packages/a/ok.ts': makeFile(600),
      'base:packages/a/cross.ts': makeFile(590),
      'head:packages/a/cross.ts': makeFile(605),
      'base:packages/a/grow.ts': makeFile(800),
      'head:packages/a/grow.ts': makeFile(801),
      'base:packages/a/shrink.ts': makeFile(800),
      'head:packages/a/shrink.ts': makeFile(750),
      'base:packages/a/old.ts': makeFile(700),
      'head:packages/a/renamed.ts': makeFile(700),
      'head:packages/a/gen.ts': `// @generated - do not edit\n${makeFile(900)}`,
    };
    const out = checkOversize(
      [
        { status: 'A', path: 'packages/a/new.ts' },
        { status: 'A', path: 'packages/a/ok.ts' },
        { status: 'M', path: 'packages/a/cross.ts' },
        { status: 'M', path: 'packages/a/grow.ts' },
        { status: 'M', path: 'packages/a/shrink.ts' },
        { status: 'R100', previousPath: 'packages/a/old.ts', path: 'packages/a/renamed.ts' },
        { status: 'A', path: 'packages/a/gen.ts' },
        { status: 'D', path: 'packages/a/deleted.ts' },
      ],
      'base',
      'head',
      (ref, path) => blobs[`${ref}:${path}`] ?? null,
    );
    expect(out.map((f) => `${f.path}:${f.reason}`)).toEqual([
      'packages/a/new.ts:added-over-limit',
      'packages/a/cross.ts:crossed-limit',
      'packages/a/grow.ts:grew-legacy-oversize',
    ]);
  });

  test('Oversize-Exempt requires a real reason and never exempts hygiene failures', () => {
    expect(findOversizeExemption(['Oversize-Exempt:   ', 'Oversize-Exempt: <reason>'])).toBeNull();
    expect(findOversizeExemption(['Oversize-Exempt: bulk fixture pending split'])).toBe(
      'Oversize-Exempt: bulk fixture pending split',
    );
    const oversize = [{ status: 'A', path: 'packages/a.ts', baseLines: null, headLines: 610, reason: 'added-over-limit' as const }];
    expect(verdict({ hygiene: [], oversize, oversizeExemption: 'Oversize-Exempt: ok' }).ok).toBe(true);
    expect(verdict({
      hygiene: [{ ruleId: 'internal-tag', source: 'pr-body', location: 'pr:body:1', snippet: 'x' }],
      oversize,
      oversizeExemption: 'Oversize-Exempt: ok',
    }).ok).toBe(false);
  });
});

describe('privacy-generic end-to-end git invocation', () => {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete (env as Record<string, string | undefined>).GITHUB_ACTIONS;
  delete (env as Record<string, string | undefined>).GITHUB_EVENT_PATH;
  delete (env as Record<string, string | undefined>).PR_TITLE_FILE;
  delete (env as Record<string, string | undefined>).PR_BODY_FILE;

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  }

  test('rejects leaked body/commit and prose exemption, accepts trailer exemption', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pyric-privacy-generic-'));
    try {
      git(dir, ['init', '-q', '-b', 'main']);
      writeFileSync(join(dir, 'base.ts'), 'export const base = 1;\n');
      git(dir, ['add', 'base.ts']);
      git(dir, ['commit', '-qm', 'init']);
      const base = git(dir, ['rev-parse', 'HEAD']);

      writeFileSync(join(dir, 'big.ts'), 'export const n = 1;\n'.repeat(602));
      git(dir, ['add', 'big.ts']);
      git(dir, ['commit', '-qm', 'add big\n\nOversize-Exempt: prose only\n\nTrailing paragraph breaks trailer block.']);
      const proseHead = git(dir, ['rev-parse', 'HEAD']);

      const bodyFile = join(dir, 'body.txt');
      writeFileSync(bodyFile, j('see /', 'usr/', 'local/', 'google/home/x\n'));
      const fail = spawnSync('bun', [scriptPath, base, proseHead], {
        cwd: dir,
        env: { ...env, PR_BODY_FILE: bodyFile },
        encoding: 'utf8',
      });
      expect(fail.status).toBe(1);
      expect(fail.stdout).toContain('workstation-path');
      expect(fail.stdout).toContain('added-over-limit');

      git(dir, ['commit', '--amend', '-qm', 'add big\n\nOversize-Exempt: intentional large table']);
      const okHead = git(dir, ['rev-parse', 'HEAD']);
      writeFileSync(bodyFile, 'clean body\n');
      const pass = spawnSync('bun', [scriptPath, base, okHead], {
        cwd: dir,
        env: { ...env, PR_BODY_FILE: bodyFile },
        encoding: 'utf8',
      });
      expect(pass.status).toBe(0);
      expect(pass.stdout).toContain('EXEMPT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
