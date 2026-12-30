#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
import type { PrCheckSet } from './check-set.ts';

interface RequiredInput {
  checkSet: PrCheckSet;
  requirePackaging: boolean;
  /** The plan selected the packaging gate (`packaging == 'true'`). */
  requirePackagingGate?: boolean;
  /** Diff-selected pull requests also run the install matrix alongside packaging. */
  requireInstallMatrix?: boolean;
  /** The plan selected the RTDB differential gate. */
  requireRtdbDifferential?: boolean;
  /** The plan selected the Firestore differential gate. */
  requireFirestoreDifferential?: boolean;
  /** The plan selected the Auth differential gate. */
  requireAuthDifferential?: boolean;
  /** The plan selected the Storage differential gate. */
  requireStorageDifferential?: boolean;
  /** The plan selected the policy oracle gate. */
  requirePolicyOracle?: boolean;
  /** The plan selected the app scenarios. */
  requireAppScenarios?: boolean;
  /** The run is a pull request, so the test and CI job removal guard ran.
   *  It is required whatever the check set, docs-only included. */
  requireDeletionGuard?: boolean;
  /** The run is a pull request, so the generic privacy and line-limit gate ran.
   *  Required whatever the check set, docs-only and release-only included. */
  requirePrivacyGeneric?: boolean;
  results: Record<string, string | undefined>;
}

const CHECK_SET_JOBS: Record<PrCheckSet, readonly string[]> = {
  full: ['build-packages', 'build-and-test', 'library-tests', 'conformance-suite', 'browser-conformance', 'conformance-gates', 'native-conformance'],
  'release-only': ['release-contract'],
  'docs-only': ['docs-tests'],
};

const PACK_JOB = 'pack-packages';

export function requiredFailures(input: RequiredInput): string[] {
  const required: string[] = [...CHECK_SET_JOBS[input.checkSet]];
  const fullCheckSet = input.checkSet === 'full';
  if (input.requirePackaging) {
    required.push('packaging', 'install-matrix', 'standalone', 'release-contract');
  } else if (fullCheckSet && input.requirePackagingGate) {
    required.push('packaging');
    if (input.requireInstallMatrix) required.push('install-matrix');
  }
  if (input.requireRtdbDifferential) required.push('rtdb-differential');
  if (input.requireFirestoreDifferential) required.push('firestore-differential');
  if (input.requireAuthDifferential) required.push('auth-differential');
  if (input.requireStorageDifferential) required.push('storage-differential');
  if (input.requirePolicyOracle) required.push('policy-oracle');
  // The Node 24.16 stop job runs with the app scenarios, on the same tarballs.
  if (input.requireAppScenarios) required.push('app-scenarios', 'node-24-stop');
  if (input.requireDeletionGuard) required.push('deletion-guard');
  if (input.requirePrivacyGeneric) required.push('privacy-generic');
  // The app scenarios and the packaging gate test the tarballs the one pack
  // job made, so either one requires that pack to have succeeded.
  const needsPackedTarballs = input.requirePackaging
    || (fullCheckSet && Boolean(input.requirePackagingGate))
    || Boolean(input.requireAppScenarios);
  if (needsPackedTarballs) required.push(PACK_JOB);
  const uniqueRequired = [...new Set(required)];
  return uniqueRequired.flatMap((job) => {
    if (input.results[job] === 'success') return [];
    return [`${job}: ${input.results[job] ?? 'missing'}`];
  });
}

function main(): void {
  const checkSet = process.env.CI_CHECK_SET as PrCheckSet;
  if (!(checkSet in CHECK_SET_JOBS)) throw new Error(`Unknown CI_CHECK_SET: ${checkSet}`);
  const needs = JSON.parse(process.env.CI_NEEDS_JSON ?? '{}') as Record<string, { result?: string }>;
  const results = Object.fromEntries(Object.entries(needs).map(([job, value]) => [job, value.result]));
  const failures = requiredFailures({
    checkSet,
    requirePackaging: process.env.CI_REQUIRE_PACKAGING === 'true',
    requirePackagingGate: process.env.CI_REQUIRE_PACKAGING_GATE === 'true',
    requireInstallMatrix: process.env.CI_REQUIRE_INSTALL_MATRIX === 'true',
    requireRtdbDifferential: process.env.CI_REQUIRE_RTDB_DIFFERENTIAL === 'true',
    requireFirestoreDifferential: process.env.CI_REQUIRE_FIRESTORE_DIFFERENTIAL === 'true',
    requireAuthDifferential: process.env.CI_REQUIRE_AUTH_DIFFERENTIAL === 'true',
    requireStorageDifferential: process.env.CI_REQUIRE_STORAGE_DIFFERENTIAL === 'true',
    requirePolicyOracle: process.env.CI_REQUIRE_POLICY_ORACLE === 'true',
    requireAppScenarios: process.env.CI_REQUIRE_APP_SCENARIOS === 'true',
    requireDeletionGuard: process.env.CI_REQUIRE_DELETION_GUARD === 'true',
    requirePrivacyGeneric: process.env.CI_REQUIRE_PRIVACY_GENERIC === 'true',
    results,
  });
  const report = [
    `## Required CI: ${failures.length === 0 ? 'PASS' : 'FAIL'}`,
    '',
    `Check set: \`${checkSet}\``,
    '',
    ...Object.entries(results).map(([job, result]) => `- ${job}: ${result ?? 'missing'}`),
    ...(failures.length ? ['', 'Required failures:', ...failures.map((failure) => `- ${failure}`)] : []),
    '',
  ].join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  if (failures.length) process.exit(1);
}

if (import.meta.main) main();
