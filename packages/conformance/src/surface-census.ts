#!/usr/bin/env bun
/**
 * Firebase public-surface census.
 *
 * Runtime and type exports are measured separately. The runtime denominator is
 * fail-closed: every Firebase export counts unless its exact name is reviewed
 * as private in the owning surface contract. A public export is
 * either mirrored, dispositioned with a reviewed reason, or unmapped. Both
 * dispositioned and unmapped public exports stay in the coverage denominator.
 *
 * Reviewed private exports remain visible in the raw diagnostic but never enter
 * public coverage. A new underscore-prefixed export is deliberately unmapped
 * and fatal until its exact classification is reviewed.
 */
import { allCompatibilityRows } from '../registry/index.ts';
import { loadCensusPairs, loadSurfaceDispositions } from '../surfaces/load.ts';
import type { CensusSurface, DispositionAvailability } from '../surfaces/types.ts';
import {
  buildIntegrationTriggerCensus,
  type IntegrationTriggerScore,
} from './integration-trigger-census.ts';
import {
  isPublicExportName,
  publicTypeExportNames,
  runtimeExportNames,
} from './public-exports.ts';
import type { CensusMirrorPair as MirrorPair } from '../surfaces/types.ts';

export { runtimeExportNames };

export interface DispositionedSymbol {
  symbol: string;
  dispositionId: string;
  availability: DispositionAvailability;
  reasonCode: string;
  summary: string;
  evidenceRefs: string[];
}

export interface PublicRuntimeCensus {
  upstreamCount: number;
  mirrorCount: number;
  mapped: string[];
  dispositioned: DispositionedSymbol[];
  unmapped: string[];
  /** Exact upstream runtime exports reviewed as private in the contract. */
  privateUpstream: string[];
  /** Reviewed private names that no longer exist upstream. */
  stalePrivateUpstream: string[];
  /** Mirror-only runtime exports. Informational, never coverage credit. */
  extra: string[];
  /** Dispositions whose symbol is no longer a public upstream runtime export. */
  staleDispositions: string[];
  /** Dispositions whose symbol is now mirrored and must be removed. */
  redundantDispositions: string[];
}

export interface PublicTypeCensus {
  upstreamCount: number;
  mirrorCount: number;
  mapped: string[];
  unmapped: string[];
  /** Mirror-only exported types. Informational, never coverage credit. */
  extra: string[];
}

export interface RawRuntimeDiagnostic {
  upstreamCount: number;
  mirrorCount: number;
  mappedCount: number;
}

export interface SurfaceCensus {
  surface: CensusSurface;
  upstream: string;
  mirrors: string[];
  runtime: PublicRuntimeCensus;
  types: PublicTypeCensus;
  rawRuntime: RawRuntimeDiagnostic;
}

export async function censusForPair(
  pair: MirrorPair,
  loadRuntime: typeof runtimeExportNames = runtimeExportNames,
): Promise<SurfaceCensus> {
  const rawUpstream = new Set(await loadRuntime(pair.upstream));
  const rawMirror = new Set<string>();
  for (const specifier of pair.mirrors) {
    for (const name of await loadRuntime(specifier)) rawMirror.add(name);
  }

  const reviewedPrivate = new Set(pair.privateRuntimeExports);
  const publicUpstream = [...rawUpstream].filter((name) => !reviewedPrivate.has(name)).sort();
  const publicMirror = [...rawMirror].filter(isPublicExportName).sort();
  const publicUpstreamSet = new Set(publicUpstream);
  const publicMirrorSet = new Set(publicMirror);
  const dispositions = new Map(loadSurfaceDispositions()
    .filter((entry) => entry.surface === pair.surface)
    .map((entry) => [entry.symbol, entry]));

  const mapped: string[] = [];
  const dispositioned: DispositionedSymbol[] = [];
  const unmapped: string[] = [];
  for (const symbol of publicUpstream) {
    if (publicMirrorSet.has(symbol)) {
      mapped.push(symbol);
    } else if (dispositions.has(symbol)) {
      const disposition = dispositions.get(symbol)!;
      dispositioned.push({
        symbol,
        dispositionId: disposition.dispositionId,
        availability: disposition.availability,
        reasonCode: disposition.reasonCode,
        summary: disposition.summary,
        evidenceRefs: disposition.evidenceRefs,
      });
    } else {
      unmapped.push(symbol);
    }
  }

  const upstreamTypes = publicTypeExportNames([pair.upstream]);
  const mirrorTypes = publicTypeExportNames(pair.mirrors);
  const upstreamTypeSet = new Set(upstreamTypes);
  const mirrorTypeSet = new Set(mirrorTypes);

  return {
    surface: pair.surface,
    upstream: pair.upstream,
    mirrors: pair.mirrors,
    runtime: {
      upstreamCount: publicUpstream.length,
      mirrorCount: publicMirror.length,
      mapped,
      dispositioned,
      unmapped,
      privateUpstream: [...rawUpstream].filter((name) => reviewedPrivate.has(name)).sort(),
      stalePrivateUpstream: pair.privateRuntimeExports.filter((name) => !rawUpstream.has(name)).sort(),
      extra: publicMirror.filter((name) => !publicUpstreamSet.has(name)),
      staleDispositions: [...dispositions.keys()].filter((name) => !publicUpstreamSet.has(name)).sort(),
      redundantDispositions: [...dispositions.keys()].filter((name) => publicMirrorSet.has(name)).sort(),
    },
    types: {
      upstreamCount: upstreamTypes.length,
      mirrorCount: mirrorTypes.length,
      mapped: upstreamTypes.filter((name) => mirrorTypeSet.has(name)),
      unmapped: upstreamTypes.filter((name) => !mirrorTypeSet.has(name)),
      extra: mirrorTypes.filter((name) => !upstreamTypeSet.has(name)),
    },
    rawRuntime: {
      upstreamCount: rawUpstream.size,
      mirrorCount: rawMirror.size,
      mappedCount: [...rawUpstream].filter((name) => rawMirror.has(name)).length,
    },
  };
}

