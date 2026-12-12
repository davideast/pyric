#!/usr/bin/env bun
/**
 * Gate-time planner for `.github/workflows/release.yml`. Resolves dispatch
 * inputs or auto-detected `workflow_run` release commits on `main` into a
 * validated `should-run` decision and per-release outputs consumed by the
 * `rehearse` / `publish` / `tag` jobs.
 *
 * This script never publishes or pushes. `publish-alpha.sh --oidc` enforces its
 * own checks independently.
 */
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseNpmViewScalar } from '../lib/check-publish-version.mjs';

export type ReleaseTarget = 'pyric' | 'rules';
export type DistTag = 'exp' | 'next' | 'latest';

const LOCKSTEP_DIRS = ['pyric', 'pyric-admin', 'create-pyric', 'cli', 'ui', 'live'] as const;
const LOCKSTEP_PACKAGES = ['pyric', 'pyric-admin', 'create-pyric', '@pyric/cli', '@pyric/ui', '@pyric/live'] as const;
const ALLOWED_TAGS = new Set<DistTag>(['exp', 'next', 'latest']);
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REF_RE = /^[A-Za-z0-9._/~^-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;

export interface DetectedRelease {
  target: ReleaseTarget;
  version: string;
}

/**
 * Accepts direct / squash release commits (`release: v...` with optional `(#N)`)
 * and merge commits produced by `--merge` PR merges or the merge queue. Does
 * NOT match `chore(release): sync ...` back-merges or arbitrary body mentions.
 */
export function detectReleaseFromSubject(subject: string): DetectedRelease | null {
  const line = subject.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const direct = /^release: (rules-)?v([^\s]+)(?: \(#[0-9]+\))?$/.exec(line);
  if (direct) {
    const version = direct[2] ?? '';
    if (!VERSION_RE.test(version)) return null;
    return { target: direct[1] ? 'rules' : 'pyric', version };
  }
  const merge = /^Merge pull request #[0-9]+ from (?:[^/\s]+\/)?release\/(rules-)?v([^\s]+)$/.exec(line);
  if (merge) {
    const version = merge[2] ?? '';
    if (!VERSION_RE.test(version)) return null;
    return { target: merge[1] ? 'rules' : 'pyric', version };
  }
  return null;
}

export function tagNameFor(target: ReleaseTarget, version: string): string {
  return target === 'rules' ? `rules-v${version}` : `v${version}`;
}

export function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`expected boolean "true" or "false", got "${value}"`);
}

export interface PlanIo {
  resolveCommit(ref: string): string | null;
  isAncestor(sha: string, descendantRef: string): boolean;
  readManifestVersion(sha: string, dir: string): string | null;
  firstParent(sha: string): string | null;
  commitSubject(sha: string): string;
  remoteTagSha(tag: string): string | null;
  npmVersionPublished(pkg: string, version: string): boolean;
}

export interface DispatchInput {
  event: 'workflow_dispatch';
  oidcEnabled: boolean;
  target: string;
  version: string;
  ref: string;
  distTag: string;
  dryRun: boolean;
  pushTag: boolean;
  runId: string;
}

export interface WorkflowRunInput {
  event: 'workflow_run';
  oidcEnabled: boolean;
  autoExpEnabled: boolean;
  headSha: string;
  headBranch: string;
  runEvent: string;
  conclusion: string;
  runId: string;
}

export type PlanInput = DispatchInput | WorkflowRunInput;

export interface PlanResult {
  shouldRun: boolean;
  reason: string;
  target: ReleaseTarget;
  version: string;
  sha: string;
  distTag: DistTag;
  dryRun: boolean;
  pushTag: boolean;
  runId: string;
  tagName: string;
  allowPublished: boolean;
}

function emptySkip(reason: string): PlanResult {
  return {
    shouldRun: false,
    reason,
    target: 'pyric',
    version: '',
    sha: '',
    distTag: 'exp',
    dryRun: true,
    pushTag: false,
    runId: 'auto',
    tagName: '',
    allowPublished: false,
  };
}

function readTargetVersion(io: PlanIo, sha: string, target: ReleaseTarget): string {
  if (target === 'rules') {
    const ver = io.readManifestVersion(sha, 'rules');
    if (!ver || !VERSION_RE.test(ver)) {
      throw new Error(`packages/rules/package.json at ${sha} does not declare a valid semver version`);
    }
    return ver;
  }
  const versions = LOCKSTEP_DIRS.map((dir) => ({ dir, version: io.readManifestVersion(sha, dir) }));
  const first = versions[0]?.version;
  if (!first || !VERSION_RE.test(first)) {
    throw new Error(`packages/pyric/package.json at ${sha} does not declare a valid semver version`);
  }
  const drifted = versions.filter((entry) => entry.version !== first);
  if (drifted.length > 0) {
    throw new Error(
      `lockstep manifests disagree at ${sha}: ${versions.map((v) => `${v.dir}=${v.version ?? 'missing'}`).join(', ')}`,
    );
  }
  return first;
}

function resolveRef(io: PlanIo, ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || !REF_RE.test(trimmed) || trimmed.startsWith('-')) {
    throw new Error(`invalid ref input "${ref}"`);
  }
  // Prefer origin/<branch> over bare short names so a stale local ref in checkout cannot diverge from remote.
  if (!SHA_RE.test(trimmed) && !trimmed.startsWith('origin/') && !trimmed.startsWith('refs/')) {
    const remote = io.resolveCommit(`refs/remotes/origin/${trimmed}`);
    if (remote) return remote;
  }
  const direct = io.resolveCommit(trimmed);
  if (direct) return direct;
  throw new Error(`ref "${trimmed}" could not be resolved to a commit`);
}

