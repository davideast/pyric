import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  defaultCommandRunner,
  mirrorSwiftPackage,
  parseCliArgs,
  type CommandInvocation,
  type CommandResult,
} from './mirror-swift-package.ts';
import {
  extractSwiftLibraryProducts,
  isValidSemverTag,
  MIRROR_REPO_HTTPS_URL,
  renderMirrorReadme,
  SOURCE_REPO_HTTPS_URL,
  validateSemverTag,
} from './mirror-swift-readme.ts';
import {
  createMirrorStagingDir,
  isAllowlistedMirrorStagingChild,
  MIRROR_OWNER_MARKER,
  removeMirrorStagingDir,
  resolveMirrorStagingParent,
} from './mirror-swift-staging.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const SAMPLE_TAG = 'v0.1.0-alpha.39';
const createdTestDirs: string[] = [];

function allocTestDir(prefix: string): string {
  const dir = createMirrorStagingDir(prefix);
  createdTestDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdTestDirs.length > 0) {
    const dir = createdTestDirs.pop();
    if (dir === undefined || !existsSync(dir)) {
      continue;
    }
    const markerPath = join(dir, MIRROR_OWNER_MARKER);
    if (!existsSync(markerPath)) {
      writeFileSync(markerPath, `${String(process.pid)}\n`, 'utf8');
    }
    removeMirrorStagingDir(dir);
  }
});

