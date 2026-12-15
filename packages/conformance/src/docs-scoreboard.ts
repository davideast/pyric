import type { CompatibilityRow, CompatibilitySurfaceRegistry } from '../registry/index.ts';
import { formatScoreboardBehaviorBasis } from './behavior-split.ts';
import type { ConformanceModel } from './conformance-model.ts';
import { renderDecisionSummary } from './decision-summary.ts';
import { compatibilityHref } from './docs-routes.ts';
import type { IntegrationTriggerScore } from './integration-trigger-census.ts';
import type { SurfaceCensus } from './surface-census.ts';

export const GENERATED_HEADER =
  '<!-- Generated from the conformance model (registry rows + surface contracts). Do not edit by hand; run bun run compat:generate. -->';

export type DocumentationProjection = ConformanceModel['documentation'];

interface SurfaceScoreSpec {
  label: string;
  censusServices: string[];
  noCensusKind?: 'native' | 'integration';
}

interface SurfaceScore {
  runtime: { mapped: number; denominator: number; pct: number } | null;
  types: { mapped: number; denominator: number; pct: number } | null;
}

interface CombinedScore {
  mapped: number;
  denominator: number;
  pct: number;
}

type RulesLanguageScores = ConformanceModel['rulesLanguage'];
type RulesScore = RulesLanguageScores['firestoreScorecard']['score'];

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** The reader-facing subset of a registry. */
export function publishedBlocks(
  surface: CompatibilitySurfaceRegistry,
): CompatibilitySurfaceRegistry['blocks'] {
  const blocks: CompatibilitySurfaceRegistry['blocks'] = [];
  for (const block of surface.blocks) {
    if (block.kind === 'markdown') {
      blocks.push(block);
      continue;
    }
    if (block.publishInCompatibilityDocs === false) continue;
    const rows = block.rows.filter((row) => row.publishInCompatibilityDocs !== false);
    if (rows.length > 0) blocks.push({ ...block, rows });
  }
  return blocks;
}

function publishedTableRows(surface: CompatibilitySurfaceRegistry): CompatibilityRow[] {
  return publishedBlocks(surface).flatMap((block) => (block.kind === 'table' ? block.rows : []));
}

/** Derive scoring ownership from the descriptors that own registry rows and census surfaces. */
function scoreSpec(
  surface: CompatibilitySurfaceRegistry,
  projection: DocumentationProjection,
): SurfaceScoreSpec {
  const descriptors = projection.descriptors.filter(({ registryKey }) => registryKey === surface.surface);
  if (descriptors.length === 0) {
    throw new Error(`No surface descriptors own compatibility registry '${surface.surface}'`);
  }
  const ownedServices = [...new Set(descriptors.map(({ surface: owner }) => owner))];
  const unownedRows = surface.blocks
    .flatMap((block) => (block.kind === 'table' ? block.rows : []))
    .filter((row) => !ownedServices.includes(row.surface));
  if (unownedRows.length > 0) {
    throw new Error(
      `Registry '${surface.surface}' has rows outside its descriptor ownership: ` +
      `${[...new Set(unownedRows.map(({ surface: owner }) => owner))].join(', ')}`,
    );
  }
  const censusServices = [...new Set(descriptors.flatMap((descriptor) =>
    descriptor.kind === 'mirror' && descriptor.coverage ? [descriptor.censusSurface] : [],
  ))];
  let noCensusKind: 'native' | 'integration' | undefined;
  if (censusServices.length === 0) {
    noCensusKind = descriptors.every(({ kind }) => kind === 'integration') ? 'integration' : 'native';
  }
  return { label: surface.label, censusServices, noCensusKind };
}

function computeSurface(spec: SurfaceScoreSpec, census: readonly SurfaceCensus[]): SurfaceScore {
  if (spec.censusServices.length === 0) return { runtime: null, types: null };
  const keys = new Set(spec.censusServices);
  const surfaces = census.filter(({ surface }) => keys.has(surface));
  if (surfaces.length === 0) return { runtime: null, types: null };
  const combine = (axis: 'runtime' | 'types') => {
    const mapped = surfaces.reduce((sum, surface) => sum + surface[axis].mapped.length, 0);
    const denominator = surfaces.reduce((sum, surface) => sum + surface[axis].upstreamCount, 0);
    return { mapped, denominator, pct: denominator === 0 ? 0 : Math.round((mapped / denominator) * 1000) / 10 };
  };
  return { runtime: combine('runtime'), types: combine('types') };
}

function combinedScore(coverage: SurfaceScore): CombinedScore | null {
  if (coverage.runtime === null || coverage.types === null) return null;
  const mapped = coverage.runtime.mapped + coverage.types.mapped;
  const denominator = coverage.runtime.denominator + coverage.types.denominator;
  return { mapped, denominator, pct: denominator === 0 ? 0 : Math.round((mapped / denominator) * 1000) / 10 };
}

function splitLine(coverage: SurfaceScore): string {
  const combined = combinedScore(coverage)!;
  return `${combined.mapped} of ${combined.denominator} public API`;
}

export function scoreBlock(
  surface: CompatibilitySurfaceRegistry,
  projection: DocumentationProjection,
): string | null {
  const spec = scoreSpec(surface, projection);
  const coverage = computeSurface(spec, projection.census);
  const combined = combinedScore(coverage);
  return renderDecisionSummary(surface, projection, publishedTableRows(surface), spec, coverage, combined);
}