function assertMerged(io: PlanIo, sha: string): void {
  const mainSha = io.resolveCommit('refs/remotes/origin/main');
  if (!mainSha) throw new Error('origin/main is not available in this checkout (fetch-depth: 0 required)');
  if (!io.isAncestor(sha, 'refs/remotes/origin/main')) {
    throw new Error(
      `commit ${sha} is not an ancestor of origin/main (${mainSha}). ` +
        `release.yml only publishes commits merged to main; pinned release-base/* cuts must use local publish for now.`,
    );
  }
}

function validateRunId(raw: string): string {
  const trimmed = raw.trim() || 'auto';
  if (trimmed !== 'auto' && !/^\d+$/.test(trimmed)) {
    throw new Error(`b_and_t_run_id must be "auto" or a numeric run ID, got "${raw}"`);
  }
  return trimmed;
}

function packagesFor(target: ReleaseTarget): readonly string[] {
  return target === 'rules' ? ['@pyric/rules'] : LOCKSTEP_PACKAGES;
}

function planDispatch(input: DispatchInput, io: PlanIo): PlanResult {
  if (!input.dryRun && !input.oidcEnabled) {
    throw new Error(
      'refusing non-dry-run publish: repository variable NPM_OIDC_ENABLED is not "true". ' +
        'Configure npm trusted publishers for all 7 packages first, or dispatch with dry_run=true to rehearse the stub.',
    );
  }
  if (input.target !== 'pyric' && input.target !== 'rules') {
    throw new Error(`unknown package input "${input.target}" (expected pyric or rules)`);
  }
  if (!ALLOWED_TAGS.has(input.distTag as DistTag)) {
    throw new Error(`unsupported dist_tag "${input.distTag}" (expected exp, next, or latest)`);
  }
  const distTag = input.distTag as DistTag;
  const runId = validateRunId(input.runId);
  const sha = resolveRef(io, input.ref || 'main');
  assertMerged(io, sha);

  const manifestVersion = readTargetVersion(io, sha, input.target);
  const requested = input.version.trim();
  if (requested !== '' && requested !== 'auto') {
    if (!VERSION_RE.test(requested)) throw new Error(`invalid version input "${requested}"`);
    if (requested !== manifestVersion) {
      throw new Error(`requested version ${requested} does not match manifest version ${manifestVersion} at ${sha}`);
    }
  }
  const version = manifestVersion;
  const tagName = tagNameFor(input.target, version);

  if (!input.dryRun && input.pushTag) {
    const existing = io.remoteTagSha(tagName);
    if (existing) {
      throw new Error(`tag ${tagName} already exists on origin at ${existing}; refusing real publish with push_tag=true`);
    }
  }

  let allowPublished = false;
  if (input.dryRun) {
    const pkgs = packagesFor(input.target);
    const published = pkgs.filter((pkg) => io.npmVersionPublished(pkg, version));
    if (published.length === pkgs.length) {
      allowPublished = true;
    } else if (published.length > 0) {
      throw new Error(
        `partial publish detected on npm for ${version}: published [${published.join(', ')}], missing [${pkgs.filter((p) => !published.includes(p)).join(', ')}]`,
      );
    }
  }

  const extra = allowPublished ? ' (already published; dry-run will skip npm publish validation)' : '';
  return {
    shouldRun: true,
    reason: `workflow_dispatch ${input.dryRun ? 'dry-run' : 'publish'} of ${input.target}@${version} under ${distTag} from ${sha}${extra}`,
    target: input.target,
    version,
    sha,
    distTag,
    dryRun: input.dryRun,
    pushTag: input.dryRun ? false : input.pushTag,
    runId,
    tagName,
    allowPublished,
  };
}

