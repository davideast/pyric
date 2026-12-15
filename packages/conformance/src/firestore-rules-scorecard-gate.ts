#!/usr/bin/env bun
/**
 * Exact baseline gate for the Firestore Rules scorecard.
 *
 * Unlike a threshold gate, this requires every score movement to update a
 * reviewable committed baseline. The baseline carries the full ordered
 * universe and per-construct facts, so denominator changes and reclassification
 * cannot hide behind a rounded percentage.
 */
import {
  computeFirestoreRulesScorecard,
  type FirestoreRulesScorecard,
} from './firestore-rules-scorecard.ts';
import {
  compareConstructScorecardBaseline,
  extractProbeConstructFacts,
  hasScorecardBaselineDir,
  loadScorecardBaselineDir,
  PROBE_SCORECARD_SCALAR_FIELDS,
  SCORECARD_ARRAY_FIELDS,
  scorecardBaselineDir,
  writeScorecardBaselineDir,
  type ProbeConstructFacts,
  type ScorecardBaseline,
  type ScorecardBaselineComparison,
} from './rules-scorecard-baseline.ts';

export type { ScorecardBaselineComparison };

export const FIRESTORE_SCORECARD_BASELINE_DIR = scorecardBaselineDir('firestore');

export type FirestoreConstructFacts = ProbeConstructFacts;
export type FirestoreScorecardBaseline = ScorecardBaseline<FirestoreConstructFacts>;

export function firestoreScorecardBaseline(
  scorecard: FirestoreRulesScorecard,
): FirestoreScorecardBaseline {
  return {
    schema: 'pyric.conformance.firestore-rules-scorecard-baseline.v2',
    generatedNote:
      'Exact Firestore Rules conformance ratchet. Update only with reviewed evidence or implementation changes. ' +
      'Every construct remains in the denominator; the ordered ids and per-axis facts make score movement auditable.',
    universe: scorecard.universe,
    constructs: Object.fromEntries(
      scorecard.constructs.map((construct) => [construct.id, extractProbeConstructFacts(construct)]),
    ),
  };
}

export function compareFirestoreScorecardBaseline(
  baseline: FirestoreScorecardBaseline,
  current: FirestoreRulesScorecard,
): ScorecardBaselineComparison {
  return compareConstructScorecardBaseline(
    baseline,
    current,
    PROBE_SCORECARD_SCALAR_FIELDS,
    SCORECARD_ARRAY_FIELDS,
  );
}

async function main(): Promise<void> {
  const scorecard = await computeFirestoreRulesScorecard();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(scorecard, null, 2));
    return;
  }
  if (process.argv.includes('--update')) {
    const result = writeScorecardBaselineDir(
      FIRESTORE_SCORECARD_BASELINE_DIR,
      firestoreScorecardBaseline(scorecard),
    );
    console.log(
      `Updated Firestore Rules scorecard baseline: ${scorecard.score.numerator}/${scorecard.score.denominator} ` +
      `(${scorecard.score.percent}%), universe ${scorecard.universe.hash} ` +
      `(${result.written} construct file(s) written, ${result.deleted} deleted)`,
    );
    return;
  }
  if (!hasScorecardBaselineDir(FIRESTORE_SCORECARD_BASELINE_DIR)) {
    console.error('Firestore Rules scorecard baseline is missing; run compat:rules-score -- --update after review.');
    process.exitCode = 1;
    return;
  }
  const baseline = loadScorecardBaselineDir<FirestoreConstructFacts>(FIRESTORE_SCORECARD_BASELINE_DIR);
  const comparison = compareFirestoreScorecardBaseline(baseline, scorecard);
  const changes = [
    ...comparison.universeChanges,
    ...comparison.factChanges,
    ...comparison.aggregateChanges,
  ];
  console.log(
    `Firestore Rules conformance: ${scorecard.score.numerator}/${scorecard.score.denominator} ` +
    `(${scorecard.score.percent}%) — ${scorecard.counts.diverged} diverged, ` +
    `${scorecard.counts.unknown} unknown, ${scorecard.counts['acceptance-mismatch']} acceptance-mismatch, ` +
    `${scorecard.counts['local-unsupported']} local-unsupported, ${scorecard.counts['local-error']} local-error, ` +
    `${scorecard.counts.unprobeable} unprobeable.`,
  );
  if (changes.length === 0) {
    console.log('✓ Score, denominator, and per-construct facts match the committed baseline.');
    return;
  }
  console.error(`✗ Firestore Rules scorecard changed in ${changes.length} way(s):`);
  for (const change of changes) console.error(`  - ${change}`);
  console.error('Review the evidence/implementation delta, then update the baseline explicitly.');
  process.exitCode = 1;
}

if (import.meta.main) await main();
