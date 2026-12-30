#!/usr/bin/env bun
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { NESTED_PROJECTS } from '../../test/apps/nested-projects.ts';
import { discoverScenarios, type Scenario } from '../../test/apps/shard-plan.ts';
import {
  isEveryAppPipelineInput,
  matchesAuthDifferentialGraph,
  matchesFirestoreDifferentialGraph,
  matchesPolicyOracleGraph,
  matchesRtdbDifferentialGraph,
  matchesStorageDifferentialGraph,
  selectGraphAppSignals,
} from './graph-plan.ts';
import {
  requiresPackagingProof,
  RULES_ONLY_PROOF,
  selectPrCheckSet,
  selectShadowCheckSet,
  type ChangedPath,
  type CheckSetInput,
  type PrCheckSet,
  type ShadowCheckSet,
} from './check-set.ts';

export function parseNameStatus(output: string): ChangedPath[] {
  const fields = output.split('\0');
  if (fields.at(-1) === '') fields.pop();
  const paths: ChangedPath[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) throw new Error('git diff emitted an empty status');
    if (status.startsWith('R') || status.startsWith('C')) {
      const previousPath = fields[index++];
      const path = fields[index++];
      if (!previousPath || !path) throw new Error(`git diff emitted an incomplete ${status} record`);
      paths.push({ path, previousPath });
      continue;
    }
    const path = fields[index++];
    if (!path) throw new Error(`git diff emitted an incomplete ${status} record`);
    paths.push({ path });
  }
  return paths;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function labels(): string[] {
  const value = process.env.CI_PR_LABELS_JSON;
  if (!value) return [];
  const parsed = JSON.parse(value) as unknown;
  if (parsed === null) return [];
  if (!Array.isArray(parsed) || !parsed.every((label) => typeof label === 'string')) {
    throw new Error('CI_PR_LABELS_JSON must be a JSON string array');
  }
  return parsed;
}

/** A merge group carries no labels and holds several pull requests, any of
 *  which may have asked for packaging proof, so it runs every packaging
 *  consumer rather than guess. */
function isMergeGroup(event: CheckSetInput['event']): boolean {
  return event === 'merge_group';
}

function isMainOrStagingDispatch(event: CheckSetInput['event'], ref: string | undefined): boolean {
  if (event !== 'workflow_dispatch' || ref === undefined) return false;
  return ref === 'refs/heads/main' || ref.startsWith('refs/heads/merge-queue/');
}

export function determinePackaging(input: {
  event: CheckSetInput['event'];
  ref?: string;
  labels: string[];
  paths: ChangedPath[];
}): boolean {
  const isPushToMain = input.event === 'push';
  return isPushToMain
    || isMergeGroup(input.event)
    || isMainOrStagingDispatch(input.event, input.ref)
    || input.labels.includes('ci-packaging')
    || requiresPackagingProof(input.paths);
}

/** The release-shaped packaging consumers: the install matrix (beyond the
 *  diff-selected pull request case) and the standalone smoke. A pull request
 *  opts in with the `ci-packaging` label; a merge group always runs them;
 *  the Actions merge queue forwards `dispatchReleaseProof` when the staged
 *  pull request carried `ci-packaging`. */
export function determineReleaseProof(input: {
  event: CheckSetInput['event'];
  labels: string[];
  dispatchReleaseProof?: boolean;
}): boolean {
  return isMergeGroup(input.event)
    || Boolean(input.dispatchReleaseProof)
    || input.labels.includes('ci-packaging');
}

export function determineRtdbDifferential(input: {
  event: CheckSetInput['event'];
  paths: ChangedPath[];
}): boolean {
  if (input.event !== 'pull_request') return true;
  return matchesRtdbDifferentialGraph(input.paths);
}

export function determineFirestoreDifferential(input: {
  event: CheckSetInput['event'];
  paths: ChangedPath[];
}): boolean {
  if (input.event !== 'pull_request') return true;
  return matchesFirestoreDifferentialGraph(input.paths);
}