function meterCell(pct: number | string, basis: string): string {
  return '<div class="compat-score-stack">' +
    `<div class="compat-score-bar"><span class="compat-meter-track"><span class="compat-meter-fill" style="width: ${pct}%"></span></span>` +
    `<span class="compat-score-pct">${pct}%</span></div>` +
    (basis === '' ? '' : `<div class="compat-score-basis">${basis}</div>`) +
    '</div>';
}

function integrationTriggerBasis(trigger: IntegrationTriggerScore, behaviorBasis: string): string {
  const split = `${trigger.numerator} of ${trigger.denominator} triggers integrated`;
  return behaviorBasis === '' ? split : `${split} -- ${behaviorBasis}`;
}

function scoreRow(
  label: string,
  href: string | null,
  surface: CompatibilitySurfaceRegistry | null,
  coverage: SurfaceScore,
  triggerScore: IntegrationTriggerScore | undefined,
  overall = false,
): string[] {
  const combined = combinedScore(coverage);
  let name = escapeCell(label);
  if (href !== null) name = `<a href="${href}">${name}</a>`;
  const behaviorBasis = surface !== null ? formatScoreboardBehaviorBasis(publishedTableRows(surface)) : '';
  let score = '';
  if (combined !== null) {
    const split = splitLine(coverage);
    const basis = behaviorBasis === '' ? split : `${split} -- ${behaviorBasis}`;
    score = meterCell(combined.pct, basis);
  } else if (triggerScore !== undefined) {
    score = meterCell(triggerScore.percent, integrationTriggerBasis(triggerScore, behaviorBasis));
  } else if (surface !== null) {
    score = `<span class="compat-score-tbd">Gathering metrics. Total score TBD.</span><div class="compat-score-basis">${behaviorBasis}</div>`;
  }
  const rowOpen = overall ? '<tr class="compat-score-row--overall">' : '<tr>';
  return [rowOpen, `<th scope="row" class="compat-score-name">${name}</th>`, `<td class="compat-score-cell">${score}</td>`, '</tr>'];
}

function rulesEngineScore(label: string, score: RulesScore): string {
  return [
    '<div class="compat-score-engine">',
    `<span class="compat-score-engine-name">${escapeHtml(label)}</span>`,
    meterCell(
      score.percent,
      `${score.numerator} of ${score.denominator} rules-language constructs verified`,
    ),
    '</div>',
  ].join('\n');
}

function rulesScoreRow(
  surface: CompatibilitySurfaceRegistry,
  rulesLanguage: RulesLanguageScores,
): string[] {
  return [
    '<tr class="compat-score-row--rules">',
    `<th scope="row" class="compat-score-name"><a href="${compatibilityHref(surface.compatPath)}">${escapeCell(surface.label)}</a></th>`,
    '<td class="compat-score-cell">',
    '<div class="compat-score-group">',
    rulesEngineScore('Firestore Rules', rulesLanguage.firestoreScorecard.score),
    rulesEngineScore('Storage Rules', rulesLanguage.storageScorecard.score),
    rulesEngineScore('Realtime Database Rules', rulesLanguage.rtdbScorecard.score),
    '</div>',
    '</td>',
    '</tr>',
  ];
}

/** Central scoreboard across every scored COMPAT surface. */
export function renderScoreboardMarkdown(model: ConformanceModel): string {
  const projection = model.documentation;
  const triggerBySurface = new Map(
    projection.integrationTriggers.map((entry) => [entry.surface, entry]),
  );
  const lines: string[] = [
    GENERATED_HEADER,
    '',
    '# Conformance scores',
    '',
    'Mirror services measure the share of Firebase\'s public API that Pyric supports. Rules engines measure production-verified rules-language constructs. Integration surfaces measure upstream triggers with an integration contract and passing oracle-backed suite. Behavior row counts split claims proven by a Firebase capture from rows that pass Pyric\'s own tests only. Not-implemented-yet, deprecated, deferred, and unverified items remain in their respective denominators. Overall combines only the public API rows. [How does Pyric know it works like Firebase?](../trust/how-we-know-it-matches-firebase/) explains the evidence and its limits.',
    '',
    '## Services',
    '',
    '<table class="compat-score-table">',
    '<thead><tr><th>Service</th><th>Measured coverage</th></tr></thead>',
    '<tbody>',
  ];
  for (const surface of projection.registries) {
    if (surface.surface === 'rules') {
      lines.push(...rulesScoreRow(surface, model.rulesLanguage));
      continue;
    }
    const spec = scoreSpec(surface, projection);
    const coverage = computeSurface(spec, projection.census);
    lines.push(...scoreRow(
      spec.label,
      compatibilityHref(surface.compatPath),
      surface,
      coverage,
      triggerBySurface.get(surface.surface),
    ));
  }
  const coverageCensusSurfaces = projection.descriptors.flatMap((descriptor) =>
    descriptor.kind === 'mirror' && descriptor.coverage ? [descriptor.censusSurface] : [],
  );
  const overallCoverage = computeSurface(
    { label: 'Overall', censusServices: coverageCensusSurfaces },
    projection.census,
  );
  lines.push(...scoreRow(
    'Overall',
    null,
    null,
    overallCoverage,
    undefined,
    true,
  ));
  lines.push('</tbody>', '</table>', '');
  return lines.join('\n');
}
