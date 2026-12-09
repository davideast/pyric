import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_DRY_RUN_VERSION,
  parseCliArgs,
  publishKtMaven,
  resolvePublishVersion,
} from './publish-kt-maven.ts';
import {
  createMavenStagingDir,
  isAllowlistedMavenStagingChild,
  MAVEN_OWNER_MARKER,
  removeMavenStagingDir,
  resolveMavenStagingParent,
} from './publish-kt-maven-staging.ts';
import {
  defaultCommandRunner,
  isValidMavenVersion,
  isValidSemverTag,
  MAVEN_GROUP_PATH,
  MAVEN_PAGES_URL,
  MIRROR_REPO_HTTPS_URL,
  parseJavapClassInfo,
  renderMavenReadme,
  validateMavenVersion,
  validateSemverTag,
  verifyMavenRepository,
  type CommandInvocation,
  type CommandResult,
} from './publish-kt-maven-verify.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const SAMPLE_TAG = 'v0.1.0-alpha.41';
const SAMPLE_VERSION = '0.1.0-alpha.41';
const createdTestDirs: string[] = [];

function allocTestDir(prefix: string): string {
  const dir = createMavenStagingDir(prefix);
  createdTestDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdTestDirs.length > 0) {
    const dir = createdTestDirs.pop();
    if (dir === undefined || !existsSync(dir)) {
      continue;
    }
    const markerPath = join(dir, MAVEN_OWNER_MARKER);
    if (!existsSync(markerPath)) {
      writeFileSync(markerPath, `${String(process.pid)}\n`, 'utf8');
    }
    removeMavenStagingDir(dir);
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

function createSyntheticSourceRepo(rootDir: string): { firstCommit: string; secondCommit: string } {
  runGit(['init', '-b', 'main', rootDir]);
  const identity = ['-c', 'user.name=Test Bot', '-c', 'user.email=test@example.com'];

  const writeFile = (relPath: string, content: string): void => {
    const full = join(rootDir, relPath);
    mkdirSync(resolve(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };

  writeFile('packages/kt-client/android/settings.gradle.kts', 'rootProject.name = "pyric-android-publish"\n');
  writeFile('packages/kt-client/android-consumer-smoke/settings.gradle.kts', 'rootProject.name = "smoke"\n');
  writeFile('packages/kt-client/src/main/kotlin/com/google/firebase/FirebaseApp.kt', 'class FirebaseApp\n');

  runGit(['-C', rootDir, 'add', '-A']);
  runGit(['-C', rootDir, ...identity, 'commit', '-m', 'Initial kt-client']);
  const firstCommit = runGit(['-C', rootDir, 'rev-parse', 'HEAD']);

  writeFile('packages/kt-client/src/main/kotlin/com/google/firebase/Version.kt', 'const val V = 2\n');
  runGit(['-C', rootDir, 'add', '-A']);
  runGit(['-C', rootDir, ...identity, 'commit', '-m', 'Second kt-client commit']);
  const secondCommit = runGit(['-C', rootDir, 'rev-parse', 'HEAD']);

  return { firstCommit, secondCommit };
}

function createZipArchive(outputPath: string, files: Record<string, Buffer | string>, stagingBase: string): void {
  const tempRoot = join(stagingBase, `zip-${String(Math.random()).slice(2)}`);
  mkdirSync(tempRoot, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(tempRoot, relPath);
    mkdirSync(resolve(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  mkdirSync(resolve(outputPath, '..'), { recursive: true });
  const res = spawnSync('jar', ['cf', outputPath, '-C', tempRoot, '.'], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`jar cf failed: ${res.stderr}`);
  }
}

interface FakeRepoOptions {
  readonly bundleForbiddenGmsInAndroid?: boolean;
  readonly bundleForbiddenFirebaseExceptionInAndroid?: boolean;
  readonly referenceStubInAndroidPom?: boolean;
  readonly bytecodeMajor?: number;
  readonly kotlinMetadataVersion?: string;
}

function writeFakeMavenRepo(mavenRoot: string, version: string, stagingBase: string, opts: FakeRepoOptions = {}): void {
  const androidClassesJar = join(stagingBase, `android-classes-${version}.jar`);
  const androidClasses: Record<string, string> = {
    'com/google/firebase/FirebaseApp.class': 'fake',
    'com/google/firebase/storage/CancellableTask.class': 'fake',
  };
  if (opts.bundleForbiddenGmsInAndroid) {
    androidClasses['com/google/android/gms/tasks/Task.class'] = 'forbidden';
  }
  if (opts.bundleForbiddenFirebaseExceptionInAndroid) {
    androidClasses['com/google/firebase/FirebaseException.class'] = 'forbidden';
  }
  createZipArchive(androidClassesJar, androidClasses, stagingBase);

  const composeClassesJar = join(stagingBase, `compose-classes-${version}.jar`);
  createZipArchive(
    composeClassesJar,
    { 'dev/pyric/debug/PyricDebugController.class': 'fake' },
    stagingBase,
  );

  const writeCoord = (
    artifactId: string,
    packaging: 'aar' | 'jar',
    pom: string,
    moduleJson: string,
    archiveFiles: Record<string, Buffer | string>,
  ): void => {
    const dir = join(mavenRoot, MAVEN_GROUP_PATH, artifactId, version);
    mkdirSync(dir, { recursive: true });
    createZipArchive(join(dir, `${artifactId}-${version}.${packaging}`), archiveFiles, stagingBase);
    writeFileSync(join(dir, `${artifactId}-${version}.pom`), pom, 'utf8');
    writeFileSync(join(dir, `${artifactId}-${version}.module`), moduleJson, 'utf8');
  };

  const androidDeps = opts.referenceStubInAndroidPom
    ? '<dependency><artifactId>pyric-gms-tasks-stub</artifactId></dependency>'
    : '<dependency><artifactId>play-services-tasks</artifactId></dependency><dependency><artifactId>kotlinx-coroutines-play-services</artifactId></dependency>';
  const androidModule = opts.referenceStubInAndroidPom
    ? '{"dependencies":[{"module":"pyric-gms-tasks-stub"}]}'
    : '{"dependencies":[{"module":"play-services-tasks"},{"module":"kotlinx-coroutines-play-services"}]}';

  writeCoord(
    'pyric-android',
    'aar',
    `<project><dependencies>${androidDeps}</dependencies></project>`,
    androidModule,
    { 'classes.jar': readFileSync(androidClassesJar), 'AndroidManifest.xml': '<manifest/>' },
  );
  writeCoord(
    'pyric-debug-compose',
    'aar',
    '<project><dependencies><dependency><artifactId>pyric-android</artifactId></dependency></dependencies></project>',
    '{"dependencies":[{"module":"pyric-android"}]}',
    { 'classes.jar': readFileSync(composeClassesJar), 'AndroidManifest.xml': '<manifest/>' },
  );
  writeCoord(
    'pyric-kt',
    'jar',
    '<project><dependencies><dependency><artifactId>pyric-gms-tasks-stub</artifactId></dependency></dependencies></project>',
    '{"dependencies":[{"module":"pyric-gms-tasks-stub"}]}',
    { 'com/google/firebase/FirebaseApp.class': 'fake' },
  );
  writeCoord(
    'pyric-gms-tasks-stub',
    'jar',
    '<project><dependencies/></project>',
    '{"dependencies":[]}',
    {
      'com/google/android/gms/tasks/Task.class': 'stub',
      'kotlinx/coroutines/tasks/TasksKt.class': 'stub',
    },
  );
}

function makeFakeJavapOutput(major: number, mv = '2,0,0'): string {
  return [
    '  minor version: 0',
    `  major version: ${String(major)}`,
    'RuntimeVisibleAnnotations:',
    '  0: #10()',
    '    kotlin.Metadata(',
    `      mv=[${mv}]`,
    '      k=1',
    '    )',
  ].join('\n');
}

describe('SemVer validation, version resolution, and CLI parsing', () => {
  test('validates tags and Maven versions while rejecting rules-v*', () => {
    expect(isValidSemverTag(SAMPLE_TAG)).toBe(true);
    expect(isValidSemverTag('v1.2.3')).toBe(true);
    expect(isValidSemverTag('rules-v0.1.3')).toBe(false);
    expect(isValidSemverTag('0.1.0')).toBe(false);
    expect(validateSemverTag(SAMPLE_TAG)).toBe(SAMPLE_TAG);
    expect(() => validateSemverTag('rules-v0.1.3')).toThrow(/Invalid SemVer tag/);

    expect(isValidMavenVersion(SAMPLE_VERSION)).toBe(true);
    expect(isValidMavenVersion('0.1.0-dryrun')).toBe(true);
    expect(isValidMavenVersion('v0.1.0')).toBe(false);
    expect(validateMavenVersion(SAMPLE_VERSION)).toBe(SAMPLE_VERSION);
    expect(() => validateMavenVersion('v0.1.0')).toThrow(/Invalid Maven version/);
  });

  test('resolves version from tag, explicit version, or dry-run default', () => {
    expect(resolvePublishVersion({ tag: SAMPLE_TAG, dryRun: false })).toBe(SAMPLE_VERSION);
    expect(resolvePublishVersion({ version: SAMPLE_VERSION, tag: SAMPLE_TAG, dryRun: false })).toBe(SAMPLE_VERSION);
    expect(resolvePublishVersion({ dryRun: true })).toBe(DEFAULT_DRY_RUN_VERSION);
    expect(() => resolvePublishVersion({ dryRun: false })).toThrow(/Either --tag or --version is required/);
    expect(() => resolvePublishVersion({ version: '0.1.0', tag: 'v0.2.0', dryRun: false })).toThrow(/Conflicting/);
  });

  test('parseCliArgs parses flags and defaults runSmoke to true', () => {
    const parsed = parseCliArgs([
      '--source-ref',
      SAMPLE_TAG,
      '--tag',
      SAMPLE_TAG,
      '--mirror-url',
      MIRROR_REPO_HTTPS_URL,
      '--mirror-branch',
      'maven',
      '--gradle-cmd',
      '/usr/bin/gradle',
      '--dry-run',
    ]);
    expect(parsed.sourceRef).toBe(SAMPLE_TAG);
    expect(parsed.tag).toBe(SAMPLE_TAG);
    expect(parsed.mirrorUrl).toBe(MIRROR_REPO_HTTPS_URL);
    expect(parsed.mirrorBranch).toBe('maven');
    expect(parsed.gradleCmd).toBe('/usr/bin/gradle');
    expect(parsed.runSmoke).toBe(true);
    expect(parsed.dryRun).toBe(true);

    expect(parseCliArgs(['--dry-run', '--skip-smoke']).runSmoke).toBe(false);
    expect(() => parseCliArgs(['--tag', 'rules-v0.1.3'])).toThrow(/Invalid SemVer tag/);
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown argument/);
  });
});

describe('javap metadata parsing and Maven verification gates', () => {
  test('parses major version and Kotlin metadata version', () => {
    const parsed = parseJavapClassInfo(makeFakeJavapOutput(61, '2,0,0'));
    expect(parsed.majorVersion).toBe(61);
    expect(parsed.kotlinMetadataVersion).toEqual([2, 0, 0]);
  });

  test(
    'verifies valid Maven repo and fails closed on bundled GMS Tasks, bad POM, or bytecode/metadata violations',
    () => {
    const dir = allocTestDir('verify-gate-');
    const validMaven = join(dir, 'valid-maven');
    writeFakeMavenRepo(validMaven, SAMPLE_VERSION, dir);

    const makeJavapRunner = (majorByClass: (className: string) => number, mv = '2,0,0') =>
      (invocation: CommandInvocation): CommandResult => {
        if (invocation.command === 'javap') {
          const className = invocation.args.at(-1) ?? '';
          return {
            status: 0,
            stdout: Buffer.from(makeFakeJavapOutput(majorByClass(className), mv)),
            stderr: Buffer.alloc(0),
          };
        }
        return defaultCommandRunner(invocation);
      };

    const report = verifyMavenRepository({
      mavenRoot: validMaven,
      version: SAMPLE_VERSION,
      inspectDir: join(dir, 'inspect-ok'),
      runner: makeJavapRunner((cls) => (cls.includes('PyricDebug') ? 61 : 55)),
    });
    expect(report.verifiedArtifacts).toEqual([
      `dev.pyric:pyric-android:${SAMPLE_VERSION}`,
      `dev.pyric:pyric-debug-compose:${SAMPLE_VERSION}`,
      `dev.pyric:pyric-kt:${SAMPLE_VERSION}`,
      `dev.pyric:pyric-gms-tasks-stub:${SAMPLE_VERSION}`,
    ]);

    const badGmsMaven = join(dir, 'bad-gms-maven');
    writeFakeMavenRepo(badGmsMaven, SAMPLE_VERSION, dir, { bundleForbiddenGmsInAndroid: true });
    expect(() =>
      verifyMavenRepository({
        mavenRoot: badGmsMaven,
        version: SAMPLE_VERSION,
        inspectDir: join(dir, 'inspect-gms'),
        runner: makeJavapRunner(() => 55),
      }),
    ).toThrow(/bundled forbidden GMS\/Coroutines Tasks classes/);

    const badFbExMaven = join(dir, 'bad-fbex-maven');
    writeFakeMavenRepo(badFbExMaven, SAMPLE_VERSION, dir, { bundleForbiddenFirebaseExceptionInAndroid: true });
    expect(() =>
      verifyMavenRepository({
        mavenRoot: badFbExMaven,
        version: SAMPLE_VERSION,
        inspectDir: join(dir, 'inspect-fbex'),
        runner: makeJavapRunner(() => 55),
      }),
    ).toThrow(/bundled forbidden play-services-basement classes/);

    const badPomMaven = join(dir, 'bad-pom-maven');
    writeFakeMavenRepo(badPomMaven, SAMPLE_VERSION, dir, { referenceStubInAndroidPom: true });
    expect(() =>
      verifyMavenRepository({
        mavenRoot: badPomMaven,
        version: SAMPLE_VERSION,
        inspectDir: join(dir, 'inspect-pom'),
        runner: makeJavapRunner(() => 55),
      }),
    ).toThrow(/must NEVER depend on pyric-gms-tasks-stub/);

    expect(() =>
      verifyMavenRepository({
        mavenRoot: validMaven,
        version: SAMPLE_VERSION,
        inspectDir: join(dir, 'inspect-major'),
        runner: makeJavapRunner(() => 65),
      }),
    ).toThrow(/bytecode major version 65 exceeds maximum/);

    expect(() =>
      verifyMavenRepository({
        mavenRoot: validMaven,
        version: SAMPLE_VERSION,
        inspectDir: join(dir, 'inspect-mv'),
        runner: makeJavapRunner(() => 55, '2,1,0'),
      }),
    ).toThrow(/expected mv=\[2,0,0\]/);
    },
    30_000,
  );

  test('renders deterministic maven/README.txt with coordinates and Pages URL', () => {
    const readme = renderMavenReadme({
      version: SAMPLE_VERSION,
      sourceRef: SAMPLE_TAG,
      sourceCommit: '1234567890abcdef1234567890abcdef12345678',
      tag: SAMPLE_TAG,
    });
    expect(readme).toContain(MAVEN_PAGES_URL);
    expect(readme).toContain(`dev.pyric:pyric-android:${SAMPLE_VERSION}`);
    expect(readme).toContain(`dev.pyric:pyric-debug-compose:${SAMPLE_VERSION}`);
    expect(readme).toContain(`dev.pyric:pyric-kt:${SAMPLE_VERSION}`);
    expect(readme).toContain(`dev.pyric:pyric-gms-tasks-stub:${SAMPLE_VERSION}`);
  });
});

describe('Rule #9 safe staging directory guard', () => {
  test('creates owned dir under ~/.cache/pyric-kt-maven and refuses unsafe deletions', () => {
    const ownedDir = allocTestDir('guard-test-');
    expect(isAllowlistedMavenStagingChild(ownedDir)).toBe(true);
    expect(existsSync(join(ownedDir, MAVEN_OWNER_MARKER))).toBe(true);

    expect(removeMavenStagingDir('/')).toBe(false);
    expect(removeMavenStagingDir('/tmp')).toBe(false);
    expect(removeMavenStagingDir(tmpdir())).toBe(false);
    expect(removeMavenStagingDir(homedir())).toBe(false);
    expect(removeMavenStagingDir(resolveMavenStagingParent())).toBe(false);

    unlinkSync(join(ownedDir, MAVEN_OWNER_MARKER));
    expect(removeMavenStagingDir(ownedDir)).toBe(false);
    expect(existsSync(ownedDir)).toBe(true);

    const dummy = join(ownedDir, 'dummy');
    writeFileSync(dummy, '1\n', 'utf8');
    symlinkSync(dummy, join(ownedDir, MAVEN_OWNER_MARKER));
    expect(removeMavenStagingDir(ownedDir)).toBe(false);

    unlinkSync(join(ownedDir, MAVEN_OWNER_MARKER));
    writeFileSync(join(ownedDir, MAVEN_OWNER_MARKER), `${String(process.pid)}\n`, 'utf8');
    expect(removeMavenStagingDir(ownedDir)).toBe(true);
    expect(existsSync(ownedDir)).toBe(false);
  });
});

describe('End-to-end bare-repo Maven publishing, preservation, idempotency, and tag immutability', () => {
  test(
    'publishes Maven artifacts, preserves .nojekyll/index.html, runs smoke before push, and rejects moving tags',
    () => {
    const harnessDir = allocTestDir('e2e-maven-');
    const sourceRepo = join(harnessDir, 'source');
    const bareMirror = join(harnessDir, 'pyric-kt.git');
    const seedCheckout = join(harnessDir, 'seed');
    const { firstCommit, secondCommit } = createSyntheticSourceRepo(sourceRepo);
    initBareRepo(bareMirror);

    // Pre-seed maven branch with .nojekyll and custom index.html to verify preservation.
    runGit(['clone', bareMirror, seedCheckout]);
    runGit(['-C', seedCheckout, 'checkout', '--orphan', 'maven']);
    writeFileSync(join(seedCheckout, '.nojekyll'), '', 'utf8');
    writeFileSync(join(seedCheckout, 'index.html'), '<!doctype html><title>Custom Index</title>\n', 'utf8');
    runGit(['-C', seedCheckout, 'add', '-A']);
    runGit(['-C', seedCheckout, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-m', 'Seed']);
    runGit(['-C', seedCheckout, 'push', 'origin', 'maven']);

    const seenCommands: string[] = [];
    const stubRunner = (invocation: CommandInvocation): CommandResult => {
      seenCommands.push(`${invocation.command} ${invocation.args.join(' ')}`);
      if (invocation.command === 'gradle' && invocation.args[0] === 'publish') {
        const versionArg = invocation.args.find((a) => a.startsWith('-PpyricVersion='))?.slice('-PpyricVersion='.length) ?? '';
        const repoArg = invocation.args.find((a) => a.startsWith('-PpyricMavenRepo='))?.slice('-PpyricMavenRepo='.length) ?? '';
        writeFakeMavenRepo(repoArg, versionArg, harnessDir);
        return { status: 0, stdout: Buffer.from('BUILD SUCCESSFUL\n'), stderr: Buffer.alloc(0) };
      }
      if (invocation.command === 'gradle' && invocation.args[0] === ':app:assembleDebug') {
        return { status: 0, stdout: Buffer.from('ASSEMBLE DEBUG OK\n'), stderr: Buffer.alloc(0) };
      }
      if (invocation.command === 'javap') {
        return { status: 0, stdout: Buffer.from(makeFakeJavapOutput(55, '2,0,0')), stderr: Buffer.alloc(0) };
      }
      return defaultCommandRunner(invocation);
    };

    // Dry-run does not push to bare mirror.
    const drySummary = publishKtMaven(
      {
        sourceRepo,
        sourceRef: firstCommit,
        mirrorUrl: bareMirror,
        mirrorBranch: 'maven',
        gradleCmd: 'gradle',
        runSmoke: true,
        dryRun: true,
      },
      { runner: stubRunner },
    );
    expect(drySummary.dryRun).toBe(true);
    expect(drySummary.version).toBe(DEFAULT_DRY_RUN_VERSION);
    expect(drySummary.pushed).toBe(false);
    expect(drySummary.ranSmoke).toBe(true);

    // Real release push publishes artifacts, preserves index.html/.nojekyll, runs smoke BEFORE push.
    seenCommands.length = 0;
    const firstPush = publishKtMaven(
      {
        sourceRepo,
        sourceRef: firstCommit,
        tag: SAMPLE_TAG,
        mirrorUrl: bareMirror,
        mirrorBranch: 'maven',
        gradleCmd: 'gradle',
        runSmoke: true,
        dryRun: false,
      },
      { runner: stubRunner },
    );
    expect(firstPush.commitCreated).toBe(true);
    expect(firstPush.tagStatus).toBe('created');
    expect(firstPush.pushed).toBe(true);
    expect(firstPush.pushedRefspecs).toEqual([
      'refs/heads/maven:refs/heads/maven',
      `refs/tags/${SAMPLE_TAG}:refs/tags/${SAMPLE_TAG}`,
    ]);

    const smokeIdx = seenCommands.findIndex((c) => c.includes(':app:assembleDebug'));
    const pushIdx = seenCommands.findIndex((c) => c.includes(' push --atomic '));
    expect(smokeIdx).toBeGreaterThan(-1);
    expect(pushIdx).toBeGreaterThan(smokeIdx);

    const indexHtml = runGit(['--git-dir', bareMirror, 'show', 'maven:index.html']);
    expect(indexHtml).toBe('<!doctype html><title>Custom Index</title>');
    const treeFiles = runGit(['--git-dir', bareMirror, 'ls-tree', '-r', '--name-only', 'maven']).split('\n');
    expect(treeFiles).toContain('.nojekyll');
    expect(treeFiles).toContain('maven/README.txt');
    expect(treeFiles).toContain(`maven/dev/pyric/pyric-android/${SAMPLE_VERSION}/pyric-android-${SAMPLE_VERSION}.aar`);

    // Idempotent re-run on same tag + commit does not push again.
    const secondRun = publishKtMaven(
      {
        sourceRepo,
        sourceRef: firstCommit,
        tag: SAMPLE_TAG,
        mirrorUrl: bareMirror,
        mirrorBranch: 'maven',
        gradleCmd: 'gradle',
        runSmoke: true,
        dryRun: false,
      },
      { runner: stubRunner },
    );
    expect(secondRun.commitCreated).toBe(false);
    expect(secondRun.tagStatus).toBe('unchanged');
    expect(secondRun.pushed).toBe(false);

    // Attempting to move an existing tag to a different source commit fails closed.
    expect(() =>
      publishKtMaven(
        {
          sourceRepo,
          sourceRef: secondCommit,
          tag: SAMPLE_TAG,
          mirrorUrl: bareMirror,
          mirrorBranch: 'maven',
          gradleCmd: 'gradle',
          runSmoke: true,
          dryRun: false,
        },
        { runner: stubRunner },
      ),
    ).toThrow(/Refusing to move existing SemVer tag/);
    },
    30_000,
  );
});

describe('publish-kt-maven.yml workflow contract', () => {
  test('declares triggers, Java 17, Gradle 8.11.1, KT_MAVEN_DEPLOY_KEY, and pinned GitHub host keys', () => {
    const workflowRaw = readFileSync(resolve(REPO_ROOT, '.github/workflows/publish-kt-maven.yml'), 'utf8');
    const parsed = Bun.YAML.parse(workflowRaw) as {
      name?: string;
      on?: {
        push?: { tags?: string[] };
        pull_request?: { paths?: string[] };
        workflow_dispatch?: { inputs?: Record<string, unknown> };
      };
      permissions?: Record<string, string>;
      jobs?: { publish?: { 'runs-on'?: string } };
    };

    expect(parsed.name).toBe('Publish Kotlin/Android Maven');
    expect(parsed.permissions).toEqual({ contents: 'read' });
    expect(parsed.jobs?.publish?.['runs-on']).toBe('ubuntu-latest');
    expect(parsed.on?.push?.tags).toEqual(['v[0-9]+.[0-9]+.[0-9]+*']);
    expect(parsed.on?.pull_request?.paths).toEqual([
      'packages/kt-client/**',
      'scripts/ci/publish-kt-maven*.ts',
      '.github/workflows/publish-kt-maven.yml',
    ]);
    expect(Object.keys(parsed.on?.workflow_dispatch?.inputs ?? {}).sort()).toEqual([
      'dry_run',
      'source_ref',
      'tag',
    ]);
    expect(workflowRaw).toContain("java-version: '17'");
    expect(workflowRaw).toContain("gradle-version: '8.11.1'");
    expect(workflowRaw).toContain('KT_MAVEN_DEPLOY_KEY');
    expect(workflowRaw).toContain('StrictHostKeyChecking=yes');
    expect(workflowRaw).toContain('AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl');
    expect(workflowRaw).toContain('--run-smoke');
  });
});