function planWorkflowRun(input: WorkflowRunInput, io: PlanIo): PlanResult {
  if (!input.oidcEnabled || !input.autoExpEnabled) {
    return emptySkip('NPM_OIDC_ENABLED and NPM_OIDC_AUTO_EXP must both be "true" for workflow_run auto-publish');
  }
  if (input.conclusion !== 'success' || input.headBranch !== 'main') {
    return emptySkip(`ignoring Build & Test run: conclusion=${input.conclusion} branch=${input.headBranch}`);
  }
  if (input.runEvent !== 'push' && input.runEvent !== 'workflow_dispatch') {
    return emptySkip(`ignoring Build & Test event=${input.runEvent} (expected push or bot workflow_dispatch)`);
  }
  if (!SHA_RE.test(input.headSha)) {
    throw new Error(`invalid workflow_run head_sha "${input.headSha}"`);
  }
  const runId = validateRunId(input.runId);
  if (runId === 'auto') throw new Error('workflow_run requires a numeric triggering run ID');
  if (!io.resolveCommit(input.headSha)) {
    throw new Error(`workflow_run head_sha ${input.headSha} is missing from checkout`);
  }
  const subject = io.commitSubject(input.headSha);
  const detected = detectReleaseFromSubject(subject);
  if (!detected) {
    return emptySkip(`head commit ${input.headSha} is not a release bump commit (subject: ${subject})`);
  }
  assertMerged(io, input.headSha);

  const manifestVersion = readTargetVersion(io, input.headSha, detected.target);
  if (manifestVersion !== detected.version) {
    throw new Error(
      `release commit ${input.headSha} subject says ${detected.version} but manifests are at ${manifestVersion}`,
    );
  }

  const tagName = tagNameFor(detected.target, detected.version);
  const existingTag = io.remoteTagSha(tagName);
  if (existingTag === input.headSha) {
    return emptySkip(`tag ${tagName} already points at ${input.headSha}; treating rerun as idempotent no-op`);
  }
  if (existingTag) {
    throw new Error(`tag ${tagName} already exists at ${existingTag}, refusing to auto-publish ${input.headSha}`);
  }

  const parent = io.firstParent(input.headSha);
  const sampleDir = detected.target === 'rules' ? 'rules' : 'pyric';
  if (parent && io.readManifestVersion(parent, sampleDir) === detected.version) {
    throw new Error(
      `first parent ${parent} already has packages/${sampleDir} at ${detected.version}; refusing auto-publish (use workflow_dispatch if intentional)`,
    );
  }

  return {
    shouldRun: true,
    reason: `workflow_run auto-exp for ${tagName} on ${input.headSha} (Build & Test ${runId})`,
    target: detected.target,
    version: detected.version,
    sha: input.headSha,
    distTag: 'exp',
    dryRun: false,
    pushTag: true,
    runId,
    tagName,
    allowPublished: false,
  };
}

export function planRelease(input: PlanInput, io: PlanIo): PlanResult {
  return input.event === 'workflow_dispatch' ? planDispatch(input, io) : planWorkflowRun(input, io);
}

function gitText(args: string[], cwd: string): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