export function determineAuthDifferential(input: {
  event: CheckSetInput['event'];
  paths: ChangedPath[];
}): boolean {
  if (input.event !== 'pull_request') return true;
  return matchesAuthDifferentialGraph(input.paths);
}

export function determineStorageDifferential(input: {
  event: CheckSetInput['event'];
  paths: ChangedPath[];
}): boolean {
  if (input.event !== 'pull_request') return true;
  return matchesStorageDifferentialGraph(input.paths);
}

export function determinePolicyOracle(input: {
  event: CheckSetInput['event'];
  paths: ChangedPath[];
}): boolean {
  if (input.event !== 'pull_request') return true;
  return matchesPolicyOracleGraph(input.paths);
}

/** The labels that run every app scenario on a pull request. */
const EVERY_APP_LABELS = ['ci-full', 'ci-slow-scenarios'];

/**
 * A fixed, fast set of scenarios that together drive each real entry point,
 * picked from main's recorded times:
 * - live-pass-through (29 s): the Vite dev server with `pyricLive()`, a
 *   `node --import @pyric/live/register` process using firebase-admin, and
 *   the page in Chromium.
 * - served-page-imports-pyric-auth (17 s): a sandbox app on the Vite dev
 *   server with `pyric()`, signing in and reading data in Chromium.
 * - functions-http-hosted (9 s): the `pyric sandbox --hosted` command, the
 *   Node host, with a registered Node process.
 * - nextjs-template: scaffolded split-port Next.js app (`next dev` on port A
 *   proxying to the sandbox host on port B, in-process and hosted).
 * - nextjs16-firebase-imports: Next 16 Turbopack + webpack server externals
 *   and register refusal stop.
 */
export const SMOKE_SCENARIOS: readonly string[] = [
  'live-pass-through',
  'served-page-imports-pyric-auth',
  'functions-http-hosted',
  'nextjs-template',
  'nextjs16-firebase-imports',
];

/** Every app scenario that scaffolds a create-pyric template: the nested
 *  template installs declared in test/apps/nested-projects.ts plus
 *  nextjs-template, which scaffolds `--template nextjs` over its own root (#2062). */
export const CREATE_PYRIC_TEMPLATE_SCENARIOS: readonly string[] = [
  ...new Set([
    ...NESTED_PROJECTS.flatMap((project) => {
      if ('template' in project.manifest) {
        return [project.app];
      }
      return [];
    }),
    'nextjs-template',
  ]),
].sort();

const VERIFY_SCENARIOS: readonly string[] = [
  'storage-per-bucket-rules',
  'rtdb-verify-reads-and-denials',
];

/** What the app scenario jobs run: every app that is not slow, some of them, or none. */
export type AppScenarioSelection =
  | { kind: 'all' }
  | { kind: 'some'; apps: string[] }
  | { kind: 'none' };

/**
 * The app scenario directories a pull request body names as `test/apps/<name>`
 * (AGENTS.md boundary 7 asks every body to name its integration test). Names
 * that are not scenarios, such as `test/apps/run.ts`, are left to the caller.
 */
export function scenariosNamedIn(body: string): string[] {
  const named = [...body.matchAll(/test\/apps\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/g)].map((match) => match[1]!);
  return [...new Set(named)];
}

/** A path under test/apps outside every scenario directory. Not a valid directory name. */
const SHARED = '\0shared';

/**
 * The scenario a changed path belongs to; SHARED for any other path under
 * test/apps (the runner, its libraries and tests, or a scenario directory
 * this checkout no longer has); nothing for a path outside test/apps.
 */
function appOfPath(path: string, scenarios: ReadonlySet<string>): string | undefined {
  const match = /^test\/apps\/(.+)$/.exec(path);
  if (!match) return undefined;
  const [first, ...rest] = match[1]!.split('/');
  const isScenarioFile = rest.length > 0 && scenarios.has(first!);
  return isScenarioFile ? first! : SHARED;
}

