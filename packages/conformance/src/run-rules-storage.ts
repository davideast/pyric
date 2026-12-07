#!/usr/bin/env bun
/**
 * Storage rules oracle capture runner.
 *
 * Sibling of run-rules.ts for the `service firebase.storage` surface. Reads the
 * conformance corpus (rules-corpus/storage/) and, when
 * credentialed, replays each scenario against the PRODUCTION Rules Test API via
 * `TestStorageRulesHandler` (the SAME `projects.test` endpoint the Firestore
 * runner uses -- live-confirmed to accept Storage rulesets). One observation
 * JSON is written per scenario into
 * `observations/storage/rules-storage-<scenario.id>.json`. Production is the
 * source of truth: the captured `behavior` is a verdict table keyed by case
 * description (ALLOW / DENY), which the in-process replay suite then checks the
 * storage evaluator against.
 *
 * CREDENTIAL CONTRACT (identical to the Firestore runner / parity harness):
 *   packages/pyric/test/rules/parity/credential.ts selects the credential:
 *   GOOGLE_APPLICATION_CREDENTIALS, then a firebase-tools login, then the
 *   gcloud ADC file. PARITY_PROJECT_ID names the project the rules are tested
 *   against.
 *
 * RUNNABLE-BUT-INERT WITHOUT CREDENTIALS:
 *   With no credential, this runner makes NO network calls. It prints exactly
 *   what it WOULD capture (every scenario, its case count, and the observation
 *   file path each scenario lands in), then exits 0.
 *   PARITY_REQUIRE_CREDENTIAL=1 makes a missing credential exit 1 instead.
 *
 * Usage:
 *   # inert preview (no credential):
 *   bun run packages/conformance/src/run-rules-storage.ts
 *   # real capture (credentialed):
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/credentials.json \
 *     bun run packages/conformance/src/run-rules-storage.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasParityCredential, NO_CREDENTIAL_MESSAGE } from '../../../packages/pyric/test/rules/parity/credential.ts';
import type { ProjectScope } from '../../../packages/pyric/src/project-scope.ts';
import { fileURLToPath } from 'node:url';
import type { TestFirestoreRulesResult, TestResult } from '../../rules/src/test/spec.ts';
import type { OracleTier } from '../observations/load.ts';
import {
  ALL_RULES_STORAGE_SCENARIOS,
  RULES_STORAGE_OBSERVATION_PREFIX,
  storageObservationName,
  type StorageScenario,
} from '../rules-corpus/storage/index.ts';
import {
  readObservationLinkage,
  shouldIncludeProbeInUnfilteredRun,
} from './observation-linkage.ts';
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
import { storageRulesTestInputDigest, type StorageScenarioInputDigest } from './storage-rules-input-digest.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
// rules-storage-* observations belong to the native 'storage-rules' surface.
const OBS_DIR = join(HERE, '..', 'observations', 'storage-rules');

interface Observation {
  name: string;
  matrixRow: string;
  rowIds: string[];
  description: string;
  observedAt: string;
  oracleTier: OracleTier;
  fbSdkVersion: string;
  projectId: string;
  inputDigest: StorageScenarioInputDigest;
  behavior: Record<string, unknown>;
  diagnostics?: Record<string, { notes?: string[]; api?: unknown }>;
}

/** Absolute path an observation for `scenario` writes to. */
function observationPath(scenario: StorageScenario): string {
  return join(OBS_DIR, `${storageObservationName(scenario)}.json`);
}

/** Build the verdict table (case description -> prod decision) for a scenario. */
function verdictTable(
  scenario: StorageScenario,
  res: TestFirestoreRulesResult,
): Record<string, 'ALLOW' | 'DENY' | 'UNSUPPORTED'> {
  if (!res.success) {
    throw new Error(
      `Production Rules Test API failed for scenario "${scenario.id}": ` +
        `${res.error.code} ${res.error.message}`,
    );
  }
  const table: Record<string, 'ALLOW' | 'DENY' | 'UNSUPPORTED'> = {};
  res.data.results.forEach((r, i) => {
    table[scenario.cases[i].description] = r.decision;
  });
  return table;
}

/** Keep hosted diagnostics next to advanced probe verdicts. Empty entries are
 * omitted so ordinary observations stay compact. */
export function diagnosticTable(
  results: TestResult[],
): Record<string, { notes?: string[]; api?: TestResult['api'] }> {
  const table: Record<string, { notes?: string[]; api?: TestResult['api'] }> = {};
  for (const result of results) {
    const entry: { notes?: string[]; api?: TestResult['api'] } = {};
    if (result.notes.length > 0) {
      entry.notes = result.notes;
    }
    if (result.api) {
      entry.api = result.api;
    }
    if (Object.keys(entry).length > 0) table[result.description] = entry;
  }
  return table;
}

export function selectStorageScenarios(
  args: string[],
  scenarios: StorageScenario[] = ALL_RULES_STORAGE_SCENARIOS,
  resolveObservationPath: (scenario: StorageScenario) => string = observationPath,
): StorageScenario[] {
  const cleaned = stripCaptureFlags(args);
  const requested: string[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const arg = cleaned[i];
    if (!arg) continue;
    if (arg === '--scenario') {
      const id = cleaned[i + 1];
      if (!id || id.startsWith('--')) throw new Error('--scenario requires a scenario id');
      requested.push(id);
      i += 1;
    } else if (arg.startsWith('--scenario=')) {
      const id = arg.slice('--scenario='.length);
      if (!id) throw new Error('--scenario requires a scenario id');
      requested.push(id);
    }
  }
  if (requested.length === 0) {
    if (args.includes('--write')) {
      return scenarios.filter((scenario) =>
        shouldIncludeProbeInUnfilteredRun(scenario, resolveObservationPath(scenario)),
      );
    }
    return scenarios;
  }

  const byId = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  return requested.map((id) => {
    const scenario = byId.get(id);
    if (!scenario) {
      throw new Error(
        `Unknown Storage rules scenario '${id}'. Available: ${scenarios.map((item) => item.id).join(', ')}`,
      );
    }
    return scenario;
  });
}