export async function buildSurfaceCensus(): Promise<SurfaceCensus[]> {
  const result: SurfaceCensus[] = [];
  for (const pair of loadCensusPairs()) result.push(await censusForPair(pair));
  return result;
}

function printReport(censuses: SurfaceCensus[]): void {
  for (const census of censuses) {
    const runtime = census.runtime;
    const types = census.types;
    console.log(`\n## ${census.upstream} → ${census.mirrors.join(' + ')}`);
    console.log(`public runtime ${runtime.upstreamCount} · mapped ${runtime.mapped.length} · dispositioned ${runtime.dispositioned.length} · unmapped ${runtime.unmapped.length}`);
    console.log(`public types ${types.upstreamCount} · mapped ${types.mapped.length} · unmapped ${types.unmapped.length}`);
    console.log(`raw runtime ${census.rawRuntime.upstreamCount} upstream · ${census.rawRuntime.mappedCount} name matches`);
    console.log(`\n  PUBLIC RUNTIME MAPPED (${runtime.mapped.length}): ${runtime.mapped.join(', ') || '—'}`);
    console.log(`\n  PUBLIC RUNTIME DISPOSITIONS (${runtime.dispositioned.length}):`);
    for (const entry of runtime.dispositioned) console.log(`    - ${entry.symbol} [${entry.availability}; ${entry.reasonCode}]: ${entry.summary}`);
    if (runtime.dispositioned.length === 0) console.log('    —');
    console.log(`\n  PUBLIC RUNTIME UNMAPPED (${runtime.unmapped.length}): ${runtime.unmapped.join(', ') || '—'}`);
    console.log(`\n  PRIVATE UPSTREAM RUNTIME (${runtime.privateUpstream.length}): ${runtime.privateUpstream.join(', ') || '—'}`);
    console.log(`\n  PUBLIC TYPES MAPPED (${types.mapped.length}): ${types.mapped.join(', ') || '—'}`);
    console.log(`\n  PUBLIC TYPES UNMAPPED (${types.unmapped.length}): ${types.unmapped.join(', ') || '—'}`);
    console.log(`\n  EXTRA / PYRIC-ONLY RUNTIME (${runtime.extra.length}): ${runtime.extra.join(', ') || '—'}`);
    console.log(`\n  EXTRA / PYRIC-ONLY TYPES (${types.extra.length}): ${types.extra.join(', ') || '—'}`);
    if (runtime.staleDispositions.length > 0) console.log(`\n  ! STALE dispositions: ${runtime.staleDispositions.join(', ')}`);
    if (runtime.redundantDispositions.length > 0) console.log(`\n  ! REDUNDANT dispositions: ${runtime.redundantDispositions.join(', ')}`);
  }
}