/**
 * The app scenarios a run drives. Outside pull requests (push to main, the
 * nightly schedule, a merge group, a manual run) and on a pull request with
 * the `ci-full` or `ci-slow-scenarios` label: every app. On any other pull
 * request: the scenarios whose files it changes and the ones its body names,
 * plus SMOKE_SCENARIOS when it changes code the scenarios run, less the slow
 * ones, which the Slow app scenarios workflow runs. A change to the runner or
 * its shared files under test/apps, or to EVERY_APP_INPUTS, changes every
 * scenario's run, so it runs every app.
 */
export function selectAppScenarios(input: {
  event: CheckSetInput['event'];
  labels: readonly string[];
  paths: readonly ChangedPath[];
  body: string;
  scenarios: readonly Scenario[];
}): AppScenarioSelection {
  if (input.event !== 'pull_request') return { kind: 'all' };
  const hasEveryAppLabel = input.labels.some((label) => EVERY_APP_LABELS.includes(label));
  if (hasEveryAppLabel) return { kind: 'all' };
  const names = new Set(input.scenarios.map((scenario) => scenario.name));
  const slow = new Set(input.scenarios.filter((scenario) => scenario.slow).map((scenario) => scenario.name));
  const touched = input.paths.flatMap(({ path, previousPath }) => (previousPath === undefined ? [path] : [path, previousPath]));
  if (touched.some((path) => isEveryAppPipelineInput(path))) return { kind: 'all' };
  const owners = touched.map((path) => appOfPath(path, names)).filter((owner) => owner !== undefined);
  if (owners.includes(SHARED)) return { kind: 'all' };
  const named = scenariosNamedIn(input.body).filter((name) => names.has(name));
  const signals = selectGraphAppSignals(touched);
  if (signals.everyApp) return { kind: 'all' };
  const smoke = signals.smoke ? SMOKE_SCENARIOS : [];
  const targeted = [
    ...(signals.createPyric ? CREATE_PYRIC_TEMPLATE_SCENARIOS : []),
    ...(signals.remoteCli ? ['remote-sandbox-discovery'] : []),
    ...(signals.verify ? VERIFY_SCENARIOS : []),
  ];
  const apps = [...new Set([...smoke, ...targeted, ...owners, ...named])].filter((name) => !slow.has(name)).sort();
  return apps.length === 0 ? { kind: 'none' } : { kind: 'some', apps };
}

/**
 * The `--apps` file test/apps/shard-plan.ts reads. With no app selected it
 * says every app, so the plan step still plans a matrix; the jobs then skip.
 */
export function appSelectionFile(selection: AppScenarioSelection): string {
  const apps = selection.kind === 'some' ? selection.apps : 'all';
  return `${JSON.stringify({ apps })}\n`;
}

/**
 * The job summary section for the shadow selection: the set it would pick,
 * what that set would run, and the set that runs and gates this run.
 */
export function shadowSummary(input: { shadowCheckSet: ShadowCheckSet; checkSet: PrCheckSet }): string {
  const wouldRun = input.shadowCheckSet === 'rules-only'
    ? ['', 'It would run:', ...RULES_ONLY_PROOF.map((command) => `- \`${command}\``)]
    : [];
  return [
    '## Shadow check set',
    '',
    `Shadow selection: \`${input.shadowCheckSet}\` (recorded only, it gates nothing)`,
    ...wouldRun,
    '',
    `Check set that runs and gates: \`${input.checkSet}\``,
    '',
  ].join('\n');
}