function printInertPlan(scenarios: StorageScenario[]): void {
  console.log('[oracle:rules-storage] No Rules Test API credential: INERT preview, no network calls.\n');
  console.log(`  ${NO_CREDENTIAL_MESSAGE}\n`);
  console.log(`  Observation output directory: ${OBS_DIR}`);
  console.log(`  Observation filename prefix:  ${RULES_STORAGE_OBSERVATION_PREFIX}\n`);
  console.log(`  Would capture ${scenarios.length} scenario(s):`);
  let totalCases = 0;
  for (const scenario of scenarios) {
    totalCases += scenario.cases.length;
    console.log(
      `    - ${scenario.id.padEnd(28)} [${scenario.fm.padEnd(13)}] ` +
        `${String(scenario.cases.length).padStart(2)} cases -> ${storageObservationName(scenario)}.json`,
    );
  }
  console.log(`\n  Total: ${scenarios.length} scenarios, ${totalCases} cases.`);
  console.log(`\n  ${formatInertPreviewFooter('packages/conformance/src/run-rules-storage.ts', '[--scenario <id>]')}`);
}

export async function captureStorageCompileCheckScenario(
  scenario: StorageScenario,
  scope: ProjectScope,
  fetchImpl: typeof fetch = fetch,
): Promise<CompileCheckCaptureResult> {
  const { buildStorageApiTestCase } = await import('../../rules/src/test/spec.ts');
  const apiTestCases = scenario.cases.map((tc) => buildStorageApiTestCase(tc));
  return captureRulesTestApiCompileCheck({
    scenarioId: scenario.id,
    sourceFileName: 'storage.rules',
    rules: scenario.rules,
    cases: scenario.cases,
    apiTestCases,
    scope,
    fetchImpl,
  });
}

async function capture(scenarios: StorageScenario[]): Promise<void> {
  // Heavy imports (firebase-admin credential + handler) deferred to the
  // credentialed path so the inert preview stays dependency-light.
  const { parityScope } = await import(
    '../../../packages/pyric/test/rules/parity/harness.ts'
  );
  const { TestStorageRulesHandler } = await import(
    '../../../packages/pyric/src/rules/test/handler.ts'
  );
  const scope = parityScope();
  const fbSdkVersion = resolvedFirebaseVersion();
  const handler = new TestStorageRulesHandler();
  mkdirSync(OBS_DIR, { recursive: true });

  console.log(`[oracle:rules-storage] capturing ${scenarios.length} scenario(s) against project "${scope.projectId}"`);
  console.log(`[oracle:rules-storage] firebase ${fbSdkVersion}\n`);

  for (const scenario of scenarios) {
    let behavior: Record<string, unknown>;
    let diagnostics: Record<string, { notes?: string[]; api?: unknown }>;
    if (scenario.allowCompileError) {
      const compileOut = await captureStorageCompileCheckScenario(scenario, scope);
      behavior = compileOut.behavior;
      diagnostics = compileOut.diagnostics;
    } else {
      const res = await handler.execute(scope, scenario.rules, scenario.cases);
      if (!res.success) {
        throw new Error(
          `Production Rules Test API failed for scenario "${scenario.id}": ` +
            `${res.error.code} ${res.error.message}`,
        );
      }
      behavior = verdictTable(scenario, res);
      diagnostics = diagnosticTable(res.data.results);
    }
    const linkage = readObservationLinkage(observationPath(scenario));
    const obs: Observation = {
      name: storageObservationName(scenario),
      matrixRow: linkage.matrixRow,
      rowIds: linkage.rowIds,
      description: `Storage Rules Test API verdicts for corpus scenario "${scenario.id}" (${scenario.fm}). ${scenario.rationale}`,
      observedAt: new Date().toISOString(),
      oracleTier: 'live-firebase-backend',
      fbSdkVersion,
      projectId: scope.projectId,
      inputDigest: storageRulesTestInputDigest(scenario.rules, scenario.cases),
      behavior,
    };
    if (Object.keys(diagnostics).length > 0) {
      obs.diagnostics = diagnostics;
    }
    const path = observationPath(scenario);
    writeFileSync(path, JSON.stringify(obs, null, 2) + '\n');
    const allows = Object.values(behavior).filter((v) => v === 'ALLOW').length;
    const denies = Object.values(behavior).filter((v) => v === 'DENY').length;
    console.log(
      `  [ok] ${scenario.id.padEnd(28)} allow=${allows} deny=${denies} -> ${storageObservationName(scenario)}.json`,
    );
  }

  console.log('\n[oracle:rules-storage] capture complete.');
  console.log('[oracle:rules-storage] NEXT: reconcile the stale storage matrix rows (#96/#104)');
  console.log('               against the captured truth, wire each observation into the');
  console.log('               compat registry (a matrix row citing it, or an');
  console.log('               observationExceptions entry), then run `bun run compat:validate`.');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const scenarios = selectStorageScenarios(args);
  requireCaptureMode({
    label: 'oracle:rules-storage',
    scriptPath: 'packages/conformance/src/run-rules-storage.ts',
    argv: args,
    preview: () => printInertPlan(scenarios),
    missingCredentials: () => {
      if (hasParityCredential()) return null;
      return NO_CREDENTIAL_MESSAGE;
    },
  });
  await capture(scenarios);
}
