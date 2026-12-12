#!/usr/bin/env node
/**
 * Verify a completed GitHub Actions `Build & Test` run for the exact `HEAD`
 * commit on `main`. By default (`--from-ci` mode) also downloads its
 * `packed-packages` artifact and verifies the tarballs against `manifest.json`
 * via `proven-stamp.mjs check`.
 *
 * OIDC hybrid releases pass `--verify-only --require-main-push`: the proof is
 * checked (including event/branch and merge-to-main ancestry), and no artifact
 * is downloaded because `.github/workflows/release.yml` rebuilds and repacks
 * in-job for native `npm publish --provenance` attestation.
 *
 * Usage:
 *   node scripts/lib/verify-ci-release-run.mjs <run-id|auto> <repo-root> <out-dir>
 *   node scripts/lib/verify-ci-release-run.mjs --verify-only [--require-main-push] [--print-run-id] <run-id|auto> <repo-root>
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const WORKFLOW_NAME = 'Build & Test';
const ALLOWED_MAIN_EVENTS = new Set(['push', 'workflow_dispatch']);

const REQUIRED_EXACT_JOBS = [
  'CI / required',
  'Pack the published packages',
  'Packaging gate (pack + install + subpath resolution)',
];
const HYBRID_EXTRA_EXACT_JOBS = [
  'Select required proof',
  'Build workspace packages',
  'Conformance suite',
  'Conformance gates',
];
const APP_SCENARIO_PREFIX = 'App scenarios (';
const HYBRID_REQUIRED_PREFIXES = [
  'Build all packages + run tests (',
  'Run library + UI tests (',
];

function checkPrefixGroup(jobs, prefix, label, problems) {
  const matched = jobs.filter((job) => typeof job.name === 'string' && job.name.startsWith(prefix));
  if (matched.length === 0) {
    problems.push(`run executed no "${prefix}...)" ${label}`);
    return;
  }
  const bad = matched.filter((job) => job.conclusion !== 'success');
  if (bad.length > 0) {
    problems.push(`${label} did not succeed: ${bad.map((j) => `${j.name} (${j.conclusion})`).join(', ')}`);
  }
}

export function validateCiRunProof(run, expectedHeadSha, options = {}) {
  const requireMainPush = options.requireMainPush === true;
  const problems = [];
  if (!run || typeof run !== 'object') {
    return ['GitHub Actions run metadata was empty'];
  }
  if (requireMainPush || run.workflowName !== undefined) {
    if (run.workflowName !== WORKFLOW_NAME) {
      problems.push(`run ${run.databaseId ?? '?'} belongs to workflow "${run.workflowName ?? '?'}", expected "${WORKFLOW_NAME}"`);
    }
  }
  if (requireMainPush) {
    if (run.headBranch !== 'main') {
      problems.push(`run ${run.databaseId ?? '?'} ran on branch "${run.headBranch ?? '?'}", expected "main"`);
    }
    if (!ALLOWED_MAIN_EVENTS.has(run.event)) {
      problems.push(`run ${run.databaseId ?? '?'} event was "${run.event ?? '?'}", expected push (or workflow_dispatch on main)`);
    }
  }
  if (run.headSha !== expectedHeadSha) {
    problems.push(`run ${run.databaseId ?? '?'} tested commit ${run.headSha ?? '?'}, not HEAD ${expectedHeadSha}`);
  }
  if (run.status !== 'completed') {
    problems.push(`run ${run.databaseId ?? '?'} has status "${run.status ?? '?'}", expected "completed"`);
  }
  if (run.conclusion !== 'success') {
    problems.push(`run ${run.databaseId ?? '?'} concluded with "${run.conclusion ?? '?'}", expected "success"`);
  }
  const jobs = Array.isArray(run.jobs) ? run.jobs : [];
  const failedJobs = jobs.filter((job) => job.conclusion !== 'success' && job.conclusion !== 'skipped');
  if (failedJobs.length > 0) {
    problems.push(
      `run has non-passing job(s): ${failedJobs.map((job) => `${job.name} (${job.conclusion ?? job.status})`).join(', ')}`,
    );
  }
  const requiredExact = requireMainPush ? [...REQUIRED_EXACT_JOBS, ...HYBRID_EXTRA_EXACT_JOBS] : REQUIRED_EXACT_JOBS;
  for (const requiredName of requiredExact) {
    const match = jobs.find((job) => job.name === requiredName);
    if (!match || match.conclusion !== 'success') {
      problems.push(`required job "${requiredName}" did not succeed (found: ${match ? match.conclusion : 'missing'})`);
    }
  }
  checkPrefixGroup(jobs, APP_SCENARIO_PREFIX, 'app scenario shard(s)', problems);
  if (requireMainPush) {
    for (const prefix of HYBRID_REQUIRED_PREFIXES) {
      checkPrefixGroup(jobs, prefix, 'shard(s)', problems);
    }
  }
  return problems;
}

/** Prefer a push-to-main run over a workflow_dispatch run; ignore schedules (which skip packaging). */
export function selectAutoRun(runs, headSha) {
  const candidates = (Array.isArray(runs) ? runs : []).filter(
    (run) =>
      run &&
      run.headSha === headSha &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      (run.workflowName === undefined || run.workflowName === WORKFLOW_NAME) &&
      (run.headBranch === undefined || run.headBranch === 'main'),
  );
  const push = candidates.find((run) => run.event === 'push');
  if (push) return push;
  const dispatch = candidates.find((run) => run.event === 'workflow_dispatch');
  if (dispatch) return dispatch;
  return candidates.find((run) => run.event === undefined) ?? null;
}