function runGit(args: readonly string[]): string {
  const res = spawnSync('git', [...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${String(res.status)}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

function initBareRepo(dir: string): void {
  runGit(['init', '--bare', dir]);
}

function listBareRefs(bareDir: string): string[] {
  const res = spawnSync('git', ['--git-dir', bareDir, 'show-ref'], { encoding: 'utf8' });
  if (res.status === 1 && res.stdout.trim() === '') {
    return [];
  }
  if (res.status !== 0) {
    throw new Error(`git show-ref failed (${String(res.status)}): ${res.stderr}`);
  }
  return res.stdout
    .trim()
    .split('\n')
    .filter((line) => line.length > 0);
}

function createSyntheticSourceRepo(rootDir: string): { firstCommit: string; secondCommit: string } {
  runGit(['init', '-b', 'main', rootDir]);
  const identity = ['-c', 'user.name=Test Bot', '-c', 'user.email=test@example.com'];

  const writeFile = (relPath: string, content: string): void => {
    const full = join(rootDir, relPath);
    mkdirSync(resolve(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };

  writeFile('LICENSE', 'Apache License 2.0\n');
  writeFile(
    'packages/swift-client/Package.swift',
    [
      '// swift-tools-version: 6.0',
      'import PackageDescription',
      'let package = Package(',
      '    name: "PyricFirestore",',
      '    products: [',
      '        .library(name: "PyricFirestore", targets: ["PyricFirestore"]),',
      '    ],',
      '    targets: [',
      '        .target(name: "PyricFirestore"),',
      '    ]',
      ')',
      '',
    ].join('\n'),
  );
  writeFile('packages/swift-client/Sources/PyricFirestore/Core.swift', 'public enum Core {}\n');
  writeFile('packages/swift-client/Sources/PyricFirestore/RemovedLater.swift', 'public enum Legacy {}\n');

  runGit(['-C', rootDir, 'add', '-A']);
  runGit(['-C', rootDir, ...identity, 'commit', '-m', 'Initial swift client']);
  const firstCommit = runGit(['-C', rootDir, 'rev-parse', 'HEAD']);

  unlinkSync(join(rootDir, 'packages/swift-client/Sources/PyricFirestore/RemovedLater.swift'));
  writeFile('packages/swift-client/Sources/PyricFirestore/AddedLater.swift', 'public enum Fresh {}\n');
  runGit(['-C', rootDir, 'add', '-A']);
  runGit(['-C', rootDir, ...identity, 'commit', '-m', 'Update swift client files']);
  const secondCommit = runGit(['-C', rootDir, 'rev-parse', 'HEAD']);

  return { firstCommit, secondCommit };
}

function probeSwiftPackageToolchain(): { ok: boolean; detail: string } {
  const probe = spawnSync('swift', ['package', '--version'], { encoding: 'utf8' });
  if (probe.error === undefined && probe.status === 0) {
    return { ok: true, detail: probe.stdout.trim() };
  }
  const detail = [probe.error?.message, probe.stderr?.trim(), probe.stdout?.trim()]
    .filter(Boolean)
    .join(' | ');
  return { ok: false, detail: detail || `exit=${String(probe.status)}` };
}

describe('SemVer tag validation and CLI argument parsing', () => {
  test('accepts lockstep SemVer tags and rejects rules-v* or invalid tags', () => {
    expect(isValidSemverTag('v0.1.0-alpha.39')).toBe(true);
    expect(isValidSemverTag('v1.0.0')).toBe(true);
    expect(isValidSemverTag('v2.3.4-rc.1')).toBe(true);

    expect(isValidSemverTag('rules-v0.1.2')).toBe(false);
    expect(isValidSemverTag('latest')).toBe(false);
    expect(isValidSemverTag('0.1.0')).toBe(false);
    expect(isValidSemverTag('v0.1')).toBe(false);
    expect(isValidSemverTag('v0.1.0-')).toBe(false);
    expect(isValidSemverTag('v0.1.0-alpha..1')).toBe(false);
    expect(isValidSemverTag('')).toBe(false);

    expect(validateSemverTag('v0.1.0-alpha.39')).toBe('v0.1.0-alpha.39');
    expect(() => validateSemverTag('rules-v0.1.2')).toThrow(/Invalid SwiftPM SemVer tag/);
    expect(() => validateSemverTag('latest')).toThrow(/Invalid SwiftPM SemVer tag/);
  });

  test('parseCliArgs parses flags and rejects invalid tags', () => {
    const parsed = parseCliArgs([
      '--source-ref',
      SAMPLE_TAG,
      '--tag',
      SAMPLE_TAG,
      '--mirror-url',
      MIRROR_REPO_HTTPS_URL,
      '--mirror-branch',
      'main',
      '--verify-swift',
      '--run-swift-tests',
      '--dry-run',
    ]);
    expect(parsed.sourceRef).toBe(SAMPLE_TAG);
    expect(parsed.tag).toBe(SAMPLE_TAG);
    expect(parsed.mirrorUrl).toBe(MIRROR_REPO_HTTPS_URL);
    expect(parsed.mirrorBranch).toBe('main');
    expect(parsed.verifySwift).toBe(true);
    expect(parsed.runSwiftTests).toBe(true);
    expect(parsed.dryRun).toBe(true);

    expect(() => parseCliArgs(['--tag', 'rules-v0.1.2'])).toThrow(/Invalid SwiftPM SemVer tag/);
    expect(() => parseCliArgs(['--unknown-flag'])).toThrow(/Unknown argument/);
  });
});

describe('README rendering and product extraction', () => {
  test('extracts library products and renders deterministic mirror README', () => {
    const packageSwift = readFileSync(join(REPO_ROOT, 'packages/swift-client/Package.swift'), 'utf8');
    const products = extractSwiftLibraryProducts(packageSwift);
    expect(products).toContain('PyricFirestore');
    expect(products).toContain('FirebaseAuth');
    expect(products).toContain('PyricDatabase');

    const readme = renderMirrorReadme({
      sourceRef: SAMPLE_TAG,
      sourceCommit: 'd0d471dcc0f8a057e3848e44ccf87ce23eb56a25',
      tag: SAMPLE_TAG,
      products,
    });
    expect(readme).toContain(MIRROR_REPO_HTTPS_URL);
    expect(readme).toContain(SOURCE_REPO_HTTPS_URL);
    expect(readme).toContain('from: "0.1.0-alpha.39"');
    expect(readme).toContain('d0d471dcc0f8a057e3848e44ccf87ce23eb56a25');
    expect(readme).toContain('Xcode');

    const withUpstream = renderMirrorReadme({
      sourceRef: 'main',
      sourceCommit: 'd0d471dcc0f8a057e3848e44ccf87ce23eb56a25',
      products: ['PyricFirestore'],
      upstreamReadme: '## Upstream Notes\n\nExtra package documentation.\n',
    });
    expect(withUpstream).toContain('branch: "main"');
    expect(withUpstream).toContain('## Upstream Notes');
  });
});

describe('Rule #9 safe staging directory guard', () => {
  test('creates owned dir under ~/.cache/pyric-swift-mirror and refuses unsafe deletions', () => {
    const ownedDir = allocTestDir('guard-test-');
    expect(isAllowlistedMirrorStagingChild(ownedDir)).toBe(true);
    expect(existsSync(join(ownedDir, MIRROR_OWNER_MARKER))).toBe(true);

    // Refuses protected paths.
    expect(removeMirrorStagingDir('/')).toBe(false);
    expect(removeMirrorStagingDir('/tmp')).toBe(false);
    expect(removeMirrorStagingDir(tmpdir())).toBe(false);
    expect(removeMirrorStagingDir(homedir())).toBe(false);
    expect(removeMirrorStagingDir(resolveMirrorStagingParent())).toBe(false);

    // Refuses an allowlisted directory that is missing the ownership marker.
    unlinkSync(join(ownedDir, MIRROR_OWNER_MARKER));
    expect(removeMirrorStagingDir(ownedDir)).toBe(false);
    expect(existsSync(ownedDir)).toBe(true);

    // Refuses a symlinked ownership marker.
    const targetFile = join(ownedDir, 'dummy-marker');
    writeFileSync(targetFile, '123\n', 'utf8');
    symlinkSync(targetFile, join(ownedDir, MIRROR_OWNER_MARKER));
    expect(removeMirrorStagingDir(ownedDir)).toBe(false);
    expect(existsSync(ownedDir)).toBe(true);

    // Refuses a symlinked child directory inside the allowlisted parent.
    const symlinkChild = join(resolveMirrorStagingParent(), `symlink-guard-${String(process.pid)}`);
    symlinkSync(ownedDir, symlinkChild);
    try {
      expect(removeMirrorStagingDir(symlinkChild)).toBe(false);
      expect(existsSync(ownedDir)).toBe(true);
    } finally {
      unlinkSync(symlinkChild);
    }

    // Succeeds once a regular ownership marker file is restored.
    unlinkSync(join(ownedDir, MIRROR_OWNER_MARKER));
    writeFileSync(join(ownedDir, MIRROR_OWNER_MARKER), `${String(process.pid)}\n`, 'utf8');
    expect(removeMirrorStagingDir(ownedDir)).toBe(true);
    expect(existsSync(ownedDir)).toBe(false);
  });
});

describe('End-to-end bare-repo mirroring, idempotency, and tag immutability', () => {
  test(
    'mirrors packages/swift-client to root, tags v0.1.0-alpha.39, is idempotent, and rejects moving tags',
    () => {
    const harnessDir = allocTestDir('e2e-bare-');
    const bareMirror = join(harnessDir, 'pyric-swift.git');
    initBareRepo(bareMirror);

    const sourceRef = runGit(['-C', REPO_ROOT, 'rev-parse', '--verify', 'HEAD^{commit}']);
    const firstRun = mirrorSwiftPackage({
      sourceRepo: REPO_ROOT,
      sourceRef,
      tag: SAMPLE_TAG,
      mirrorUrl: bareMirror,
      mirrorBranch: 'main',
      verifySwift: false,
      runSwiftTests: false,
      dryRun: false,
    });

    expect(firstRun.commitCreated).toBe(true);
    expect(firstRun.tagStatus).toBe('created');
    expect(firstRun.pushed).toBe(true);
    expect(firstRun.pushedRefspecs).toEqual([
      'refs/heads/main:refs/heads/main',
      `refs/tags/${SAMPLE_TAG}:refs/tags/${SAMPLE_TAG}`,
    ]);

    const mirrorFiles = runGit(['--git-dir', bareMirror, 'ls-tree', '-r', '--name-only', 'main']).split('\n');
    expect(mirrorFiles).toContain('Package.swift');
    expect(mirrorFiles).toContain('LICENSE');
    expect(mirrorFiles).toContain('README.md');
    expect(mirrorFiles.some((file) => file.startsWith('Sources/'))).toBe(true);
    expect(mirrorFiles.some((file) => file.startsWith('packages/'))).toBe(false);

    const mirroredTagCommit = runGit(['--git-dir', bareMirror, 'rev-parse', `refs/tags/${SAMPLE_TAG}^{commit}`]);
    expect(mirroredTagCommit).toBe(firstRun.targetCommit);

    // Second run with the same source ref and tag is a clean idempotent no-op.
    const secondRun = mirrorSwiftPackage({
      sourceRepo: REPO_ROOT,
      sourceRef,
      tag: SAMPLE_TAG,
      mirrorUrl: bareMirror,
      mirrorBranch: 'main',
      verifySwift: false,
      runSwiftTests: false,
      dryRun: false,
    });
    expect(secondRun.commitCreated).toBe(false);
    expect(secondRun.tagStatus).toBe('unchanged');
    expect(secondRun.pushed).toBe(false);
    expect(secondRun.targetCommit).toBe(firstRun.targetCommit);

    // Attempting to move an existing SemVer tag to a different source commit fails closed.
    const syntheticSource = join(harnessDir, 'synthetic-source');
    const { firstCommit } = createSyntheticSourceRepo(syntheticSource);
    expect(() =>
      mirrorSwiftPackage({
        sourceRepo: syntheticSource,
        sourceRef: firstCommit,
        tag: SAMPLE_TAG,
        mirrorUrl: bareMirror,
        mirrorBranch: 'main',
        verifySwift: false,
        runSwiftTests: false,
        dryRun: false,
      }),
    ).toThrow(/Refusing to move existing SemVer tag v0\.1\.0-alpha\.39/);

    // Mirror remote must remain completely untouched after the failed tag move.
    expect(runGit(['--git-dir', bareMirror, 'rev-parse', 'refs/heads/main'])).toBe(firstRun.targetCommit);
    expect(runGit(['--git-dir', bareMirror, 'rev-parse', `refs/tags/${SAMPLE_TAG}^{commit}`])).toBe(
      firstRun.targetCommit,
    );
    },
    30_000,
  );

  test(
    'removes upstream-deleted files on subsequent releases and skips pushes under --dry-run',
    () => {
    const harnessDir = allocTestDir('e2e-delete-');
    const sourceRepo = join(harnessDir, 'source');
    const bareMirror = join(harnessDir, 'mirror.git');
    const { firstCommit, secondCommit } = createSyntheticSourceRepo(sourceRepo);
    initBareRepo(bareMirror);

    const dryRunSummary = mirrorSwiftPackage({
      sourceRepo,
      sourceRef: firstCommit,
      tag: 'v0.1.0',
      mirrorUrl: bareMirror,
      mirrorBranch: 'main',
      verifySwift: false,
      runSwiftTests: false,
      dryRun: true,
    });
    expect(dryRunSummary.dryRun).toBe(true);
    expect(dryRunSummary.pushed).toBe(false);
    expect(listBareRefs(bareMirror)).toEqual([]);

    const v1 = mirrorSwiftPackage({
      sourceRepo,
      sourceRef: firstCommit,
      tag: 'v0.1.0',
      mirrorUrl: bareMirror,
      mirrorBranch: 'main',
      verifySwift: false,
      runSwiftTests: false,
      dryRun: false,
    });
    const v1Files = runGit(['--git-dir', bareMirror, 'ls-tree', '-r', '--name-only', 'main']).split('\n');
    expect(v1Files).toContain('Sources/PyricFirestore/RemovedLater.swift');

    const v2 = mirrorSwiftPackage({
      sourceRepo,
      sourceRef: secondCommit,
      tag: 'v0.1.1',
      mirrorUrl: bareMirror,
      mirrorBranch: 'main',
      verifySwift: false,
      runSwiftTests: false,
      dryRun: false,
    });
    expect(v2.commitCreated).toBe(true);
    expect(v2.tagStatus).toBe('created');
    expect(v2.targetCommit).not.toBe(v1.targetCommit);

    const v2Files = runGit(['--git-dir', bareMirror, 'ls-tree', '-r', '--name-only', 'main']).split('\n');
    expect(v2Files).toContain('Sources/PyricFirestore/AddedLater.swift');
    expect(v2Files).not.toContain('Sources/PyricFirestore/RemovedLater.swift');
    expect(runGit(['--git-dir', bareMirror, 'rev-parse', 'refs/tags/v0.1.0^{commit}'])).toBe(v1.targetCommit);
    expect(runGit(['--git-dir', bareMirror, 'rev-parse', 'refs/tags/v0.1.1^{commit}'])).toBe(v2.targetCommit);
    },
    30_000,
  );

  test(
    'verifies SwiftPM manifest before pushing and blocks push on manifest failure',
    () => {
      const harnessDir = allocTestDir('e2e-verify-');
      const sourceRepo = join(harnessDir, 'source');
      const bareMirror = join(harnessDir, 'mirror.git');
      const { firstCommit } = createSyntheticSourceRepo(sourceRepo);
      initBareRepo(bareMirror);

      const seenCommands: string[] = [];
      const failingSwiftRunner = (invocation: CommandInvocation): CommandResult => {
        seenCommands.push(`${invocation.command} ${invocation.args.join(' ')}`);
        if (invocation.command === 'swift' && invocation.args[0] === 'package') {
          return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('manifest parse error\n') };
        }
        return defaultCommandRunner(invocation);
      };

      expect(() =>
        mirrorSwiftPackage(
          {
            sourceRepo,
            sourceRef: firstCommit,
            tag: 'v0.1.0',
            mirrorUrl: bareMirror,
            mirrorBranch: 'main',
            verifySwift: true,
            runSwiftTests: false,
            dryRun: false,
          },
          { runner: failingSwiftRunner },
        ),
      ).toThrow(/swift package dump-package failed/);

      expect(seenCommands.some((cmd) => cmd.includes('push'))).toBe(false);
      expect(listBareRefs(bareMirror)).toEqual([]);

      const verifiedCommands: string[] = [];
      const stubbedSwiftRunner = (invocation: CommandInvocation): CommandResult => {
        verifiedCommands.push(`${invocation.command} ${invocation.args.join(' ')}`);
        if (invocation.command === 'swift' && invocation.args[0] === 'package' && invocation.args[1] === 'dump-package') {
          expect(invocation.cwd).toBeDefined();
          expect(existsSync(join(invocation.cwd!, 'Package.swift'))).toBe(true);
          expect(existsSync(join(invocation.cwd!, 'LICENSE'))).toBe(true);
          expect(existsSync(join(invocation.cwd!, 'README.md'))).toBe(true);
          expect(existsSync(join(invocation.cwd!, 'Sources/PyricFirestore/Core.swift'))).toBe(true);
          return {
            status: 0,
            stdout: Buffer.from(JSON.stringify({ name: 'PyricFirestore', products: [{ name: 'PyricFirestore' }] })),
            stderr: Buffer.alloc(0),
          };
        }
        return defaultCommandRunner(invocation);
      };

      const verified = mirrorSwiftPackage(
        {
          sourceRepo,
          sourceRef: firstCommit,
          tag: 'v0.1.0',
          mirrorUrl: bareMirror,
          mirrorBranch: 'main',
          verifySwift: true,
          runSwiftTests: false,
          dryRun: false,
        },
        { runner: stubbedSwiftRunner },
      );
      expect(verified.verifiedSwift).toBe(true);
      expect(verified.verifiedPackageName).toBe('PyricFirestore');
      expect(verified.verifiedProducts).toEqual(['PyricFirestore']);
      expect(verified.pushed).toBe(true);

      const dumpIndex = verifiedCommands.findIndex((cmd) => cmd.startsWith('swift package dump-package'));
      const pushIndex = verifiedCommands.findIndex((cmd) => cmd.includes(' push '));
      expect(dumpIndex).toBeGreaterThan(-1);
      expect(pushIndex).toBeGreaterThan(dumpIndex);
    },
    30_000,
  );

  test.if(process.env.PYRIC_REQUIRE_SWIFT_MIRROR_VERIFY === '1')(
    'runs real swift package dump-package on mirrored root when PYRIC_REQUIRE_SWIFT_MIRROR_VERIFY=1',
    () => {
      const swiftProbe = probeSwiftPackageToolchain();
      if (!swiftProbe.ok) {
        throw new Error(`PYRIC_REQUIRE_SWIFT_MIRROR_VERIFY=1 requires runnable swift package: ${swiftProbe.detail}`);
      }
      const harnessDir = allocTestDir('e2e-live-swift-');
      const bareMirror = join(harnessDir, 'mirror.git');
      initBareRepo(bareMirror);

      const liveVerified = mirrorSwiftPackage({
        sourceRepo: REPO_ROOT,
        sourceRef: 'HEAD',
        tag: SAMPLE_TAG,
        mirrorUrl: bareMirror,
        mirrorBranch: 'main',
        verifySwift: true,
        runSwiftTests: false,
        dryRun: false,
      });
      expect(liveVerified.verifiedSwift).toBe(true);
      expect(liveVerified.verifiedPackageName).toBe('PyricFirestore');
      expect(liveVerified.verifiedProducts).toContain('PyricFirestore');
      expect(liveVerified.verifiedProducts).toContain('FirebaseAuth');
    },
    120_000,
  );
});

describe('mirror-swift-package.yml workflow contract', () => {
  test('declares tag trigger, dispatch inputs, minimal permissions, and pinned SSH host keys', () => {
    const workflowRaw = readFileSync(resolve(REPO_ROOT, '.github/workflows/mirror-swift-package.yml'), 'utf8');
    const parsed = Bun.YAML.parse(workflowRaw) as {
      on?: {
        push?: { tags?: string[] };
        workflow_dispatch?: { inputs?: Record<string, { default?: unknown; type?: string }> };
      };
      permissions?: Record<string, string>;
      concurrency?: { group?: string };
      jobs?: { mirror?: { 'runs-on'?: string } };
    };

    expect(parsed.permissions).toEqual({ contents: 'read' });
    expect(parsed.concurrency?.group).toBe('mirror-swift-package');
    expect(parsed.jobs?.mirror?.['runs-on']).toBe('macos-latest');
    expect(parsed.on?.push?.tags).toEqual(['v[0-9]+.[0-9]+.[0-9]+*']);
    expect(Object.keys(parsed.on?.workflow_dispatch?.inputs ?? {}).sort()).toEqual([
      'dry_run',
      'source_ref',
      'tag',
    ]);
    expect(workflowRaw).not.toContain('setup-swift');
    expect(workflowRaw).toContain('SWIFT_MIRROR_DEPLOY_KEY');
    expect(workflowRaw).toContain('StrictHostKeyChecking=yes');
    expect(workflowRaw).toContain('AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl');
    expect(workflowRaw).toContain('--verify-swift');
    expect(workflowRaw).toContain('--run-swift-tests');
  });
});
