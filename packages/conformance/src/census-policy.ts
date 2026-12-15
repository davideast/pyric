import type { IntegrationTriggerScore } from './integration-trigger-census.ts';
import type { SurfaceCensus } from './surface-census.ts';

export interface IntegrationTriggerBaselineEntry {
  upstream: string;
  integrated: string[];
  deferred: string[];
  denominator: number;
}

export interface CensusGapBaseline {
  runtime: Record<string, string[]>;
  types: Record<string, string[]>;
  integrationTriggers?: Record<string, IntegrationTriggerBaselineEntry>;
}

export function censusGapProblems(
  census: readonly Pick<SurfaceCensus, 'surface' | 'runtime' | 'types'>[],
  baseline: CensusGapBaseline,
): string[] {
  const problems: string[] = [];
  for (const entry of census) {
    for (const axis of ['runtime', 'types'] as const) {
      // Runtime gaps must always be reviewed into a disposition. Type breadth
      // predates this contract and remains a no-regression ratchet until the
      // type-surface classification project gives it an equivalent schema.
      const accepted = new Set(axis === 'types' ? baseline[axis][entry.surface] ?? [] : []);
      const introduced = entry[axis].unmapped.filter((symbol) => !accepted.has(symbol));
      if (introduced.length > 0) problems.push(`${entry.surface} ${axis}: ${introduced.join(', ')}`);
    }
  }
  return problems;
}

export interface CensusIntegrityOptions {
  /**
   * Under unlocked SDK drift (`PYRIC_SDK_DRIFT=1`), upstream may remove a
   * previously dispositioned or reviewed-private symbol (for example an
   * `@internal` helper dropped in a newer minor release) before the repo
   * lockfile moves. Redundant dispositions remain fatal.
   */
  allowRemovedUpstreamInDrift?: boolean;
}

export function censusIntegrityProblems(
  census: readonly Pick<SurfaceCensus, 'surface' | 'runtime'>[],
  options: CensusIntegrityOptions = {},
): string[] {
  const allowRemoved = options.allowRemovedUpstreamInDrift === true;
  const problems: string[] = [];
  for (const entry of census) {
    if (!allowRemoved && entry.runtime.staleDispositions.length > 0) {
      problems.push(`${entry.surface} runtime: stale dispositions: ${entry.runtime.staleDispositions.join(', ')}`);
    }
    if (entry.runtime.redundantDispositions.length > 0) {
      problems.push(`${entry.surface} runtime: redundant dispositions: ${entry.runtime.redundantDispositions.join(', ')}`);
    }
    if (!allowRemoved && entry.runtime.stalePrivateUpstream.length > 0) {
      problems.push(`${entry.surface} runtime: stale private classifications: ${entry.runtime.stalePrivateUpstream.join(', ')}`);
    }
  }
  return problems;
}

export function integrationTriggerProblems(
  triggers: readonly Pick<
    IntegrationTriggerScore,
    | 'surface'
    | 'upstream'
    | 'integrated'
    | 'deferred'
    | 'unmapped'
    | 'staleNonTriggerExports'
    | 'staleDeferred'
    | 'redundantDeferred'
    | 'denominator'
  >[],
  baseline: Pick<CensusGapBaseline, 'integrationTriggers'>,
  options: CensusIntegrityOptions = {},
): string[] {
  const allowRemoved = options.allowRemovedUpstreamInDrift === true;
  const problems: string[] = [];
  const expectedBySurface = baseline.integrationTriggers ?? {};
  const seen = new Set<string>();

  for (const entry of triggers) {
    seen.add(entry.surface);
    if (entry.unmapped.length > 0) {
      problems.push(`${entry.surface} triggers: ${entry.unmapped.join(', ')}`);
    }
    if (!allowRemoved && entry.staleNonTriggerExports.length > 0) {
      problems.push(
        `${entry.surface} triggers: stale non-trigger classifications: ${entry.staleNonTriggerExports.join(', ')}`,
      );
    }
    if (!allowRemoved && entry.staleDeferred.length > 0) {
      problems.push(
        `${entry.surface} triggers: stale deferred triggers: ${entry.staleDeferred.join(', ')}`,
      );
    }
    if (entry.redundantDeferred.length > 0) {
      problems.push(
        `${entry.surface} triggers: redundant deferred triggers: ${entry.redundantDeferred.join(', ')}`,
      );
    }
    const expected = expectedBySurface[entry.surface];
    if (!expected) {
      problems.push(`${entry.surface} triggers: missing from census-baseline.json`);
      continue;
    }
    if (expected.upstream !== entry.upstream) {
      problems.push(`${entry.surface} triggers: upstream ${expected.upstream} -> ${entry.upstream}`);
    }
    if (!allowRemoved && expected.denominator !== entry.denominator) {
      problems.push(
        `${entry.surface} triggers: denominator ${expected.denominator} -> ${entry.denominator}`,
      );
    }
    if (!allowRemoved && JSON.stringify(expected.integrated) !== JSON.stringify(entry.integrated)) {
      problems.push(
        `${entry.surface} triggers: integrated changed (${expected.integrated.join(', ')} -> ${entry.integrated.join(', ')})`,
      );
    }
    if (!allowRemoved && JSON.stringify(expected.deferred) !== JSON.stringify(entry.deferred)) {
      problems.push(
        `${entry.surface} triggers: deferred changed (${expected.deferred.join(', ')} -> ${entry.deferred.join(', ')})`,
      );
    }
  }

  for (const surface of Object.keys(expectedBySurface).sort()) {
    if (!seen.has(surface)) {
      problems.push(`${surface} triggers: missing from live integration trigger census`);
    }
  }

  return problems;
}
