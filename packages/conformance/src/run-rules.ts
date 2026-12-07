#!/usr/bin/env bun
/**
 * Firestore rules oracle capture runner.
 *
 * Reads the conformance corpus (rules-corpus/firestore/) and,
 * when credentialed, replays each scenario against the PRODUCTION Firestore Rules
 * Test API via the same `TestFirestoreRulesHandler` the live parity harness
 * uses. One observation JSON is written per scenario into
 * `observations/firestore-rules/rules-firestore-<scenario.id>.json`, using the
 * standard Observation envelope. Production is the source of truth: the
 * captured `behavior` is a verdict table keyed by case description
 * (ALLOW / DENY), which the in-process replay suite then checks the sandbox
 * simulator against.
 *
 * CREDENTIAL CONTRACT (identical to the parity harness):
 *   packages/pyric/test/rules/parity/credential.ts selects the credential:
 *   GOOGLE_APPLICATION_CREDENTIALS, then a firebase-tools login, then the
 *   gcloud ADC file. PARITY_PROJECT_ID names the project the rules are tested
 *   against. CI authenticates through Workload Identity Federation as a
 *   service account holding only `firebaserules.rulesets.test`.
 *
 * RUNNABLE-BUT-INERT WITHOUT CREDENTIALS:
 *   With no credential, this runner makes NO network calls. It prints exactly
 *   what it WOULD capture (every scenario, its case count, and the observation
 *   file path each scenario lands in), then exits 0.
 *   PARITY_REQUIRE_CREDENTIAL=1 makes a missing credential exit 1 instead.
 *
 * Usage:
 *   # inert preview (no credential):
 *   bun run packages/conformance/src/run-rules.ts
 *   # real capture (credentialed):
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/credentials.json \
 *     bun run packages/conformance/src/run-rules.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasParityCredential, NO_CREDENTIAL_MESSAGE } from '../../../packages/pyric/test/rules/parity/credential.ts';
import type { ProjectScope } from '../../../packages/pyric/src/project-scope.ts';
import { fileURLToPath } from 'node:url';
import type { TestFirestoreRulesResult, TestResult } from '../../rules/src/test/spec.ts';
import type { OracleTier } from '../observations/load.ts';
import {
  ALL_RULES_FIRESTORE_SCENARIOS,
  RULES_FIRESTORE_OBSERVATION_PREFIX,
  observationName,
  type Scenario,
} from '../rules-corpus/firestore/index.ts';
import {
  firestoreScenarioInputDigest,
  type FirestoreScenarioInputDigest,
} from './firestore-rules-input-digest.ts';
import { resolvedFirebaseVersion } from './package-version.ts';
import {
  captureRulesTestApiCompileCheck,
  type CompileCheckCaptureResult,
} from './rules-compile-check.ts';
import {
  formatInertPreviewFooter,
  requireCaptureMode,
  stripCaptureFlags,
} from './capture-mode-guard.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
// rules-firestore-* observations belong to the native 'firestore-rules' surface.
const OBS_DIR = join(HERE, '..', 'observations', 'firestore-rules');

/** The Rules Test API is a REST surface with no client SDK, but the envelope
 *  carries `fbSdkVersion` for consistency with the rest of the oracle and to
 *  keep the version guard green once captures land. */

interface Observation {
  name: string;
  /** Display prose only; machines read rowIds. Empty until matrix rows land. */
  matrixRow: string;
  /** Structured registry links. Empty here -- the capture phase wires these
   *  (a matrix row citing the observation, or an observationExceptions entry).
   *  Until then `compat:validate` will flag a freshly captured file, which is
   *  the signal to wire it. */
  rowIds: string[];
  description: string;
  observedAt: string;
  oracleTier: OracleTier;
  fbSdkVersion: string;
  projectId: string;
  behavior: Record<string, unknown>;
  inputDigest: FirestoreScenarioInputDigest;
  /** Production diagnostics keyed by case description. Kept separately from
   * the verdict table so oracle replay stays stable while held/error cases
   * retain evidence of the observable boundary that produced a DENY. */
  diagnostics?: Record<string, { notes: string[]; api?: unknown }>;
}

export function existingLinkage(path: string): Pick<Observation, 'matrixRow' | 'rowIds'> {
  if (!existsSync(path)) return { matrixRow: '', rowIds: [] };
  const existing = JSON.parse(readFileSync(path, 'utf8')) as Partial<Observation>;
  return {
    matrixRow: typeof existing.matrixRow === 'string' ? existing.matrixRow : '',
    rowIds: Array.isArray(existing.rowIds)
      ? existing.rowIds.filter((rowId): rowId is string => typeof rowId === 'string')
      : [],
  };
}

/** Absolute path an observation for `scenario` writes to. */
function observationPath(scenario: Scenario): string {
  return join(OBS_DIR, `${observationName(scenario)}.json`);
}