export function parseArgs(argv) {
  let verifyOnly = false;
  let requireMainPush = false;
  let printRunId = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === '--verify-only') verifyOnly = true;
    else if (arg === '--require-main-push') requireMainPush = true;
    else if (arg === '--print-run-id') printRunId = true;
    else if (arg.startsWith('-')) return { error: `unknown flag "${arg}"` };
    else positional.push(arg);
  }
  const expected = verifyOnly ? 2 : 3;
  if (positional.length !== expected) {
    return {
      error:
        'usage: verify-ci-release-run.mjs [--verify-only] [--require-main-push] [--print-run-id] <run-id|auto> <repo-root> [<out-dir>]',
    };
  }
  const [runSpec, repoRootArg, outDirArg] = positional;
  return { verifyOnly, requireMainPush, printRunId, runSpec, repoRootArg, outDirArg };
}

function execText(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function hasRef(ref, repoRoot) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repoRoot, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function assertMergedToMain(headSha, repoRoot) {
  if (!hasRef('refs/remotes/origin/main', repoRoot)) {
    throw new Error(
      `origin/main is not fetched locally, cannot verify ${headSha} is merged to main (use fetch-depth: 0 or git fetch origin main)`,
    );
  }
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', headSha, 'refs/remotes/origin/main'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
  } catch {
    const mainSha = execText('git', ['rev-parse', 'refs/remotes/origin/main'], repoRoot);
    throw new Error(
      `commit ${headSha} is not merged to origin/main (${mainSha}). ` +
        `OIDC hybrid publish requires a commit on main; unmerged PRs and pinned release-base/* cuts are out of scope for release.yml.`,
    );
  }
}

function resolveRunId(spec, headSha, repoRoot) {
  if (spec !== 'auto') {
    if (!/^\d+$/.test(spec)) {
      throw new Error(`expected a numeric GitHub Actions run ID or "auto", received "${spec}"`);
    }
    return spec;
  }
  const raw = execText(
    'gh',
    [
      'run', 'list', '--workflow', 'build.yml', '--branch', 'main', '--limit', '50',
      '--json', 'databaseId,status,conclusion,headSha,headBranch,event,workflowName',
    ],
    repoRoot,
  );
  const green = selectAutoRun(JSON.parse(raw), headSha);
  if (!green) {
    throw new Error(`no completed green push-to-main Build & Test run found for commit ${headSha}`);
  }
  return String(green.databaseId);
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    process.exit(2);
  }
  const repoRoot = resolve(parsed.repoRootArg);
  const status = execText('git', ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], repoRoot);
  if (status !== '') {
    console.error('verify-ci-release-run: working tree is not clean; commit or stash changes before verifying/publishing from CI');
    process.exit(1);
  }
  const headSha = execText('git', ['rev-parse', 'HEAD'], repoRoot);
  if (parsed.requireMainPush) {
    assertMergedToMain(headSha, repoRoot);
  }
  const runId = resolveRunId(parsed.runSpec, headSha, repoRoot);
  const runJson = execText(
    'gh',
    ['run', 'view', runId, '--json', 'databaseId,headSha,headBranch,event,workflowName,status,conclusion,url,jobs'],
    repoRoot,
  );
  const run = JSON.parse(runJson);
  const problems = validateCiRunProof(run, headSha, { requireMainPush: parsed.requireMainPush });
  if (problems.length > 0) {
    console.error(`verify-ci-release-run: refusing CI run ${runId} (${run.url ?? 'no url'}):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  if (!parsed.verifyOnly) {
    const outDir = resolve(parsed.outDirArg);
    if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    execFileSync('gh', ['run', 'download', runId, '-n', 'packed-packages', '-D', outDir], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
    execFileSync(process.execPath, [resolve(repoRoot, 'scripts/lib/proven-stamp.mjs'), 'check', outDir, repoRoot], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }

  if (parsed.printRunId) {
    console.log(runId);
    console.error(`verify-ci-release-run: CI run ${runId} (${run.url}) verified for ${headSha}`);
  } else {
    console.log(`verify-ci-release-run: CI run ${runId} (${run.url}) verified for ${headSha}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`verify-ci-release-run: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
