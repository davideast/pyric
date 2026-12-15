#!/usr/bin/env bun
import {
  computeStorageRulesScorecard,
  type StorageRulesScorecard,
} from './storage-rules-scorecard.ts';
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

export const STORAGE_SCORECARD_BASELINE_DIR = scorecardBaselineDir('storage');

export type StorageConstructFacts = ProbeConstructFacts;
export type StorageScorecardBaseline = ScorecardBaseline<StorageConstructFacts>;

export function storageScorecardBaseline(
  scorecard: StorageRulesScorecard,
): StorageScorecardBaseline {
  return {
    schema: 'pyric.conformance.storage-rules-scorecard-baseline.v2',
    generatedNote:
      'Exact Storage Rules conformance ratchet. Update only with reviewed evidence or implementation changes.',
    universe: scorecard.universe,
    constructs: Object.fromEntries(
      scorecard.constructs.map((construct) => [construct.id, extractProbeConstructFacts(construct)]),
    ),
  };
}

export function compareStorageScorecardBaseline(
  baseline: StorageScorecardBaseline,
  current: StorageRulesScorecard,
): ScorecardBaselineComparison {
  return compareConstructScorecardBaseline(
    baseline,
    current,
    PROBE_SCORECARD_SCALAR_FIELDS,
    SCORECARD_ARRAY_FIELDS,
  );
}

async function main(): Promise<void> {
  const scorecard = await computeStorageRulesScorecard();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(scorecard, null, 2));
    return;
  }
  if (process.argv.includes('--update')) {
    const result = writeScorecardBaselineDir(
      STORAGE_SCORECARD_BASELINE_DIR,
      storageScorecardBaseline(scorecard),
    );
    console.log(
      `Updated Storage Rules scorecard baseline: ${scorecard.score.numerator}/${scorecard.score.denominator} ` +
      `(${scorecard.score.percent}%), universe ${scorecard.universe.hash} ` +
      `(${result.written} construct file(s) written, ${result.deleted} deleted)`,
    );
    return;
  }
  if (!hasScorecardBaselineDir(STORAGE_SCORECARD_BASELINE_DIR)) {
    console.error('Storage Rules scorecard baseline is missing; run compat:rules-score -- --update after review.');
    process.exitCode = 1;
    return;
  }
  const baseline = loadScorecardBaselineDir<StorageConstructFacts>(STORAGE_SCORECARD_BASELINE_DIR);
  const comparison = compareStorageScorecardBaseline(baseline, scorecard);
  const changes = [
    ...comparison.universeChanges,
    ...comparison.factChanges,
    ...comparison.aggregateChanges,
  ];
  console.log(
    `Storage Rules conformance:   ${scorecard.score.numerator}/${scorecard.score.denominator} ` +
    `(${scorecard.score.percent}%) — ${scorecard.counts.diverged} diverged, ` +
    `${scorecard.counts.unknown} unknown, ${scorecard.counts['acceptance-mismatch']} acceptance-mismatch, ` +
    `${scorecard.counts['local-unsupported']} local-unsupported, ${scorecard.counts['local-error']} local-error, ` +
    `${scorecard.counts.unprobeable} unprobeable.`,
  );
  if (changes.length === 0) {
    console.log('✓ Score, denominator, and per-construct facts match the committed baseline.');
    return;
  }
  console.error(`✗ Storage Rules scorecard changed in ${changes.length} way(s):`);
  for (const change of changes) console.error(`  - ${change}`);
  process.exitCode = 1;
}

if (import.meta.main) await main();
