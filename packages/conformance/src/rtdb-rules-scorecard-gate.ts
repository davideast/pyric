#!/usr/bin/env bun
import {
  computeRtdbRulesScorecard,
  type RtdbConstructScore,
  type RtdbRulesScorecard,
} from './rtdb-rules-scorecard.ts';
import {
  compareConstructScorecardBaseline,
  hasScorecardBaselineDir,
  loadScorecardBaselineDir,
  SCORECARD_ARRAY_FIELDS,
  scorecardBaselineDir,
  writeScorecardBaselineDir,
  type ScorecardBaseline,
  type ScorecardBaselineComparison,
} from './rules-scorecard-baseline.ts';

export type { ScorecardBaselineComparison };

export const RTDB_SCORECARD_BASELINE_DIR = scorecardBaselineDir('rtdb');

export type RtdbConstructFacts = Pick<
  RtdbConstructScore,
  'productionAcceptance' | 'localAcceptance' |
  'localCapability' | 'productionEvidence' |
  'classification' | 'verifiedBy' | 'verifiedByRows' | 'divergedByRows'
>;

export type RtdbScorecardBaseline = ScorecardBaseline<RtdbConstructFacts>;

const RTDB_SCALAR_FIELDS: readonly (keyof RtdbConstructFacts)[] = [
  'productionAcceptance',
  'localAcceptance',
  'localCapability',
  'productionEvidence',
  'classification',
];

export function rtdbScorecardBaseline(
  scorecard: RtdbRulesScorecard,
): RtdbScorecardBaseline {
  return {
    schema: 'pyric.conformance.rtdb-rules-scorecard-baseline.v2',
    generatedNote:
      'Exact Realtime Database Rules conformance ratchet. Update only with reviewed evidence or implementation changes.',
    universe: scorecard.universe,
    constructs: Object.fromEntries(
      scorecard.constructs.map((construct) => [construct.id, {
        productionAcceptance: construct.productionAcceptance,
        localAcceptance: construct.localAcceptance,
        localCapability: construct.localCapability,
        productionEvidence: construct.productionEvidence,
        classification: construct.classification,
        verifiedBy: construct.verifiedBy,
        verifiedByRows: construct.verifiedByRows,
        divergedByRows: construct.divergedByRows,
      }]),
    ),
  };
}

export function compareRtdbScorecardBaseline(
  baseline: RtdbScorecardBaseline,
  current: RtdbRulesScorecard,
): ScorecardBaselineComparison {
  return compareConstructScorecardBaseline(
    baseline,
    current,
    RTDB_SCALAR_FIELDS,
    SCORECARD_ARRAY_FIELDS,
  );
}

async function main(): Promise<void> {
  const scorecard = await computeRtdbRulesScorecard();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(scorecard, null, 2));
    return;
  }
  if (process.argv.includes('--update')) {
    const result = writeScorecardBaselineDir(
      RTDB_SCORECARD_BASELINE_DIR,
      rtdbScorecardBaseline(scorecard),
    );
    console.log(
      `Updated RTDB Rules scorecard baseline: ${scorecard.score.numerator}/${scorecard.score.denominator} ` +
      `(${scorecard.score.percent}%), universe ${scorecard.universe.hash} ` +
      `(${result.written} construct file(s) written, ${result.deleted} deleted)`,
    );
    return;
  }
  if (!hasScorecardBaselineDir(RTDB_SCORECARD_BASELINE_DIR)) {
    console.error('RTDB Rules scorecard baseline is missing; run compat:rules-score -- --update after review.');
    process.exitCode = 1;
    return;
  }
  const baseline = loadScorecardBaselineDir<RtdbConstructFacts>(RTDB_SCORECARD_BASELINE_DIR);
  const comparison = compareRtdbScorecardBaseline(baseline, scorecard);
  const changes = [
    ...comparison.universeChanges,
    ...comparison.factChanges,
    ...comparison.aggregateChanges,
  ];
  console.log(
    `RTDB Rules conformance:      ${scorecard.score.numerator}/${scorecard.score.denominator} ` +
    `(${scorecard.score.percent}%) — ${scorecard.counts.diverged} diverged, ` +
    `${scorecard.counts.unknown} unknown, ${scorecard.counts['acceptance-mismatch']} acceptance-mismatch, ` +
    `${scorecard.counts['local-unsupported']} local-unsupported, ${scorecard.counts['local-error']} local-error, ` +
    `${scorecard.counts.unprobeable} unprobeable.`,
  );
  if (changes.length === 0) {
    console.log('✓ Score, denominator, and per-construct facts match the committed baseline.');
    return;
  }
  console.error(`✗ RTDB Rules scorecard changed in ${changes.length} way(s):`);
  for (const change of changes) console.error(`  - ${change}`);
  process.exitCode = 1;
}

if (import.meta.main) await main();