/** Diagnostics keys only `run-firestore-real.ts` writes. An observation that
 *  carries one was captured against a real database, because the Rules Test
 *  API cannot evaluate the scenario. Overwriting it here would replace the
 *  production fact with the Test API's limitation and report false drift. */
const REAL_DATABASE_DIAGNOSTICS = ['productionDatabase', 'hostedTestApiLimitation'];

export function isRealDatabaseObservation(path: string): boolean {
  if (!existsSync(path)) return false;
  const existing = JSON.parse(readFileSync(path, 'utf8')) as Partial<Observation>;
  const diagnostics = existing.diagnostics;
  if (!diagnostics || typeof diagnostics !== 'object') return false;
  return REAL_DATABASE_DIAGNOSTICS.some((key) => key in diagnostics);
}

/** Scenarios `run-firestore-real.ts` captures: the Rules Test API reports
 *  "Function not found: getAfter" for them, so only a real database can
 *  answer, and this rig must not overwrite the file. */
const REAL_DATABASE_SCENARIO_IDS: ReadonlySet<string> = new Set(['atomic-batch-sibling-merge']);

function isOwnedByRealDatabaseRig(scenario: Scenario): boolean {
  return scenario.realDatabaseOnly === true
    || REAL_DATABASE_SCENARIO_IDS.has(scenario.id)
    || isRealDatabaseObservation(observationPath(scenario));
}

export function partitionByOwner(
  scenarios: Scenario[],
  ownedElsewhere: (scenario: Scenario) => boolean = isOwnedByRealDatabaseRig,
): { capture: Scenario[]; owned: Scenario[] } {
  const owned = scenarios.filter(ownedElsewhere);
  const capture = scenarios.filter((scenario) => !owned.includes(scenario));
  return { capture, owned };
}

export function ownedSkipLine(scenario: Scenario): string {
  return `${scenario.id}: owned by run-firestore-real.ts, not captured here`;
}

function printOwned(owned: Scenario[]): void {
  if (owned.length === 0) return;
  console.log(`  Leaving ${owned.length} real-database scenario(s) alone:`);
  for (const scenario of owned) console.log(`    - ${ownedSkipLine(scenario)}`);
  console.log('');
}

export function selectFirestoreScenarios(args: string[]): Scenario[] {
  const cleaned = stripCaptureFlags(args);
  if (cleaned.filter((arg) => arg === '--scenario').length > 1) {
    throw new Error('only one --scenario selector is allowed');
  }
  const selectorIndex = cleaned.indexOf('--scenario');
  if (selectorIndex === -1) return ALL_RULES_FIRESTORE_SCENARIOS;
  const id = cleaned[selectorIndex + 1];
  if (!id) throw new Error('--scenario requires an id');
  const selected = ALL_RULES_FIRESTORE_SCENARIOS.filter(
    (scenario) => scenario.id === id,
  );
  if (selected.length === 0) {
    throw new Error(`unknown Firestore scenario: ${id}`);
  }
  return selected;
}

/** Build the verdict table (case description -> prod decision) for a scenario. */
type SuccessfulRulesResult = Extract<TestFirestoreRulesResult, { success: true }>;

function assertSuccessfulRulesResult(
  scenario: Scenario,
  res: TestFirestoreRulesResult,
): asserts res is SuccessfulRulesResult {
  if (!res.success) {
    throw new Error(
      `Production Rules Test API failed for scenario "${scenario.id}": ` +
        `${res.error.code} ${res.error.message}`,
    );
  }
}

function verdictTable(
  scenario: Scenario,
  res: SuccessfulRulesResult,
): Record<string, 'ALLOW' | 'DENY' | 'UNSUPPORTED'> {
  const table: Record<string, 'ALLOW' | 'DENY' | 'UNSUPPORTED'> = {};
  res.data.results.forEach((r, i) => {
    table[scenario.cases[i].description] = r.decision;
  });
  return table;
}

export function diagnosticTable(
  results: readonly TestResult[],
): Record<string, { notes: string[]; api?: unknown }> {
  return Object.fromEntries(
    results
      .filter((result) => result.notes.length > 0)
      .map((result) => [result.description, {
        notes: [...result.notes],
        ...(result.api !== undefined ? { api: result.api } : {}),
      }]),
  );
}

/**
 * Captures a scenario marked `allowCompileError: true` directly against
 * `projects.test`, preserving verbatim compile issues (`severity`, `line`,
 * `column`, `description`) or HTTP 400 `INVALID_ARGUMENT` JSON rejections
 * instead of throwing.
 */
