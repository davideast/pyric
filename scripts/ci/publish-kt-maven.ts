#!/usr/bin/env bun
/**
 * Builds, verifies, smoke-tests, and publishes Pyric Kotlin & Android Maven
 * artifacts from `packages/kt-client` into the static GitHub Pages Maven
 * repository `davideast/pyric-kt` (branch `maven`).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createMavenStagingDir,
  removeMavenStagingDir,
} from './publish-kt-maven-staging.ts';
import {
  DEFAULT_INDEX_HTML,
  DEFAULT_MIRROR_BRANCH,
  defaultCommandRunner,
  MAVEN_GROUP_PATH,
  MAVEN_PAGES_URL,
  MAVEN_SUBDIR,
  PUBLISHED_ARTIFACTS,
  renderMavenReadme,
  runChecked,
  SOURCE_SUBDIR,
  validateMavenVersion,
  validateSemverTag,
  verifyMavenRepository,
  type CommandRunner,
  type MavenVerificationReport,
  type VerifiedClassReport,
} from './publish-kt-maven-verify.ts';

export const DEFAULT_SOURCE_REPO = resolve(import.meta.dir, '../..');
export const DEFAULT_MIRROR_URL = 'git@github.com:davideast/pyric-kt.git';
export const DEFAULT_GRADLE_CMD = 'gradle';
export const DEFAULT_DRY_RUN_VERSION = '0.1.0-dryrun';

const DEFAULT_GIT_AUTHOR_NAME = 'Pyric Mirror Bot';
const DEFAULT_GIT_AUTHOR_EMAIL = 'pyric-mirror@users.noreply.github.com';

export interface PublishKtMavenOptions {
  readonly sourceRepo: string;
  readonly sourceRef: string;
  readonly version?: string;
  readonly tag?: string;
  readonly mirrorUrl: string;
  readonly mirrorBranch: string;
  readonly gradleCmd: string;
  readonly runSmoke: boolean;
  readonly dryRun: boolean;
}

export interface PublishKtMavenSummary {
  readonly sourceRef: string;
  readonly sourceCommit: string;
  readonly version: string;
  readonly mirrorUrl: string;
  readonly mirrorBranch: string;
  readonly mavenPagesUrl: string;
  readonly targetCommit: string;
  readonly commitCreated: boolean;
  readonly tag?: string;
  readonly tagStatus: 'none' | 'created' | 'unchanged';
  readonly verifiedArtifacts: readonly string[];
  readonly checkedClasses: readonly VerifiedClassReport[];
  readonly ranSmoke: boolean;
  readonly dryRun: boolean;
  readonly pushed: boolean;
  readonly pushedRefspecs: readonly string[];
}

export interface PublishKtMavenDeps {
  readonly runner?: CommandRunner;
  readonly homeDir?: string;
}

function printUsage(): void {
  console.log(
    [
      'Usage: bun scripts/ci/publish-kt-maven.ts [options]',
      '',
      'Options:',
      `  --source-ref <git-ref>     Source commit, branch, or tag (default: HEAD)`,
      `  --version <semver>         Maven version to publish (default: inferred from --tag, or ${DEFAULT_DRY_RUN_VERSION} in --dry-run)`,
      `  --tag <semver-tag>         Optional SemVer tag (e.g. v0.1.0-alpha.41; rejects rules-v*)`,
      `  --mirror-url <url>         Mirror git URL (default: ${DEFAULT_MIRROR_URL})`,
      `  --mirror-branch <name>     Mirror target branch (default: ${DEFAULT_MIRROR_BRANCH})`,
      `  --source-repo <path>       Source repository path (default: repo root)`,
      `  --gradle-cmd <cmd>         Gradle executable name or path (default: ${DEFAULT_GRADLE_CMD})`,
      `  --run-smoke                Run :app:assembleDebug external consumer smoke build (default: true)`,
      `  --skip-smoke               Skip :app:assembleDebug consumer smoke build`,
      `  --dry-run                  Build, verify, smoke-test, and commit locally without pushing`,
    ].join('\n'),
  );
}

export function resolvePublishVersion(options: {
  readonly version?: string;
  readonly tag?: string;
  readonly dryRun: boolean;
}): string {
  const validatedTag = options.tag !== undefined ? validateSemverTag(options.tag) : undefined;
  const validatedVersion = options.version !== undefined ? validateMavenVersion(options.version) : undefined;

  if (validatedTag !== undefined && validatedVersion !== undefined) {
    const expectedTag = `v${validatedVersion}`;
    if (validatedTag !== expectedTag) {
      throw new Error(
        `Conflicting --tag (${validatedTag}) and --version (${validatedVersion}): expected tag ${expectedTag}.`,
      );
    }
    return validatedVersion;
  }
  if (validatedTag !== undefined) {
    return validateMavenVersion(validatedTag.slice(1));
  }
  if (validatedVersion !== undefined) {
    return validatedVersion;
  }
  if (options.dryRun) {
    return DEFAULT_DRY_RUN_VERSION;
  }
  throw new Error('Either --tag or --version is required when publishing without --dry-run.');
}

export function parseCliArgs(argv: readonly string[]): PublishKtMavenOptions {
  let sourceRepo = DEFAULT_SOURCE_REPO;
  let sourceRef = 'HEAD';
  let version: string | undefined;
  let tag: string | undefined;
  let mirrorUrl = DEFAULT_MIRROR_URL;
  let mirrorBranch = DEFAULT_MIRROR_BRANCH;
  let gradleCmd = DEFAULT_GRADLE_CMD;
  let runSmoke = true;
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
    } else if (arg === '--version') {
      version = validateMavenVersion(takeValue(i, arg));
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
    } else if (arg === '--gradle-cmd') {
      gradleCmd = takeValue(i, arg);
      i += 1;
    } else if (arg === '--run-smoke') {
      runSmoke = true;
    } else if (arg === '--skip-smoke') {
      runSmoke = false;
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

  // Validate version/tag pairing eagerly on CLI parse.
  resolvePublishVersion({ version, tag, dryRun });

  return {
    sourceRepo,
    sourceRef,
    version,
    tag,
    mirrorUrl,
    mirrorBranch,
    gradleCmd,
    runSmoke,
    dryRun,
  };
}

function runGit(runner: CommandRunner, args: readonly string[], context: string) {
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

function readCommitMessage(runner: CommandRunner, repoDir: string, commitSha: string): string {
  return runGit(runner, ['-C', repoDir, 'log', '-1', '--format=%B', commitSha], `read commit ${commitSha}`)
    .stdout.toString('utf8');
}

function extractTrailer(commitMessage: string, key: string): string | null {
  const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(commitMessage);
  return match?.[1]?.trim() ?? null;
}

function extractTarArchive(runner: CommandRunner, tarBytes: Buffer, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  runChecked(
    runner,
    { command: 'tar', args: ['-x', '-f', '-', '-C', destDir], input: tarBytes },
    `extract archive into ${destDir}`,
  );
}

function stageKtClientSources(
  runner: CommandRunner,
  sourceRepo: string,
  sourceCommit: string,
  ktClientDestDir: string,
): void {
  const archive = runGit(
    runner,
    ['-C', sourceRepo, 'archive', '--format=tar', `${sourceCommit}:${SOURCE_SUBDIR}`],
    `git archive ${sourceCommit}:${SOURCE_SUBDIR}`,
  );
  extractTarArchive(runner, archive.stdout, ktClientDestDir);
}

function hasPublishedVersionFiles(mavenRoot: string, version: string): boolean {
  return PUBLISHED_ARTIFACTS.every((spec) =>
    existsSync(join(mavenRoot, MAVEN_GROUP_PATH, spec.artifactId, version, `${spec.artifactId}-${version}.${spec.packaging}`)),
  );
}

function runConsumerSmokeBuild(
  runner: CommandRunner,
  gradleCmd: string,
  smokeDir: string,
  version: string,
  mavenRoot: string,
): void {
  runChecked(
    runner,
    {
      command: gradleCmd,
      args: [
        ':app:assembleDebug',
        '--no-daemon',
        '--stacktrace',
        '--refresh-dependencies',
        `-PpyricVersion=${version}`,
        `-PpyricMavenRepo=${mavenRoot}`,
      ],
      cwd: smokeDir,
    },
    'Android consumer smoke :app:assembleDebug',
  );
}

function ensurePagesStaticFiles(mirrorDir: string, readmeText: string): void {
  const nojekyllPath = join(mirrorDir, '.nojekyll');
  if (!existsSync(nojekyllPath)) {
    writeFileSync(nojekyllPath, '', 'utf8');
  }
  const indexHtmlPath = join(mirrorDir, 'index.html');
  if (!existsSync(indexHtmlPath)) {
    writeFileSync(indexHtmlPath, DEFAULT_INDEX_HTML, 'utf8');
  }
  const mavenDir = join(mirrorDir, MAVEN_SUBDIR);
  mkdirSync(mavenDir, { recursive: true });
  writeFileSync(join(mavenDir, 'README.txt'), readmeText, 'utf8');
}

export function publishKtMaven(
  options: PublishKtMavenOptions,
  deps: PublishKtMavenDeps = {},
): PublishKtMavenSummary {
  const runner = deps.runner ?? defaultCommandRunner;
  const home = deps.homeDir ?? homedir();
  const version = resolvePublishVersion({
    version: options.version,
    tag: options.tag,
    dryRun: options.dryRun,
  });

  const sourceCommit = runGit(
    runner,
    ['-C', options.sourceRepo, 'rev-parse', '--verify', `${options.sourceRef}^{commit}`],
    `resolve source ref ${options.sourceRef}`,
  )
    .stdout.toString('utf8')
    .trim();

  runGit(
    runner,
    ['-C', options.sourceRepo, 'cat-file', '-e', `${sourceCommit}:${SOURCE_SUBDIR}/android/settings.gradle.kts`],
    `verify ${SOURCE_SUBDIR}/android/settings.gradle.kts at ${sourceCommit}`,
  );
  if (options.runSmoke) {
    runGit(
      runner,
      [
        '-C',
        options.sourceRepo,
        'cat-file',
        '-e',
        `${sourceCommit}:${SOURCE_SUBDIR}/android-consumer-smoke/settings.gradle.kts`,
      ],
      `verify ${SOURCE_SUBDIR}/android-consumer-smoke/settings.gradle.kts at ${sourceCommit}`,
    );
  }

  const runDir = createMavenStagingDir('publish-', home);
  try {
    const stagedKtDir = join(runDir, 'source', SOURCE_SUBDIR);
    const mirrorDir = join(runDir, 'mirror');
    const inspectDir = join(runDir, 'inspect');
    const mavenRoot = join(mirrorDir, MAVEN_SUBDIR);

    stageKtClientSources(runner, options.sourceRepo, sourceCommit, stagedKtDir);

    runGit(
      runner,
      ['clone', '--no-checkout', options.mirrorUrl, mirrorDir],
      `clone Maven mirror repository ${options.mirrorUrl}`,
    );
    runGit(runner, ['-C', mirrorDir, 'fetch', '--tags', 'origin'], 'fetch Maven mirror tags');

    const remoteBranchRef = `refs/remotes/origin/${options.mirrorBranch}`;
    const existingRemoteBranch = resolveOptionalGitCommit(runner, mirrorDir, remoteBranchRef);
    let hasMirrorHead = false;
    if (existingRemoteBranch !== null) {
      runGit(
        runner,
        ['-C', mirrorDir, 'checkout', '-B', options.mirrorBranch, remoteBranchRef],
        `checkout mirror branch ${options.mirrorBranch}`,
      );
      hasMirrorHead = true;
    } else {
      runGit(
        runner,
        ['-C', mirrorDir, 'checkout', '--orphan', options.mirrorBranch],
        `create orphan mirror branch ${options.mirrorBranch}`,
      );
    }

    const smokeDir = join(stagedKtDir, 'android-consumer-smoke');

    // Enforce tag and version immutability before running Gradle publish.
    if (options.tag !== undefined) {
      const existingTagCommit = resolveOptionalGitCommit(runner, mirrorDir, `refs/tags/${options.tag}^{commit}`);
      if (existingTagCommit !== null) {
        const tagCommitMsg = readCommitMessage(runner, mirrorDir, existingTagCommit);
        const tagSourceCommit = extractTrailer(tagCommitMsg, 'Source-Commit');
        if (tagSourceCommit !== sourceCommit) {
          throw new Error(
            `Refusing to move existing SemVer tag ${options.tag}: points to ${existingTagCommit} (Source-Commit ${tagSourceCommit ?? 'unknown'}), candidate source commit is ${sourceCommit}. Published Maven releases are immutable.`,
          );
        }
        if (hasPublishedVersionFiles(mavenRoot, version)) {
          const verification = verifyMavenRepository({ mavenRoot, version, inspectDir, runner });
          if (options.runSmoke) {
            runConsumerSmokeBuild(runner, options.gradleCmd, smokeDir, version, mavenRoot);
          }
          return {
            sourceRef: options.sourceRef,
            sourceCommit,
            version,
            mirrorUrl: options.mirrorUrl,
            mirrorBranch: options.mirrorBranch,
            mavenPagesUrl: MAVEN_PAGES_URL,
            targetCommit: existingTagCommit,
            commitCreated: false,
            tag: options.tag,
            tagStatus: 'unchanged',
            verifiedArtifacts: verification.verifiedArtifacts,
            checkedClasses: verification.checkedClasses,
            ranSmoke: options.runSmoke,
            dryRun: options.dryRun,
            pushed: false,
            pushedRefspecs: [],
          };
        }
      }
    }

    if (!options.dryRun && hasPublishedVersionFiles(mavenRoot, version)) {
      throw new Error(
        `Refusing to overwrite already-published Maven version ${version} on branch ${options.mirrorBranch}. Published Maven versions are immutable.`,
      );
    }

    mkdirSync(mavenRoot, { recursive: true });
    runChecked(
      runner,
      {
        command: options.gradleCmd,
        args: [
          'publish',
          '--no-daemon',
          '--stacktrace',
          `-PpyricVersion=${version}`,
          `-PpyricMavenRepo=${mavenRoot}`,
        ],
        cwd: join(stagedKtDir, 'android'),
      },
      `Gradle publish Kotlin/Android Maven artifacts (${version})`,
    );

    const readmeText = renderMavenReadme({
      version,
      sourceRef: options.sourceRef,
      sourceCommit,
      tag: options.tag,
    });
    ensurePagesStaticFiles(mirrorDir, readmeText);

    const verification: MavenVerificationReport = verifyMavenRepository({
      mavenRoot,
      version,
      inspectDir,
      runner,
    });

    if (options.runSmoke) {
      runConsumerSmokeBuild(runner, options.gradleCmd, smokeDir, version, mavenRoot);
    }

    runGit(runner, ['-C', mirrorDir, 'add', '-A'], 'stage Maven repository changes');

    let commitCreated = false;
    if (!hasMirrorHead) {
      commitCreated = true;
    } else {
      const diffCheck = runner({ command: 'git', args: ['-C', mirrorDir, 'diff', '--cached', '--quiet'] });
      if (diffCheck.errorMessage !== undefined || (diffCheck.status !== 0 && diffCheck.status !== 1)) {
        throw new Error(
          `git diff --cached --quiet failed (exit=${String(diffCheck.status)}): ${diffCheck.stderr.toString('utf8')}`,
        );
      }
      commitCreated = diffCheck.status === 1;
    }

    const shortSha = sourceCommit.slice(0, 12);
    if (commitCreated) {
      const subject = `Publish Kotlin/Android Maven artifacts (${version}) from ${shortSha}`;
      const body = [
        'Source-Repository: davideast/pyric',
        `Source-Path: ${SOURCE_SUBDIR}`,
        `Source-Ref: ${options.sourceRef}`,
        `Source-Commit: ${sourceCommit}`,
        `Published-Version: ${version}`,
      ].join('\n');
      runGit(
        runner,
        ['-C', mirrorDir, ...gitIdentityArgs(), 'commit', '-m', subject, '-m', body],
        'commit Maven repository updates',
      );
    }

    const targetCommit = runGit(runner, ['-C', mirrorDir, 'rev-parse', 'HEAD'], 'resolve mirror HEAD commit')
      .stdout.toString('utf8')
      .trim();

    let tagStatus: 'none' | 'created' | 'unchanged' = 'none';
    if (options.tag !== undefined) {
      const existingTagCommit = resolveOptionalGitCommit(runner, mirrorDir, `refs/tags/${options.tag}^{commit}`);
      if (existingTagCommit !== null) {
        if (existingTagCommit !== targetCommit) {
          throw new Error(
            `Refusing to move existing SemVer tag ${options.tag}: points to ${existingTagCommit}, candidate commit is ${targetCommit}.`,
          );
        }
        tagStatus = 'unchanged';
      } else {
        const tagMessage = `Pyric Kotlin/Android Maven release ${version} (${shortSha})`;
        runGit(
          runner,
          ['-C', mirrorDir, ...gitIdentityArgs(), 'tag', '-a', options.tag, '-m', tagMessage, targetCommit],
          `create tag ${options.tag}`,
        );
        tagStatus = 'created';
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
      runGit(runner, ['-C', mirrorDir, 'push', '--atomic', 'origin', ...refspecs], 'push Maven mirror updates');
      pushed = true;
    }

    return {
      sourceRef: options.sourceRef,
      sourceCommit,
      version,
      mirrorUrl: options.mirrorUrl,
      mirrorBranch: options.mirrorBranch,
      mavenPagesUrl: MAVEN_PAGES_URL,
      targetCommit,
      commitCreated,
      tag: options.tag,
      tagStatus,
      verifiedArtifacts: verification.verifiedArtifacts,
      checkedClasses: verification.checkedClasses,
      ranSmoke: options.runSmoke,
      dryRun: options.dryRun,
      pushed,
      pushedRefspecs: refspecs,
    };
  } finally {
    removeMavenStagingDir(runDir, home);
  }
}

function main(): void {
  const options = parseCliArgs(process.argv.slice(2));
  const summary = publishKtMaven(options);
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  main();
}
