/**
 * Projects `SERVICE_CATALOG` maturity metadata onto `can-i-use` rows:
 * - Surfaces `'experimental'` availability + explicit caveats for services
 *   with `tier === 'experimental-capture'` or `upstreamStability === 'preview'`.
 * - Emits explicit `availability: 'deferred'` rows for deferred Web services
 *   (`analytics`, `performance`, `remote-config`) so `pyric can-i-use analytics`
 *   returns a clear deferred verdict instead of "No conformance feature matched".
 */
import { SERVICE_CATALOG, SERVICE_CATALOG_BY_ID } from '../service-catalog.ts';
import type { Availability, FeatureSupport } from './conformance-model.ts';
import type { ConformanceVerdict } from './conformance-verdicts.ts';

function previewCaveatsFor(surface: string): string[] {
  const entry = SERVICE_CATALOG_BY_ID.get(surface);
  if (entry === undefined) return [];
  const isExperimental =
    entry.tier === 'experimental-capture' || entry.upstreamStability === 'preview';
  if (!isExperimental) return [];
  const caveats: string[] = [];
  if (entry.upstreamStability === 'preview') {
    const version = entry.previewVersion ? ` (${entry.previewVersion})` : '';
    caveats.push(`Upstream SDK is in public preview${version}.`);
  }
  if (entry.minNodeVersion !== null) {
    caveats.push(`Upstream firebase package declares Node >=${entry.minNodeVersion}.`);
  }
  const missing: string[] = [];
  if (!entry.readSurfaces.studioRoute) missing.push('no Studio tab');
  if (!entry.branchDiff) missing.push('no branch diff');
  if (!entry.reproCapture) missing.push('no repro capture');
  if (missing.length > 0) {
    caveats.push(`Partial tooling coverage: ${missing.join(', ')}.`);
  }
  return caveats;
}

/** Adjust `availability` and `caveats` for preview / experimental-capture catalog entries. */
export function applyCatalogAvailability(
  surface: string,
  availability: Availability,
  caveats: readonly string[],
): { availability: Availability; caveats: string[] } {
  if (availability !== 'available') {
    return { availability, caveats: [...new Set(caveats)] };
  }
  const entry = SERVICE_CATALOG_BY_ID.get(surface);
  if (
    entry !== undefined &&
    (entry.tier === 'experimental-capture' || entry.upstreamStability === 'preview')
  ) {
    return {
      availability: 'experimental',
      caveats: [...new Set([...previewCaveatsFor(surface), ...caveats])],
    };
  }
  return { availability, caveats: [...new Set(caveats)] };
}

/** Explicit `deferred` feature rows for deferred Web SDK subpaths. */
export function deferredCatalogSupports(): FeatureSupport[] {
  return SERVICE_CATALOG.filter((entry) => entry.tier === 'deferred').map((entry) => ({
    feature: entry.id,
    surface: entry.id,
    importPaths: entry.webSpecifiers.map((spec) => spec.replace(/^firebase\//, 'pyric/')),
    evidenceSlug: 'conformance-scores',
    availability: 'deferred',
    fidelity: 'not-applicable',
    assurance: 'not-applicable',
    summary: `${entry.id} is deferred; behavior fidelity and assurance are not applicable until the surface exists.`,
    caveats: entry.deferredReason ? [entry.deferredReason] : [],
    claims: [
      {
        id: `catalog:deferred:${entry.id}`,
        kind: 'registry-row',
        surface: entry.id,
        behavior:
          entry.deferredReason ?? `${entry.displayName} is deferred in the Pyric sandbox.`,
        status: 'unsupported',
        evidence: ['packages/conformance/service-catalog.ts'],
        assurance: 'not-applicable',
      },
    ],
  }));
}

/** Verdict map entries (`unsupported`) for deferred Web SDK catalog claims. */
export function deferredCatalogVerdicts(): Record<string, ConformanceVerdict> {
  return Object.fromEntries(
    SERVICE_CATALOG.filter((entry) => entry.tier === 'deferred').map((entry) => [
      `catalog:deferred:${entry.id}`,
      'unsupported' as const,
    ]),
  );
}
