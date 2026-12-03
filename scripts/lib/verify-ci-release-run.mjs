#!/usr/bin/env node
/**
 * Verify a completed GitHub Actions `Build & Test` run for the exact `HEAD`
 * commit on `main`, download its `packed-packages` artifact, and verify the
 * tarballs against `manifest.json` via `proven-stamp.mjs check`.
 *
 * Usage:
 *   node scripts/lib/verify-ci-release-run.mjs <run-id|auto> <repo-root> <out-dir>
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REQUIRED_EXACT_JOBS = [
  'CI / required',
  'Pack the published packages',
  'Packaging gate (pack + install + subpath resolution)',
];
const APP_SCENARIO_PREFIX = 'App scenarios (';

export function validateCiRunProof(run, expectedHeadSha) {
  const problems = [];
  if (!run || typeof run !== 'object') {
    return ['GitHub Actions run metadata was empty'];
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
  for (const requiredName of REQUIRED_EXACT_JOBS) {
    const match = jobs.find((job) => job.name === requiredName);
    if (!match || match.conclusion !== 'success') {
      problems.push(`required job "${requiredName}" did not succeed (found: ${match ? match.conclusion : 'missing'})`);
    }
  }
  const appJobs = jobs.filter((job) => typeof job.name === 'string' && job.name.startsWith(APP_SCENARIO_PREFIX));
  if (appJobs.length === 0) {
    problems.push('run executed no "App scenarios (...)" shards');
  } else {
    const badAppJobs = appJobs.filter((job) => job.conclusion !== 'success');
    if (badAppJobs.length > 0) {
      problems.push(`app scenario shard(s) did not succeed: ${badAppJobs.map((j) => `${j.name} (${j.conclusion})`).join(', ')}`);
    }
  }
  return problems;
}

function execText(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function resolveRunId(spec, headSha, repoRoot) {
  if (spec !== 'auto') {
    if (!/^\d+$/.test(spec)) {
      throw new Error(`--from-ci expects a numeric GitHub Actions run ID or "auto", received "${spec}"`);
    }
    return spec;
  }
  const raw = execText(
    'gh',
    ['run', 'list', '--workflow', 'build.yml', '--branch', 'main', '--limit', '25', '--json', 'databaseId,status,conclusion,headSha'],
    repoRoot,
  );
  const runs = JSON.parse(raw);
  const green = runs.find((run) => run.headSha === headSha && run.status === 'completed' && run.conclusion === 'success');
  if (!green) {
    throw new Error(`no completed green Build & Test run found on main for commit ${headSha}`);
  }
  return String(green.databaseId);
}

function main() {
  const [runSpec, repoRootArg, outDirArg] = process.argv.slice(2);
  if (!runSpec || !repoRootArg || !outDirArg) {
    console.error('usage: verify-ci-release-run.mjs <run-id|auto> <repo-root> <out-dir>');
    process.exit(2);
  }
  const repoRoot = resolve(repoRootArg);
  const outDir = resolve(outDirArg);
  const status = execText('git', ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], repoRoot);
  if (status !== '') {
    console.error('verify-ci-release-run: working tree is not clean; commit or stash changes before publishing from CI');
    process.exit(1);
  }
  const headSha = execText('git', ['rev-parse', 'HEAD'], repoRoot);
  const runId = resolveRunId(runSpec, headSha, repoRoot);
  const runJson = execText(
    'gh',
    ['run', 'view', runId, '--json', 'databaseId,headSha,status,conclusion,url,jobs'],
    repoRoot,
  );
  const run = JSON.parse(runJson);
  const problems = validateCiRunProof(run, headSha);
  if (problems.length > 0) {
    console.error(`verify-ci-release-run: refusing CI run ${runId} (${run.url ?? 'no url'}):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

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
  console.log(`verify-ci-release-run: CI run ${runId} (${run.url}) verified for ${headSha}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`verify-ci-release-run: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
