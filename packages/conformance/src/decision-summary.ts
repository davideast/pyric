/**
 * Compact, data-projected leading decision summary for each generated
 * conformance page (#314).
 *
 * Every count, percentage, symbol sample, and section link is derived directly
 * from the authoritative surface census and published registry rows -- zero
 * hand-maintained claims.
 */
import type {
  CompatibilityRow,
  CompatibilitySurfaceRegistry,
  CompatStatus,
} from '../registry/index.ts';
import { formatPageBehaviorNote, splitConformingRows } from './behavior-split.ts';
import type { DocumentationProjection } from './generate-docs.ts';

interface SummarySurfaceSpec {
  label: string;
  censusServices: string[];
  noCensusKind?: 'native' | 'integration';
}

interface SummarySurfaceScore {
  runtime: { mapped: number; denominator: number; pct: number } | null;
  types: { mapped: number; denominator: number; pct: number } | null;
}

interface SummaryCombinedScore {
  mapped: number;
  denominator: number;
  pct: number;
}

interface StatusCounts {
  conforms: number;
  diverged: number;
  bug: number;
  unsupported: number;
  unverified: number;
}

const SAMPLE_LIMIT = 4;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

function apiLabel(row: CompatibilityRow): string {
  const raw = row.api.trim();
  if (raw === '' || raw.toLowerCase() === row.section.trim().toLowerCase()) {
    return '';
  }
  const sep = raw.indexOf(' \u2014 ');
  return sep === -1 ? raw : raw.slice(0, sep).trim();
}

function formatCodeSamples(names: readonly string[]): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  if (unique.length === 0) return '';
  const shown = unique.slice(0, SAMPLE_LIMIT).map((name) => `<code>${escapeHtml(name)}</code>`);
  const extra = unique.length - shown.length;
  return extra > 0 ? `${shown.join(', ')}, and ${extra} more` : shown.join(', ');
}

function countStatuses(rows: readonly CompatibilityRow[]): StatusCounts {
  const counts: StatusCounts = {
    conforms: 0,
    diverged: 0,
    bug: 0,
    unsupported: 0,
    unverified: 0,
  };
  for (const row of rows) {
    switch (row.status) {
      case 'conforms':
        counts.conforms += 1;
        break;
      case 'diverged-documented':
        counts.diverged += 1;
        break;
      case 'bug':
        counts.bug += 1;
        break;
      case 'unsupported':
        counts.unsupported += 1;
        break;
      case 'unverified':
        counts.unverified += 1;
        break;
    }
  }
  return counts;
}

function surfaceMeter(pct: number): string {
  return [
    '<div class="compat-meters">',
    `<span class="compat-meter-track"><span class="compat-meter-fill" style="width: ${pct}%"></span></span>`,
    '</div>',
  ].join('\n');
}

function renderStatusBarAndKey(counts: StatusCounts, total: number): string[] {
  const buckets: Array<{ key: string; count: number; label: string }> = [
    { key: 'ok', count: counts.conforms, label: 'conforms' },
    { key: 'diverged', count: counts.diverged, label: plural(counts.diverged, 'documented divergence') },
    { key: 'bug', count: counts.bug, label: plural(counts.bug, 'known bug') },
    { key: 'unsupported', count: counts.unsupported, label: 'unsupported' },
    { key: 'unverified', count: counts.unverified, label: 'unverified' },
  ];
  const lines: string[] = [];
  if (total > 0) {
    const aria = buckets.map(({ count, label }) => `${count} ${label}`).join(', ');
    const segs = buckets
      .filter(({ count }) => count > 0)
      .map(({ key, count }) => `<span class="compat-stat-seg" data-status="${key}" style="flex-grow: ${count}"></span>`);
    lines.push(`<div class="compat-stat-bar" role="img" aria-label="Behavioral status breakdown: ${aria}">`, ...segs, '</div>');
  }
  const items = buckets.map(
    ({ key, count, label }) =>
      `<li class="compat-stat-item"><span class="compat-dot" data-status="${key}"></span><strong>${count}</strong> ${label}</li>`,
  );
  lines.push('<ul class="compat-stat-key">', ...items, '</ul>');
  return lines;
}

function reviewedUnsupportedSymbols(
  surface: CompatibilitySurfaceRegistry,
  projection: DocumentationProjection,
): string[] {
  const censusSurfaces = new Set(
    projection.descriptors.flatMap((descriptor) =>
      descriptor.registry === surface && descriptor.kind === 'mirror' && descriptor.coverage
        ? [descriptor.censusSurface]
        : [],
    ),
  );
  return projection.census
    .filter((entry) => censusSurfaces.has(entry.surface))
    .flatMap((entry) => entry.runtime.dispositioned.map((item) => item.symbol));
}

function formatStatusRowSummary(
  rows: readonly CompatibilityRow[],
  status: Exclude<CompatStatus, 'conforms'>,
  anchor: string,
): string {
  const matching = rows.filter((row) => row.status === status);
  if (matching.length === 0) return '0 recorded.';
  const samples = formatCodeSamples(matching.map(apiLabel));
  const detail = samples === '' ? '' : ` (${samples})`;
  return `${matching.length} ${plural(matching.length, 'row')}${detail} (<a href="#${anchor}">details</a>).`;
}