function main(): void {
  const event = env('CI_EVENT_NAME') as CheckSetInput['event'];
  const paths = event === 'pull_request'
    ? parseNameStatus(execFileSync('git', [
      'diff', '--name-status', '-z', '--find-renames',
      `${env('CI_BASE_SHA')}...${env('CI_HEAD_SHA')}`,
    ], { encoding: 'utf8' }))
    : [];
  const prLabels = labels();
  const checkSet = selectPrCheckSet({ event, labels: prLabels, paths });
  // Recorded beside the selection, never used to pick jobs (#1521 E1).
  const shadowCheckSet = selectShadowCheckSet({ event, labels: prLabels, paths });
  const mode = process.env.CI_SELECTION_MODE === 'enforce' ? 'enforce' : 'shadow';
  const effectiveCheckSet = mode === 'shadow' ? 'full' : checkSet;
  // The packaging gate answers a question about published artifacts, which is
  // orthogonal to how much of the suite runs. It is forced by a push to main,
  // by merge-queue staging or a main dispatch, by the ci-packaging label, or
  // by a diff that invalidates what it proves.
  const packaging = determinePackaging({ event, ref: process.env.GITHUB_REF, labels: prLabels, paths });
  const dispatchReleaseProof = process.env.CI_DISPATCH_RELEASE_PROOF === 'true';
  const releaseProof = determineReleaseProof({ event, labels: prLabels, dispatchReleaseProof });
  const rtdbDifferential = effectiveCheckSet === 'full' && determineRtdbDifferential({ event, paths });
  const firestoreDifferential = effectiveCheckSet === 'full' && determineFirestoreDifferential({ event, paths });
  const authDifferential = effectiveCheckSet === 'full' && determineAuthDifferential({ event, paths });
  const storageDifferential = effectiveCheckSet === 'full' && determineStorageDifferential({ event, paths });
  const policyOracle = effectiveCheckSet === 'full' && determinePolicyOracle({ event, paths });
  const root = resolve(import.meta.dir, '../..');
  const appSelection: AppScenarioSelection = effectiveCheckSet === 'full'
    ? selectAppScenarios({ event, labels: prLabels, paths, body: process.env.CI_PR_BODY ?? '', scenarios: discoverScenarios(root) })
    : { kind: 'none' };
  const appScenarios = appSelection.kind !== 'none';
  // The plan step's shard planner reads this as `--apps`.
  const selectionFile = resolve(root, 'test-results/app-selection.json');
  mkdirSync(dirname(selectionFile), { recursive: true });
  writeFileSync(selectionFile, appSelectionFile(appSelection));
  const summary = JSON.stringify(
    { mode, predictedCheckSet: checkSet, checkSet: effectiveCheckSet, shadowCheckSet, packaging, releaseProof, rtdbDifferential, firestoreDifferential, authDifferential, storageDifferential, policyOracle, appScenarios, appSelection, paths },
    null,
    2,
  );
  console.log(summary);
  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    appendFileSync(output, `check-set=${effectiveCheckSet}\n`);
    appendFileSync(output, `predicted-check-set=${checkSet}\n`);
    appendFileSync(output, `shadow-check-set=${shadowCheckSet}\n`);
    appendFileSync(output, `packaging=${String(packaging)}\n`);
    appendFileSync(output, `release-proof=${String(releaseProof)}\n`);
    appendFileSync(output, `rtdb-differential=${String(rtdbDifferential)}\n`);
    appendFileSync(output, `firestore-differential=${String(firestoreDifferential)}\n`);
    appendFileSync(output, `auth-differential=${String(authDifferential)}\n`);
    appendFileSync(output, `storage-differential=${String(storageDifferential)}\n`);
    appendFileSync(output, `policy-oracle=${String(policyOracle)}\n`);
    appendFileSync(output, `app-scenarios=${String(appScenarios)}\n`);
    appendFileSync(output, `paths-json=${JSON.stringify(paths)}\n`);
  }
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) appendFileSync(stepSummary, shadowSummary({ shadowCheckSet, checkSet: effectiveCheckSet }));
}

if (import.meta.main) main();