export async function captureCompileCheckScenario(
  scenario: Scenario,
  scope: ProjectScope,
  fetchImpl: typeof fetch = fetch,
): Promise<CompileCheckCaptureResult> {
  const { buildApiTestCase } = await import('../../rules/src/test/spec.ts');
  const apiTestCases = scenario.cases.map((tc) => buildApiTestCase(tc));
  return captureRulesTestApiCompileCheck({
    scenarioId: scenario.id,
    sourceFileName: 'firestore.rules',
    rules: scenario.rules,
    cases: scenario.cases,
    apiTestCases,
    scope,
    fetchImpl,
  });
}

function printInertPlan(scenarios: Scenario[]): void {
  console.log('[oracle:rules] No Rules Test API credential: INERT preview, no network calls.\n');
  console.log(`  ${NO_CREDENTIAL_MESSAGE}\n`);
  console.log(`  Observation output directory: ${OBS_DIR}`);
  console.log(`  Observation filename prefix:  ${RULES_FIRESTORE_OBSERVATION_PREFIX}\n`);
  console.log(`  Would capture ${scenarios.length} scenario(s):`);
  let totalCases = 0;
  for (const scenario of scenarios) {
    totalCases += scenario.cases.length;
    console.log(
      `    - ${scenario.id.padEnd(42)} [${scenario.fm.padEnd(9)}] ` +
        `${String(scenario.cases.length).padStart(2)} cases -> ${observationName(scenario)}.json`,
    );
  }
  console.log(`\n  Total: ${scenarios.length} scenarios, ${totalCases} cases.`);
  console.log(`\n  ${formatInertPreviewFooter('packages/conformance/src/run-rules.ts', '[--scenario <id>]')}`);
}

async function capture(scenarios: Scenario[]): Promise<void> {
  // Heavy imports (parser/evaluator + firebase-admin) are deferred to the
  // credentialed path so the inert preview stays dependency-light and always
  // runnable. `parityScope` comes from the parity harness so the credential
  // contract has exactly one implementation.
  const { parityScope } = await import(
    '../../../packages/pyric/test/rules/parity/harness.ts'
  );
  const { TestFirestoreRulesHandler } = await import(
    '../../../packages/pyric/src/rules/test/handler.ts'
  );
  const scope = parityScope();
  const fbSdkVersion = resolvedFirebaseVersion();
  const handler = new TestFirestoreRulesHandler();
  mkdirSync(OBS_DIR, { recursive: true });

  console.log(`[oracle:rules] capturing ${scenarios.length} scenario(s) against project "${scope.projectId}"`);
  console.log(`[oracle:rules] firebase ${fbSdkVersion}\n`);

  for (const scenario of scenarios) {
    let behavior: Record<string, unknown>;
    let diagnostics: Record<string, { notes: string[]; api?: unknown }>;
    if (scenario.allowCompileError) {
      const compileOut = await captureCompileCheckScenario(scenario, scope);
      behavior = compileOut.behavior;
      diagnostics = compileOut.diagnostics;
    } else {
      const res = await handler.execute(scope, scenario.rules, scenario.cases);
      assertSuccessfulRulesResult(scenario, res);
      behavior = verdictTable(scenario, res);
      diagnostics = diagnosticTable(res.data.results);
    }
    const path = observationPath(scenario);
    const linkage = existingLinkage(path);
    const obs: Observation = {
      name: observationName(scenario),
      ...linkage,
      description: `Firestore Rules Test API verdicts for corpus scenario "${scenario.id}" (${scenario.fm}). ${scenario.rationale}`,
      observedAt: new Date().toISOString(),
      oracleTier: 'live-firebase-backend',
      fbSdkVersion,
      projectId: scope.projectId,
      inputDigest: firestoreScenarioInputDigest(scenario),
      behavior,
      ...(Object.keys(diagnostics).length > 0 ? { diagnostics } : {}),
    };
    writeFileSync(path, JSON.stringify(obs, null, 2) + '\n');
    const allows = Object.values(behavior).filter((v) => v === 'ALLOW').length;
    const denies = Object.values(behavior).filter((v) => v === 'DENY').length;
    console.log(
      `  [ok] ${scenario.id.padEnd(42)} allow=${allows} deny=${denies} -> ${observationName(scenario)}.json`,
    );
  }

  console.log('\n[oracle:rules] capture complete.');
  console.log('[oracle:rules] NEXT: wire each new observation into the compat registry');
  console.log('               (a matrix row citing it, or an observationExceptions entry),');
  console.log('               then run `bun run compat:validate`.');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const { capture: scenarios, owned } = partitionByOwner(
    selectFirestoreScenarios(args),
  );
  requireCaptureMode({
    label: 'oracle:rules',
    scriptPath: 'packages/conformance/src/run-rules.ts',
    argv: args,
    preview: () => {
      printInertPlan(scenarios);
      printOwned(owned);
    },
    missingCredentials: () => {
      if (hasParityCredential()) return null;
      return NO_CREDENTIAL_MESSAGE;
    },
  });
  printOwned(owned);
  await capture(scenarios);
}