function printSummary(censuses: SurfaceCensus[]): void {
  console.log('# Firebase public-surface census\n');
  console.log('surface       runtime public/mapped/gaps   types public/mapped/gaps   private runtime');
  for (const census of censuses) {
    const runtimeGaps = census.runtime.upstreamCount - census.runtime.mapped.length;
    const typeGaps = census.types.upstreamCount - census.types.mapped.length;
    console.log([
      census.surface.padEnd(13),
      `${census.runtime.upstreamCount}/${census.runtime.mapped.length}/${runtimeGaps}`.padStart(26),
      `${census.types.upstreamCount}/${census.types.mapped.length}/${typeGaps}`.padStart(25),
      String(census.runtime.privateUpstream.length).padStart(18),
    ].join(''));
  }

  const runtimeGaps = censuses.filter((census) => census.runtime.unmapped.length > 0);
  if (runtimeGaps.length > 0) {
    console.log('\n## Unmapped public runtime exports\n');
    for (const census of runtimeGaps) console.log(`- ${census.surface}: ${census.runtime.unmapped.join(', ')}`);
  }
  const typeGaps = censuses.filter((census) => census.types.unmapped.length > 0);
  if (typeGaps.length > 0) {
    console.log('\n## Unmapped public type exports\n');
    for (const census of typeGaps) console.log(`- ${census.surface}: ${census.types.unmapped.join(', ')}`);
  }
}

function printIntegrationTriggers(triggers: readonly IntegrationTriggerScore[], wantReport: boolean): void {
  if (triggers.length === 0) return;
  console.log('\n# Upstream integration trigger census\n');
  for (const trigger of triggers) {
    console.log(
      `${trigger.surface.padEnd(14)} ${trigger.numerator}/${trigger.denominator} integrated (${trigger.percent}%)` +
      ` · ${trigger.deferred.length} deferred · ${trigger.unmapped.length} unmapped · ${trigger.nonTriggerExports.length} non-trigger`,
    );
    if (wantReport) {
      console.log(`  upstream: ${trigger.upstream} (${trigger.rawExportCount} raw exports)`);
      console.log(`  integrated: ${trigger.integrated.join(', ') || '—'}`);
      console.log(`  deferred:   ${trigger.deferred.join(', ') || '—'}`);
      console.log(`  unmapped:   ${trigger.unmapped.join(', ') || '—'}`);
    }
  }
}

async function main(): Promise<void> {
  const wantReport = process.argv.includes('--report');
  const wantJson = process.argv.includes('--json');
  const censuses = await buildSurfaceCensus();
  const integrationTriggers = await buildIntegrationTriggerCensus(allCompatibilityRows);
  const totalRuntimeUnmapped = censuses.reduce((count, census) => count + census.runtime.unmapped.length, 0);
  const totalTypeUnmapped = censuses.reduce((count, census) => count + census.types.unmapped.length, 0);
  const totalStaleOrRedundant = censuses.reduce(
    (count, census) => count + census.runtime.staleDispositions.length + census.runtime.redundantDispositions.length,
    0,
  );
  const totalTriggerUnmapped = integrationTriggers.reduce((count, entry) => count + entry.unmapped.length, 0);
  const totalTriggerIntegrity = integrationTriggers.reduce(
    (count, entry) =>
      count +
      entry.staleDeferred.length +
      entry.redundantDeferred.length +
      entry.staleNonTriggerExports.length,
    0,
  );
  const hasFailure =
    totalRuntimeUnmapped > 0 ||
    totalTypeUnmapped > 0 ||
    totalStaleOrRedundant > 0 ||
    totalTriggerUnmapped > 0 ||
    totalTriggerIntegrity > 0;

  if (wantJson) {
    console.log(JSON.stringify({
      surfaces: censuses,
      integrationTriggers,
      totalRuntimeUnmapped,
      totalTypeUnmapped,
      totalStaleOrRedundant,
      totalTriggerUnmapped,
      totalTriggerIntegrity,
    }, null, 2));
    process.exit(hasFailure ? 1 : 0);
  }

  if (wantReport) printReport(censuses);
  printSummary(censuses);
  printIntegrationTriggers(integrationTriggers, wantReport);

  if (totalStaleOrRedundant > 0) console.log(`\n✗ ${totalStaleOrRedundant} stale or redundant public-surface disposition(s).`);
  if (totalRuntimeUnmapped > 0) console.log(`\n✗ ${totalRuntimeUnmapped} unmapped public runtime export(s).`);
  if (totalTypeUnmapped > 0) console.log(`\n✗ ${totalTypeUnmapped} unmapped public type export(s).`);
  if (totalTriggerUnmapped > 0) console.log(`\n✗ ${totalTriggerUnmapped} unmapped integration trigger export(s).`);
  if (totalTriggerIntegrity > 0) console.log(`\n✗ ${totalTriggerIntegrity} stale or redundant integration trigger classification(s).`);
  if (hasFailure) process.exit(1);

  console.log('\n✓ Every public Firebase runtime, type, and tracked trigger export is mirrored or explicitly tracked.');
}

if (import.meta.main) await main();