export function makeRepoIo(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): PlanIo {
  return {
    resolveCommit(ref) {
      const out = gitText(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
      return out && SHA_RE.test(out) ? out : null;
    },
    isAncestor(sha, descendantRef) {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', sha, descendantRef], { cwd, stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    },
    readManifestVersion(sha, dir) {
      const raw = gitText(['show', `${sha}:packages/${dir}/package.json`], cwd);
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as { version?: unknown };
        return typeof parsed.version === 'string' ? parsed.version : null;
      } catch {
        return null;
      }
    },
    firstParent(sha) {
      const out = gitText(['rev-parse', '--verify', '--quiet', `${sha}^1`], cwd);
      return out && SHA_RE.test(out) ? out : null;
    },
    commitSubject(sha) {
      const out = gitText(['log', '-n', '1', '--format=%s', sha], cwd);
      if (out === null) throw new Error(`could not read subject of ${sha}`);
      return out;
    },
    remoteTagSha(tag) {
      const out = execFileSync('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (!out) return null;
      const lines = out.split('\n').map((line) => line.trim().split(/\s+/));
      const peeled = lines.find((parts) => parts[1]?.endsWith('^{}'));
      const sha = peeled?.[0] ?? lines[0]?.[0] ?? '';
      return SHA_RE.test(sha) ? sha : null;
    },
    npmVersionPublished(pkg, version) {
      let stdout: string;
      try {
        stdout = execFileSync('npm', ['view', `${pkg}@${version}`, 'version'], {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...env, NPM_CONFIG_REGISTRY: env.PYRIC_NPM_REGISTRY || 'https://registry.npmjs.org/' },
        });
      } catch (error) {
        const err = error as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
        const combined = `${String(err.stderr ?? '')}\n${String(err.stdout ?? '')}`;
        if (/\bE404\b/.test(combined)) return false;
        const first = combined.split('\n').map((line) => line.trim()).find(Boolean);
        throw new Error(`npm view ${pkg}@${version} failed: ${first ?? err.message ?? 'unknown'}`);
      }
      const out = parseNpmViewScalar(stdout);
      if (out !== version) {
        throw new Error(`npm view ${pkg}@${version} returned unexpected version "${out}"`);
      }
      return true;
    },
  };
}

export function inputFromEnv(env: NodeJS.ProcessEnv): PlanInput {
  const event = env.RELEASE_EVENT_NAME;
  const oidcEnabled = env.NPM_OIDC_ENABLED === 'true';
  if (event === 'workflow_dispatch') {
    return {
      event,
      oidcEnabled,
      target: env.INPUT_PACKAGE || 'pyric',
      version: env.INPUT_VERSION || 'auto',
      ref: env.INPUT_REF || 'main',
      distTag: env.INPUT_DIST_TAG || 'exp',
      dryRun: parseBool(env.INPUT_DRY_RUN, true),
      pushTag: parseBool(env.INPUT_PUSH_TAG, true),
      runId: env.INPUT_B_AND_T_RUN_ID || 'auto',
    };
  }
  if (event === 'workflow_run') {
    return {
      event,
      oidcEnabled,
      autoExpEnabled: env.NPM_OIDC_AUTO_EXP === 'true',
      headSha: env.WORKFLOW_RUN_HEAD_SHA || '',
      headBranch: env.WORKFLOW_RUN_HEAD_BRANCH || '',
      runEvent: env.WORKFLOW_RUN_EVENT || '',
      conclusion: env.WORKFLOW_RUN_CONCLUSION || '',
      runId: env.WORKFLOW_RUN_ID || '',
    };
  }
  throw new Error(`unsupported RELEASE_EVENT_NAME "${event ?? ''}" (expected workflow_dispatch or workflow_run)`);
}

function main(): void {
  const plan = planRelease(inputFromEnv(process.env), makeRepoIo());
  console.log(JSON.stringify(plan, null, 2));
  if (plan.allowPublished && process.env.GITHUB_ACTIONS === 'true') {
    console.log(
      `::warning::${plan.target}@${plan.version} is already published on npm; dry-run will skip npm publish --dry-run and exercise CI proof + build + pack + gates + proven-stamp only.`,
    );
  }
  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    const lines = [
      `should-run=${String(plan.shouldRun)}`,
      `package=${plan.target}`,
      `version=${plan.version}`,
      `sha=${plan.sha}`,
      `dist-tag=${plan.distTag}`,
      `dry-run=${String(plan.dryRun)}`,
      `push-tag=${String(plan.pushTag)}`,
      `run-id=${plan.runId}`,
      `tag-name=${plan.tagName}`,
      `allow-published=${String(plan.allowPublished)}`,
    ];
    appendFileSync(output, `${lines.join('\n')}\n`);
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const body = [
      '## Release plan',
      '',
      `- Decision: ${plan.shouldRun ? 'run' : 'skip'} (${plan.reason})`,
      ...(plan.shouldRun
        ? [
            `- Target: \`${plan.target}\` @ \`${plan.version}\` (tag \`${plan.tagName}\`, dist-tag \`${plan.distTag}\`)`,
            `- Release SHA: \`${plan.sha}\` (workflow GITHUB_SHA: \`${process.env.GITHUB_SHA ?? 'unset'}\`)`,
            `- Build & Test run: \`${plan.runId}\`, dry-run: \`${String(plan.dryRun)}\`, push-tag: \`${String(plan.pushTag)}\``,
          ]
        : []),
      '',
    ].join('\n');
    appendFileSync(summary, body);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.env.GITHUB_ACTIONS === 'true') {
      console.error(`::error::release-plan: ${message.replaceAll('\n', ' ')}`);
    } else {
      console.error(`release-plan: ${message}`);
    }
    process.exit(1);
  }
}
