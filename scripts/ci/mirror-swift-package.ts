#!/usr/bin/env bun
/**
 * Deterministically mirrors `packages/swift-client` (plus root `LICENSE` and a
 * generated mirror `README.md`) from `davideast/pyric` into the read-only
 * SwiftPM distribution repository `davideast/pyric-swift`.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_MIRROR_BRANCH,
  extractSwiftLibraryProducts,
  renderMirrorReadme,
  SOURCE_SUBDIR,
  validateSemverTag,
} from './mirror-swift-readme.ts';
import { createMirrorStagingDir, removeMirrorStagingDir } from './mirror-swift-staging.ts';

export const DEFAULT_SOURCE_REPO = resolve(import.meta.dir, '../..');
export const DEFAULT_MIRROR_URL = 'git@github.com:davideast/pyric-swift.git';

const DEFAULT_GIT_AUTHOR_NAME = 'Pyric Mirror Bot';
const DEFAULT_GIT_AUTHOR_EMAIL = 'pyric-mirror@users.noreply.github.com';
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface MirrorCliOptions {
  readonly sourceRepo: string;
  readonly sourceRef: string;
  readonly tag?: string;
  readonly mirrorUrl: string;
  readonly mirrorBranch: string;
  readonly verifySwift: boolean;
  readonly runSwiftTests: boolean;
  readonly dryRun: boolean;
}

export interface CommandInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly input?: Buffer | string;
}

export interface CommandResult {
  readonly status: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly errorMessage?: string;
}

export type CommandRunner = (invocation: CommandInvocation) => CommandResult;

export interface MirrorRunSummary {
  readonly sourceRef: string;
  readonly sourceCommit: string;
  readonly mirrorUrl: string;
  readonly mirrorBranch: string;
  readonly targetCommit: string;
  readonly commitCreated: boolean;
  readonly tag?: string;
  readonly tagStatus: 'none' | 'created' | 'unchanged';
  readonly verifiedSwift: boolean;
  readonly verifiedPackageName?: string;
  readonly verifiedProducts: readonly string[];
  readonly ranSwiftTests: boolean;
  readonly dryRun: boolean;
  readonly pushed: boolean;
  readonly pushedRefspecs: readonly string[];
}

export interface MirrorExecutionDeps {
  readonly runner?: CommandRunner;
  readonly homeDir?: string;
}

function printUsage(): void {
  console.log(
    [
      'Usage: bun scripts/ci/mirror-swift-package.ts [options]',
      '',
      'Options:',
      `  --source-ref <git-ref>     Source commit, branch, or tag (default: HEAD)`,
      `  --tag <semver-tag>         Optional SemVer tag (e.g. v0.1.0-alpha.39)`,
      `  --mirror-url <url>         Mirror git URL (default: ${DEFAULT_MIRROR_URL})`,
      `  --mirror-branch <name>     Mirror target branch (default: ${DEFAULT_MIRROR_BRANCH})`,
      `  --source-repo <path>       Source repository path (default: repo root)`,
      `  --verify-swift             Run swift package dump-package on mirrored commit`,
      `  --run-swift-tests          Run swift test on mirrored commit`,
      `  --dry-run                  Stage and verify without pushing to mirror remote`,
    ].join('\n'),
  );
}

export function parseCliArgs(argv: readonly string[]): MirrorCliOptions {
  let sourceRepo = DEFAULT_SOURCE_REPO;
  let sourceRef = 'HEAD';
  let tag: string | undefined;
  let mirrorUrl = DEFAULT_MIRROR_URL;
  let mirrorBranch = DEFAULT_MIRROR_BRANCH;
  let verifySwift = false;
  let runSwiftTests = false;
  let dryRun = false;

  const takeValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--source-repo') {
      sourceRepo = resolve(takeValue(i, arg));
      i += 1;
    } else if (arg === '--source-ref') {
      sourceRef = takeValue(i, arg);
      i += 1;
    } else if (arg === '--tag') {
      tag = validateSemverTag(takeValue(i, arg));
      i += 1;
    } else if (arg === '--mirror-url') {
      mirrorUrl = takeValue(i, arg);
      i += 1;
    } else if (arg === '--mirror-branch') {
      mirrorBranch = takeValue(i, arg);
      i += 1;
    } else if (arg === '--verify-swift') {
      verifySwift = true;
    } else if (arg === '--run-swift-tests') {
      runSwiftTests = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (mirrorBranch.trim() === '' || mirrorBranch.includes('..') || mirrorBranch.includes(' ')) {
    throw new Error(`Invalid --mirror-branch value: "${mirrorBranch}"`);
  }

  return {
    sourceRepo,
    sourceRef,
    tag,
    mirrorUrl,
    mirrorBranch,
    verifySwift,
    runSwiftTests,
    dryRun,
  };
}

export function defaultCommandRunner(invocation: CommandInvocation): CommandResult {
  const spawnResult: SpawnSyncReturns<Buffer> = spawnSync(invocation.command, [...invocation.args], {
    cwd: invocation.cwd,
    input: invocation.input,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let errorMessage: string | undefined;
  if (spawnResult.error !== undefined) {
    errorMessage = spawnResult.error.message;
  }
  return {
    status: spawnResult.status,
    stdout: spawnResult.stdout ?? Buffer.alloc(0),
    stderr: spawnResult.stderr ?? Buffer.alloc(0),
    errorMessage,
  };
}

function runChecked(runner: CommandRunner, invocation: CommandInvocation, context: string): CommandResult {
  const result = runner(invocation);
  if (result.errorMessage !== undefined || result.status !== 0) {
    const detail = [
      result.errorMessage,
      result.stderr.toString('utf8').trim(),
      result.stdout.toString('utf8').trim(),
    ]
      .filter(Boolean)
      .join('\n');
    throw new Error(
      `${context} failed (${invocation.command} ${invocation.args.join(' ')}, exit=${String(result.status)}):\n${detail}`,
    );
  }
  return result;
}

function runGit(runner: CommandRunner, args: readonly string[], context: string): CommandResult {
  return runChecked(runner, { command: 'git', args }, context);
}

function gitIdentityArgs(): string[] {
  const authorName = process.env.PYRIC_MIRROR_GIT_NAME ?? DEFAULT_GIT_AUTHOR_NAME;
  const authorEmail = process.env.PYRIC_MIRROR_GIT_EMAIL ?? DEFAULT_GIT_AUTHOR_EMAIL;
  return ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`];
}

function resolveOptionalGitCommit(runner: CommandRunner, repoDir: string, refSpec: string): string | null {
  const res = runner({ command: 'git', args: ['-C', repoDir, 'rev-parse', '--verify', '--quiet', refSpec] });
  if (res.errorMessage !== undefined || res.status !== 0) {
    return null;
  }
  const sha = res.stdout.toString('utf8').trim();
  return sha.length > 0 ? sha : null;
}

function extractTarArchive(runner: CommandRunner, tarBytes: Buffer, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  runChecked(
    runner,
    { command: 'tar', args: ['-x', '-f', '-', '-C', destDir], input: tarBytes },
    `extract archive into ${destDir}`,
  );
}

function verifySwiftManifest(runner: CommandRunner, packageDir: string): { packageName: string; products: string[] } {
  const dumpResult = runChecked(
    runner,
    { command: 'swift', args: ['package', 'dump-package'], cwd: packageDir },
    'swift package dump-package',
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(dumpResult.stdout.toString('utf8'));
  } catch (error) {
    throw new Error(`swift package dump-package did not return valid JSON: ${String(error)}`);
  }
  const manifest = parsed as { name?: unknown; products?: Array<{ name?: unknown }> };
  if (typeof manifest.name !== 'string' || manifest.name.trim() === '') {
    throw new Error('swift package dump-package JSON is missing a non-empty package name.');
  }
  if (!Array.isArray(manifest.products) || manifest.products.length === 0) {
    throw new Error('swift package dump-package JSON declared zero products.');
  }
  const products = manifest.products
    .map((product) => (typeof product.name === 'string' ? product.name : ''))
    .filter((name) => name.length > 0);
  if (products.length === 0) {
    throw new Error('swift package dump-package JSON products are missing names.');
  }
  return { packageName: manifest.name, products };
}

function stageSourceTree(
  runner: CommandRunner,
  options: MirrorCliOptions,
  sourceCommit: string,
  stagedDir: string,
): void {
  const swiftArchive = runGit(
    runner,
    ['-C', options.sourceRepo, 'archive', '--format=tar', `${sourceCommit}:${SOURCE_SUBDIR}`],
    `git archive ${sourceCommit}:${SOURCE_SUBDIR}`,
  );
  extractTarArchive(runner, swiftArchive.stdout, stagedDir);

  const license = runGit(
    runner,
    ['-C', options.sourceRepo, 'show', `${sourceCommit}:LICENSE`],
    `read root LICENSE at ${sourceCommit}`,
  );
  writeFileSync(join(stagedDir, 'LICENSE'), license.stdout);

  const packageSwiftSource = readFileSync(join(stagedDir, 'Package.swift'), 'utf8');
  const readmePath = join(stagedDir, 'README.md');
  let upstreamReadme: string | undefined;
  if (existsSync(readmePath)) {
    upstreamReadme = readFileSync(readmePath, 'utf8');
  }
  const renderedReadme = renderMirrorReadme({
    sourceRef: options.sourceRef,
    sourceCommit,
    tag: options.tag,
    products: extractSwiftLibraryProducts(packageSwiftSource),
    upstreamReadme,
  });
  writeFileSync(readmePath, renderedReadme, 'utf8');
}

function syncMirrorCheckout(
  runner: CommandRunner,
  options: MirrorCliOptions,
  sourceCommit: string,
  stagedDir: string,
  mirrorDir: string,
): { commitCreated: boolean; targetCommit: string } {
  runGit(runner, ['clone', '--no-checkout', options.mirrorUrl, mirrorDir], `clone mirror repository ${options.mirrorUrl}`);
  runGit(runner, ['-C', mirrorDir, 'fetch', '--tags', 'origin'], 'fetch mirror tags');

  const remoteBranchRef = `refs/remotes/origin/${options.mirrorBranch}`;
  const existingRemoteBranch = resolveOptionalGitCommit(runner, mirrorDir, remoteBranchRef);
  let hasMirrorHead = false;
  if (existingRemoteBranch !== null) {
    runGit(runner, ['-C', mirrorDir, 'checkout', '-B', options.mirrorBranch, remoteBranchRef], `checkout mirror branch ${options.mirrorBranch}`);
    hasMirrorHead = true;
  } else {
    runGit(runner, ['-C', mirrorDir, 'checkout', '--orphan', options.mirrorBranch], `create orphan mirror branch ${options.mirrorBranch}`);
  }

  if (hasMirrorHead) {
    runGit(runner, ['-C', mirrorDir, 'rm', '-rf', '--quiet', '--ignore-unmatch', '--', '.'], 'clear previous mirrored tree');
  }

  cpSync(stagedDir, mirrorDir, { recursive: true });
  runGit(runner, ['-C', mirrorDir, 'add', '-A'], 'stage mirrored files');

  let commitCreated = false;
  if (!hasMirrorHead) {
    commitCreated = true;
  } else {
    const diffCheck = runner({ command: 'git', args: ['-C', mirrorDir, 'diff', '--cached', '--quiet'] });
    if (diffCheck.errorMessage !== undefined || (diffCheck.status !== 0 && diffCheck.status !== 1)) {
      throw new Error(`git diff --cached --quiet failed (exit=${String(diffCheck.status)}): ${diffCheck.stderr.toString('utf8')}`);
    }
    commitCreated = diffCheck.status === 1;
  }

  const shortSha = sourceCommit.slice(0, 12);
  if (commitCreated) {
    let subject = `Mirror ${SOURCE_SUBDIR} from ${shortSha}`;
    if (options.tag !== undefined) {
      subject = `Mirror ${SOURCE_SUBDIR} (${options.tag}) from ${shortSha}`;
    }
    const body = [
      'Source-Repository: davideast/pyric',
      `Source-Path: ${SOURCE_SUBDIR}`,
      `Source-Ref: ${options.sourceRef}`,
      `Source-Commit: ${sourceCommit}`,
    ].join('\n');
    runGit(runner, ['-C', mirrorDir, ...gitIdentityArgs(), 'commit', '-m', subject, '-m', body], 'commit mirrored tree');
  }

  const targetCommit = runGit(runner, ['-C', mirrorDir, 'rev-parse', 'HEAD'], 'resolve mirror HEAD commit')
    .stdout.toString('utf8')
    .trim();

  return { commitCreated, targetCommit };
}

function applyImmutableTag(
  runner: CommandRunner,
  mirrorDir: string,
  tag: string | undefined,
  targetCommit: string,
  shortSha: string,
): 'none' | 'created' | 'unchanged' {
  if (tag === undefined) {
    return 'none';
  }
  const existingTagCommit = resolveOptionalGitCommit(runner, mirrorDir, `refs/tags/${tag}^{commit}`);
  if (existingTagCommit !== null) {
    if (existingTagCommit !== targetCommit) {
      throw new Error(
        `Refusing to move existing SemVer tag ${tag}: points to ${existingTagCommit}, candidate commit is ${targetCommit}. Published SwiftPM tags are immutable.`,
      );
    }
    return 'unchanged';
  }
  const tagMessage = `SwiftPM mirror of davideast/pyric ${SOURCE_SUBDIR} at ${tag} (${shortSha})`;
  runGit(runner, ['-C', mirrorDir, ...gitIdentityArgs(), 'tag', '-a', tag, '-m', tagMessage, targetCommit], `create tag ${tag}`);
  return 'created';
}

export function mirrorSwiftPackage(options: MirrorCliOptions, deps: MirrorExecutionDeps = {}): MirrorRunSummary {
  const runner = deps.runner ?? defaultCommandRunner;
  const home = deps.homeDir ?? homedir();

  if (options.tag !== undefined) {
    validateSemverTag(options.tag);
  }

  const sourceCommit = runGit(
    runner,
    ['-C', options.sourceRepo, 'rev-parse', '--verify', `${options.sourceRef}^{commit}`],
    `resolve source ref ${options.sourceRef}`,
  )
    .stdout.toString('utf8')
    .trim();

  runGit(
    runner,
    ['-C', options.sourceRepo, 'cat-file', '-e', `${sourceCommit}:${SOURCE_SUBDIR}/Package.swift`],
    `verify ${SOURCE_SUBDIR}/Package.swift at ${sourceCommit}`,
  );

  const runDir = createMirrorStagingDir('mirror-', home);
  try {
    const stagedDir = join(runDir, 'staged');
    const mirrorDir = join(runDir, 'mirror');
    const verifyDir = join(runDir, 'verify');

    stageSourceTree(runner, options, sourceCommit, stagedDir);
    const { commitCreated, targetCommit } = syncMirrorCheckout(runner, options, sourceCommit, stagedDir, mirrorDir);
    const tagStatus = applyImmutableTag(runner, mirrorDir, options.tag, targetCommit, sourceCommit.slice(0, 12));

    let verifiedPackageName: string | undefined;
    let verifiedProducts: string[] = [];
    if (options.verifySwift || options.runSwiftTests) {
      const committedArchive = runGit(
        runner,
        ['-C', mirrorDir, 'archive', '--format=tar', targetCommit],
        `export mirror commit ${targetCommit} for Swift verification`,
      );
      extractTarArchive(runner, committedArchive.stdout, verifyDir);

      if (options.verifySwift) {
        const manifest = verifySwiftManifest(runner, verifyDir);
        verifiedPackageName = manifest.packageName;
        verifiedProducts = manifest.products;
      }
      if (options.runSwiftTests) {
        runChecked(runner, { command: 'swift', args: ['test'], cwd: verifyDir }, 'swift test on mirrored package');
      }
    }

    const refspecs: string[] = [];
    if (commitCreated) {
      refspecs.push(`refs/heads/${options.mirrorBranch}:refs/heads/${options.mirrorBranch}`);
    }
    if (options.tag !== undefined && tagStatus === 'created') {
      refspecs.push(`refs/tags/${options.tag}:refs/tags/${options.tag}`);
    }

    let pushed = false;
    if (!options.dryRun && refspecs.length > 0) {
      runGit(runner, ['-C', mirrorDir, 'push', '--atomic', 'origin', ...refspecs], 'push mirror updates');
      pushed = true;
    }

    return {
      sourceRef: options.sourceRef,
      sourceCommit,
      mirrorUrl: options.mirrorUrl,
      mirrorBranch: options.mirrorBranch,
      targetCommit,
      commitCreated,
      tag: options.tag,
      tagStatus,
      verifiedSwift: options.verifySwift,
      verifiedPackageName,
      verifiedProducts,
      ranSwiftTests: options.runSwiftTests,
      dryRun: options.dryRun,
      pushed,
      pushedRefspecs: refspecs,
    };
  } finally {
    removeMirrorStagingDir(runDir, home);
  }
}

function main(): void {
  const options = parseCliArgs(process.argv.slice(2));
  const summary = mirrorSwiftPackage(options);
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  main();
}
