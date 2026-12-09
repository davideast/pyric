/**
 * SemVer validation, artifact verification gates, and static site metadata
 * rendering for the `davideast/pyric-kt` GitHub Pages Maven repository.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_MIRROR_BRANCH = 'maven';
export const SOURCE_SUBDIR = 'packages/kt-client';
export const SOURCE_REPO_HTTPS_URL = 'https://github.com/davideast/pyric';
export const MIRROR_REPO_HTTPS_URL = 'https://github.com/davideast/pyric-kt.git';
export const MAVEN_PAGES_URL = 'https://davideast.github.io/pyric-kt/maven';
export const MAVEN_GROUP_ID = 'dev.pyric';
export const MAVEN_GROUP_PATH = 'dev/pyric';
export const MAVEN_SUBDIR = 'maven';

export const SEMVER_TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const MAVEN_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const FORBIDDEN_CLASS_PREFIXES = [
  'com/google/android/gms/tasks/',
  'kotlinx/coroutines/tasks/',
] as const;

export const FORBIDDEN_ANDROID_CLASSES = [
  'com/google/firebase/FirebaseException.class',
  'com/google/firebase/FirebaseApiNotAvailableException.class',
] as const;

export const MAX_ANDROID_BYTECODE_MAJOR = 61; // Java 17
export const MAX_JVM_BYTECODE_MAJOR = 55; // Java 11
export const EXPECTED_KOTLIN_METADATA_VERSION = [2, 0, 0] as const;

export const DEFAULT_INDEX_HTML = [
  '<!doctype html>',
  '<meta charset="utf-8">',
  '<title>Pyric Kotlin &amp; Android Maven Repository</title>',
  `<p>Public Maven repository for <a href="${SOURCE_REPO_HTTPS_URL}">davideast/pyric</a>. Configure Gradle with <code>${MAVEN_PAGES_URL}</code>.</p>`,
  '',
].join('\n');

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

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

export interface MavenArtifactSpec {
  readonly artifactId: string;
  readonly packaging: 'aar' | 'jar';
  readonly forbidGmsTasksClasses: boolean;
  readonly requiredClasses: readonly string[];
  readonly javapSampleClasses: readonly string[];
  readonly maxBytecodeMajor: number;
}

export const PUBLISHED_ARTIFACTS: readonly MavenArtifactSpec[] = [
  {
    artifactId: 'pyric-android',
    packaging: 'aar',
    forbidGmsTasksClasses: true,
    requiredClasses: [
      'com/google/firebase/FirebaseApp.class',
      'com/google/firebase/storage/CancellableTask.class',
    ],
    javapSampleClasses: [
      'com.google.firebase.FirebaseApp',
      'com.google.firebase.storage.CancellableTask',
    ],
    maxBytecodeMajor: MAX_ANDROID_BYTECODE_MAJOR,
  },
  {
    artifactId: 'pyric-debug-compose',
    packaging: 'aar',
    forbidGmsTasksClasses: true,
    requiredClasses: ['dev/pyric/debug/PyricDebugController.class'],
    javapSampleClasses: ['dev.pyric.debug.PyricDebugController'],
    maxBytecodeMajor: MAX_ANDROID_BYTECODE_MAJOR,
  },
  {
    artifactId: 'pyric-kt',
    packaging: 'jar',
    forbidGmsTasksClasses: true,
    requiredClasses: ['com/google/firebase/FirebaseApp.class'],
    javapSampleClasses: ['com.google.firebase.FirebaseApp'],
    maxBytecodeMajor: MAX_JVM_BYTECODE_MAJOR,
  },
  {
    artifactId: 'pyric-gms-tasks-stub',
    packaging: 'jar',
    forbidGmsTasksClasses: false,
    requiredClasses: [
      'com/google/android/gms/tasks/Task.class',
      'kotlinx/coroutines/tasks/TasksKt.class',
    ],
    javapSampleClasses: ['com.google.android.gms.tasks.Task'],
    maxBytecodeMajor: MAX_JVM_BYTECODE_MAJOR,
  },
];

export interface JavapClassInfo {
  readonly majorVersion: number;
  readonly kotlinMetadataVersion: readonly [number, number, number] | null;
}

export interface VerifiedClassReport {
  readonly artifactId: string;
  readonly className: string;
  readonly majorVersion: number;
  readonly kotlinMetadataVersion: readonly [number, number, number];
}

export interface MavenVerificationReport {
  readonly version: string;
  readonly verifiedArtifacts: readonly string[];
  readonly checkedClasses: readonly VerifiedClassReport[];
}

export interface MavenReadmeInput {
  readonly version: string;
  readonly sourceRef: string;
  readonly sourceCommit: string;
  readonly tag?: string;
}

export function defaultCommandRunner(invocation: CommandInvocation): CommandResult {
  const spawnResult: SpawnSyncReturns<Buffer> = spawnSync(invocation.command, [...invocation.args], {
    cwd: invocation.cwd,
    input: invocation.input,
    maxBuffer: MAX_BUFFER_BYTES,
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

export function runChecked(
  runner: CommandRunner,
  invocation: CommandInvocation,
  context: string,
): CommandResult {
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

function hasValidPrereleaseSegments(value: string): boolean {
  if (value.includes('..') || value.endsWith('.') || value.endsWith('-')) {
    return false;
  }
  const dashIndex = value.indexOf('-');
  if (dashIndex !== -1) {
    const prerelease = value.slice(dashIndex + 1);
    const segments = prerelease.split('.');
    if (segments.some((segment) => segment.length === 0)) {
      return false;
    }
  }
  return true;
}

export function isValidSemverTag(tag: string): boolean {
  return SEMVER_TAG_PATTERN.test(tag) && hasValidPrereleaseSegments(tag);
}

export function validateSemverTag(tag: string): string {
  if (!isValidSemverTag(tag)) {
    throw new Error(
      `Invalid SemVer tag "${tag}". Expected format matching ${SEMVER_TAG_PATTERN.source} (for example v0.1.0-alpha.41; rules-v* tags are rejected).`,
    );
  }
  return tag;
}

export function isValidMavenVersion(version: string): boolean {
  return MAVEN_VERSION_PATTERN.test(version) && hasValidPrereleaseSegments(version);
}

export function validateMavenVersion(version: string): string {
  if (!isValidMavenVersion(version)) {
    throw new Error(
      `Invalid Maven version "${version}". Expected SemVer without leading "v" matching ${MAVEN_VERSION_PATTERN.source}.`,
    );
  }
  return version;
}

export function parseJavapClassInfo(javapOutput: string): JavapClassInfo {
  const majorMatch = /major version:\s*(\d+)/.exec(javapOutput);
  if (majorMatch === null || majorMatch[1] === undefined) {
    throw new Error(`Could not parse Java class major version from javap output:\n${javapOutput.slice(0, 400)}`);
  }
  const majorVersion = Number.parseInt(majorMatch[1], 10);
  const mvMatch = /kotlin\.Metadata\([\s\S]*?mv=\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/.exec(javapOutput);
  let kotlinMetadataVersion: readonly [number, number, number] | null = null;
  if (mvMatch !== null && mvMatch[1] !== undefined && mvMatch[2] !== undefined && mvMatch[3] !== undefined) {
    kotlinMetadataVersion = [
      Number.parseInt(mvMatch[1], 10),
      Number.parseInt(mvMatch[2], 10),
      Number.parseInt(mvMatch[3], 10),
    ];
  }
  return { majorVersion, kotlinMetadataVersion };
}

function listJarEntries(runner: CommandRunner, jarPath: string, context: string): string[] {
  const res = runChecked(runner, { command: 'jar', args: ['tf', jarPath] }, context);
  return res.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function extractAarClassesJar(
  runner: CommandRunner,
  aarPath: string,
  extractDir: string,
  artifactId: string,
): string {
  mkdirSync(extractDir, { recursive: true });
  runChecked(
    runner,
    { command: 'jar', args: ['xf', aarPath, 'classes.jar'], cwd: extractDir },
    `extract classes.jar from ${artifactId} AAR`,
  );
  const classesJar = join(extractDir, 'classes.jar');
  if (!existsSync(classesJar)) {
    throw new Error(`${artifactId} AAR at ${aarPath} did not contain classes.jar.`);
  }
  return classesJar;
}

function verifyPomAndModuleMetadata(mavenRoot: string, version: string): void {
  const androidDir = join(mavenRoot, MAVEN_GROUP_PATH, 'pyric-android', version);
  const androidPom = readFileSync(join(androidDir, `pyric-android-${version}.pom`), 'utf8');
  const androidModule = readFileSync(join(androidDir, `pyric-android-${version}.module`), 'utf8');

  if (androidPom.includes('pyric-gms-tasks-stub') || androidModule.includes('pyric-gms-tasks-stub')) {
    throw new Error('pyric-android metadata must NEVER depend on pyric-gms-tasks-stub.');
  }
  for (const requiredDep of ['play-services-tasks', 'kotlinx-coroutines-play-services']) {
    if (!androidPom.includes(requiredDep)) {
      throw new Error(`pyric-android-${version}.pom is missing required dependency "${requiredDep}".`);
    }
    if (!androidModule.includes(requiredDep)) {
      throw new Error(`pyric-android-${version}.module is missing required dependency "${requiredDep}".`);
    }
  }

  const composeDir = join(mavenRoot, MAVEN_GROUP_PATH, 'pyric-debug-compose', version);
  const composePom = readFileSync(join(composeDir, `pyric-debug-compose-${version}.pom`), 'utf8');
  if (composePom.includes('pyric-gms-tasks-stub')) {
    throw new Error('pyric-debug-compose POM must NEVER depend on pyric-gms-tasks-stub.');
  }
  if (!composePom.includes('pyric-android')) {
    throw new Error(`pyric-debug-compose-${version}.pom is missing required dependency "pyric-android".`);
  }

  const ktDir = join(mavenRoot, MAVEN_GROUP_PATH, 'pyric-kt', version);
  const ktPom = readFileSync(join(ktDir, `pyric-kt-${version}.pom`), 'utf8');
  if (!ktPom.includes('pyric-gms-tasks-stub')) {
    throw new Error(`pyric-kt-${version}.pom is missing required dependency "pyric-gms-tasks-stub".`);
  }
}

export function verifyMavenRepository(input: {
  readonly mavenRoot: string;
  readonly version: string;
  readonly inspectDir: string;
  readonly runner: CommandRunner;
}): MavenVerificationReport {
  const { mavenRoot, version, inspectDir, runner } = input;
  const verifiedArtifacts: string[] = [];
  const checkedClasses: VerifiedClassReport[] = [];

  for (const spec of PUBLISHED_ARTIFACTS) {
    const artifactDir = join(mavenRoot, MAVEN_GROUP_PATH, spec.artifactId, version);
    const archivePath = join(artifactDir, `${spec.artifactId}-${version}.${spec.packaging}`);
    const pomPath = join(artifactDir, `${spec.artifactId}-${version}.pom`);
    const modulePath = join(artifactDir, `${spec.artifactId}-${version}.module`);

    for (const requiredFile of [archivePath, pomPath, modulePath]) {
      if (!existsSync(requiredFile)) {
        throw new Error(`Missing expected Maven artifact file: ${requiredFile}`);
      }
    }

    const classesJarPath =
      spec.packaging === 'aar'
        ? extractAarClassesJar(runner, archivePath, join(inspectDir, spec.artifactId), spec.artifactId)
        : archivePath;

    const entries = listJarEntries(runner, classesJarPath, `list classes in ${spec.artifactId}`);
    if (spec.forbidGmsTasksClasses) {
      const forbidden = entries.filter((entry) =>
        FORBIDDEN_CLASS_PREFIXES.some((prefix) => entry.startsWith(prefix)),
      );
      if (forbidden.length > 0) {
        throw new Error(
          `${spec.artifactId} bundled forbidden GMS/Coroutines Tasks classes: ${forbidden.slice(0, 10).join(', ')}`,
        );
      }
    }
    if (spec.packaging === 'aar') {
      const forbiddenAndroid = entries.filter((entry) =>
        (FORBIDDEN_ANDROID_CLASSES as readonly string[]).includes(entry),
      );
      if (forbiddenAndroid.length > 0) {
        throw new Error(
          `${spec.artifactId} bundled forbidden play-services-basement classes: ${forbiddenAndroid.join(', ')}`,
        );
      }
    }

    for (const requiredClass of spec.requiredClasses) {
      if (!entries.includes(requiredClass)) {
        throw new Error(`${spec.artifactId} archive is missing expected class ${requiredClass}.`);
      }
    }

    for (const sampleClass of spec.javapSampleClasses) {
      const javapRes = runChecked(
        runner,
        { command: 'javap', args: ['-v', '-cp', classesJarPath, sampleClass] },
        `inspect bytecode and Kotlin metadata for ${spec.artifactId}:${sampleClass}`,
      );
      const parsed = parseJavapClassInfo(javapRes.stdout.toString('utf8'));
      if (parsed.majorVersion > spec.maxBytecodeMajor) {
        throw new Error(
          `${spec.artifactId}:${sampleClass} bytecode major version ${String(parsed.majorVersion)} exceeds maximum ${String(spec.maxBytecodeMajor)}.`,
        );
      }
      if (parsed.kotlinMetadataVersion === null) {
        throw new Error(`${spec.artifactId}:${sampleClass} is missing @kotlin.Metadata annotation.`);
      }
      const [maj, min, patch] = parsed.kotlinMetadataVersion;
      if (
        maj !== EXPECTED_KOTLIN_METADATA_VERSION[0] ||
        min !== EXPECTED_KOTLIN_METADATA_VERSION[1] ||
        patch !== EXPECTED_KOTLIN_METADATA_VERSION[2]
      ) {
        throw new Error(
          `${spec.artifactId}:${sampleClass} has Kotlin metadata mv=[${maj},${min},${patch}], expected mv=[2,0,0].`,
        );
      }
      checkedClasses.push({
        artifactId: spec.artifactId,
        className: sampleClass,
        majorVersion: parsed.majorVersion,
        kotlinMetadataVersion: parsed.kotlinMetadataVersion,
      });
    }

    verifiedArtifacts.push(`${MAVEN_GROUP_ID}:${spec.artifactId}:${version}`);
  }

  verifyPomAndModuleMetadata(mavenRoot, version);

  return {
    version,
    verifiedArtifacts,
    checkedClasses,
  };
}

export function renderMavenReadme(input: MavenReadmeInput): string {
  const shortSha = input.sourceCommit.slice(0, 12);
  const provenanceRef = input.tag ?? input.sourceRef;
  return [
    'Pyric public static Maven repository root. Artifacts live under dev/pyric/.',
    '',
    `Repository URL: ${MAVEN_PAGES_URL}`,
    `Latest published version: ${input.version}`,
    '',
    'Gradle configuration:',
    `  maven { url = uri("${MAVEN_PAGES_URL}") }`,
    '',
    'Published coordinates:',
    `  - ${MAVEN_GROUP_ID}:pyric-android:${input.version} (Android AAR)`,
    `  - ${MAVEN_GROUP_ID}:pyric-debug-compose:${input.version} (Android AAR)`,
    `  - ${MAVEN_GROUP_ID}:pyric-kt:${input.version} (Pure-JVM JAR)`,
    `  - ${MAVEN_GROUP_ID}:pyric-gms-tasks-stub:${input.version} (Pure-JVM stub JAR for pyric-kt only)`,
    '',
    'Provenance:',
    `  - Source repository: ${SOURCE_REPO_HTTPS_URL}`,
    `  - Source path: ${SOURCE_SUBDIR}`,
    `  - Source ref: ${provenanceRef}`,
    `  - Source commit: ${shortSha} (${input.sourceCommit})`,
    '',
  ].join('\n');
}
