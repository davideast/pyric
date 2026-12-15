import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CompatibilityRow, DeveloperSurface } from '../registry/types.ts';
import { surfaceDescriptors } from '../surfaces/load.ts';
import type { IntegrationSurfaceDescriptor } from '../surfaces/types.ts';
import { runtimeExportNames } from './public-exports.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');

export interface IntegrationTriggerSpec {
  surface: DeveloperSurface;
  upstream: string;
  contractSource: string;
  conformanceSuite?: string;
  deferred: readonly string[];
  nonTriggerExports: readonly string[];
}

export interface IntegrationTriggerScore {
  surface: DeveloperSurface;
  upstream: string;
  upstreamCount: number;
  integrated: string[];
  deferred: string[];
  unmapped: string[];
  nonTriggerExports: string[];
  staleNonTriggerExports: string[];
  staleDeferred: string[];
  redundantDeferred: string[];
  rawExportCount: number;
  numerator: number;
  denominator: number;
  percent: number;
}

export function loadIntegrationTriggerSpecs(): IntegrationTriggerSpec[] {
  return surfaceDescriptors
    .filter((descriptor): descriptor is IntegrationSurfaceDescriptor =>
      descriptor.kind === 'integration' && descriptor.triggerCensus !== undefined,
    )
    .map((descriptor) => ({
      surface: descriptor.developerSurface,
      upstream: descriptor.triggerCensus!.upstream,
      contractSource: descriptor.contractSource,
      conformanceSuite: descriptor.conformanceSuite,
      deferred: [...descriptor.triggerCensus!.deferred],
      nonTriggerExports: [...descriptor.triggerCensus!.nonTriggerExports],
    }));
}

function contractedExports(spec: IntegrationTriggerSpec): string[] {
  const hashIndex = spec.contractSource.indexOf('#');
  if (hashIndex === -1) return [];
  const modulePart = spec.contractSource.slice(0, hashIndex);
  if (modulePart !== spec.upstream) return [];
  return spec.contractSource
    .slice(hashIndex + 1)
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function hasOracleBackedConformance(
  spec: IntegrationTriggerSpec,
  symbol: string,
  rows: readonly CompatibilityRow[],
): boolean {
  if (!spec.conformanceSuite || !existsSync(join(REPO_ROOT, spec.conformanceSuite))) {
    return false;
  }
  return rows.some(
    (row) =>
      row.surface === spec.surface &&
      row.status === 'conforms' &&
      row.automation === 'oracle-backed' &&
      row.featureKeys.includes(symbol),
  );
}

export async function censusForIntegrationTrigger(
  spec: IntegrationTriggerSpec,
  rows: readonly CompatibilityRow[],
  loadRuntime: typeof runtimeExportNames = runtimeExportNames,
  verifyEvidence: (
    spec: IntegrationTriggerSpec,
    symbol: string,
    rows: readonly CompatibilityRow[],
  ) => boolean = hasOracleBackedConformance,
): Promise<IntegrationTriggerScore> {
  const rawExports = [...new Set(await loadRuntime(spec.upstream))].sort();
  const rawSet = new Set(rawExports);
  const nonTriggerSet = new Set(spec.nonTriggerExports);
  const deferredSet = new Set(spec.deferred);

  const verifiedIntegrated = new Set(
    contractedExports(spec).filter(
      (symbol) => rawSet.has(symbol) && verifyEvidence(spec, symbol, rows),
    ),
  );

  const publicTriggers = rawExports.filter((name) => !nonTriggerSet.has(name)).sort();
  const integrated = publicTriggers.filter((name) => verifiedIntegrated.has(name));
  const deferred = publicTriggers.filter(
    (name) => !verifiedIntegrated.has(name) && deferredSet.has(name),
  );
  const unmapped = publicTriggers.filter(
    (name) => !verifiedIntegrated.has(name) && !deferredSet.has(name),
  );

  const denominator = publicTriggers.length;
  const numerator = integrated.length;
  const percent = denominator === 0 ? 0 : Math.round((numerator / denominator) * 1000) / 10;

  return {
    surface: spec.surface,
    upstream: spec.upstream,
    upstreamCount: denominator,
    integrated,
    deferred,
    unmapped,
    nonTriggerExports: rawExports.filter((name) => nonTriggerSet.has(name)).sort(),
    staleNonTriggerExports: spec.nonTriggerExports.filter((name) => !rawSet.has(name)).sort(),
    staleDeferred: spec.deferred.filter((name) => !rawSet.has(name)).sort(),
    redundantDeferred: spec.deferred.filter((name) => verifiedIntegrated.has(name)).sort(),
    rawExportCount: rawExports.length,
    numerator,
    denominator,
    percent,
  };
}

export async function buildIntegrationTriggerCensus(
  rows: readonly CompatibilityRow[],
  loadRuntime: typeof runtimeExportNames = runtimeExportNames,
): Promise<IntegrationTriggerScore[]> {
  const result: IntegrationTriggerScore[] = [];
  for (const spec of loadIntegrationTriggerSpecs()) {
    result.push(await censusForIntegrationTrigger(spec, rows, loadRuntime));
  }
  return result;
}