function formatUnsupportedSummary(
  reviewedSymbols: readonly string[],
  unsupportedRows: readonly CompatibilityRow[],
): string {
  const parts: string[] = [];
  if (reviewedSymbols.length > 0) {
    const samples = formatCodeSamples(reviewedSymbols);
    const detail = samples === '' ? '' : ` (${samples})`;
    parts.push(
      `${reviewedSymbols.length} reviewed public-runtime ${plural(reviewedSymbols.length, 'API')}${detail} (<a href="#reviewed-public-runtime-gaps">details</a>)`,
    );
  }
  if (unsupportedRows.length > 0) {
    const samples = formatCodeSamples(unsupportedRows.map(apiLabel));
    const detail = samples === '' ? '' : ` (${samples})`;
    parts.push(
      `${unsupportedRows.length} unsupported behavior ${plural(unsupportedRows.length, 'row')}${detail} (<a href="#not-implemented-yet">details</a>)`,
    );
  }
  return parts.length === 0 ? 'None recorded.' : `${parts.join('; ')}.`;
}

export function renderDecisionSummary(
  surface: CompatibilitySurfaceRegistry,
  projection: DocumentationProjection,
  rows: readonly CompatibilityRow[],
  spec: SummarySurfaceSpec,
  coverage: SummarySurfaceScore,
  combined: SummaryCombinedScore | null,
): string {
  const counts = countStatuses(rows);
  const { captureProven, selfTested } = splitConformingRows(rows);
  const reviewedSymbols = reviewedUnsupportedSymbols(surface, projection);
  const unsupportedRows = rows.filter((row) => row.status === 'unsupported');
  const triggerScore = projection.integrationTriggers.find(
    (entry) => entry.surface === surface.surface,
  );

  let publicApiSummary =
    'Pyric-native surface measured against its own exports (no Firebase public API denominator).';
  if (combined !== null && coverage.runtime !== null && coverage.types !== null) {
    publicApiSummary =
      `${combined.mapped} of ${combined.denominator} public API supported ` +
      `(${combined.pct}%; runtime ${coverage.runtime.mapped}/${coverage.runtime.denominator}, ` +
      `types ${coverage.types.mapped}/${coverage.types.denominator}).`;
  } else if (triggerScore !== undefined) {
    const deferredList = triggerScore.deferred.length > 0
      ? ` Deferred: ${triggerScore.deferred.join(', ')}.`
      : '';
    publicApiSummary =
      `Integration contract over ${triggerScore.upstream}: ` +
      `${triggerScore.numerator} of ${triggerScore.denominator} triggers integrated ` +
      `(${triggerScore.percent}%).${deferredList}`;
  } else if (spec.noCensusKind === 'integration') {
    publicApiSummary =
      'Integration contract: unchanged Firebase code run through a Pyric runtime seam (no separate Firebase public API denominator).';
  }

  const behaviorSummary =
    rows.length === 0
      ? '0 published behavior rows.'
      : `${counts.conforms} of ${rows.length} behavior ${plural(rows.length, 'row')} conform (${captureProven} proven by a Firebase capture; ${selfTested} pass Pyric's own tests only).`;

  let headerLines: string[];
  if (combined !== null) {
    headerLines = [
      `<p class="compat-stat-figure"><span class="compat-stat-pct">${combined.pct}%</span><span class="compat-stat-label">of the public API supported</span></p>`,
      surfaceMeter(combined.pct),
      `<p class="compat-stat-denom">${combined.mapped} of ${combined.denominator} public API</p>`,
    ];
  } else if (triggerScore !== undefined) {
    headerLines = [
      `<p class="compat-stat-figure"><span class="compat-stat-pct">${triggerScore.percent}%</span><span class="compat-stat-label">of upstream triggers integrated</span></p>`,
      surfaceMeter(triggerScore.percent),
      `<p class="compat-stat-denom">${triggerScore.numerator} of ${triggerScore.denominator} triggers integrated</p>`,
    ];
  } else if (spec.noCensusKind === 'integration') {
    headerLines = [
      '<p class="compat-stat-surface">This page tracks an integration contract: unchanged Firebase code run through a Pyric runtime seam, so there is no separate Firebase public API to measure. The rows below are its signed behavior inventory.</p>',
    ];
  } else {
    headerLines = [
      '<p class="compat-stat-surface">This is a Pyric-native API with no Firebase counterpart, so coverage is measured against its own public exports rather than a Firebase surface.</p>',
    ];
  }

  const decisionList = [
    '<dl class="compat-decision-summary">',
    '<dt>Public API surface</dt>',
    `<dd>${publicApiSummary}</dd>`,
    '<dt>Behavioral conformance</dt>',
    `<dd>${behaviorSummary}</dd>`,
    '<dt>Important unsupported APIs</dt>',
    `<dd>${formatUnsupportedSummary(reviewedSymbols, unsupportedRows)}</dd>`,
    '<dt>Documented divergences</dt>',
    `<dd>${formatStatusRowSummary(rows, 'diverged-documented', 'documented-divergences')}</dd>`,
    '<dt>Known bugs</dt>',
    `<dd>${formatStatusRowSummary(rows, 'bug', 'bugs')}</dd>`,
    '<dt>Unverified behavior</dt>',
    `<dd>${formatStatusRowSummary(rows, 'unverified', 'unverified')}</dd>`,
    '</dl>',
  ];

  return [
    '<div class="compat-stat">',
    ...headerLines,
    ...renderStatusBarAndKey(counts, rows.length),
    `<p class="compat-stat-note">${formatPageBehaviorNote(rows)}</p>`,
    ...decisionList,
    '</div>',
    '',
  ].join('\n');
}
