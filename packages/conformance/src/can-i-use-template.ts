import { readFileSync } from 'node:fs';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import {
  ASSURANCES,
  AVAILABILITIES,
  FIDELITIES,
  type ConformanceModel,
  type FeatureClaim,
  type FeatureSupport,
} from './conformance-model.ts';

const QUERY_RUNTIME_SOURCE = readFileSync(new URL('./can-i-use-query.ts', import.meta.url), 'utf8').trim();
const RUNTIME_EXPORT_CLAIM_CODE = -1;
const TYPE_EXPORT_CLAIM_CODE = -2;
const RUNTIME_EXPORT_BEHAVIOR_SUFFIX = ' is exported by the Pyric mirror';
const TYPE_EXPORT_BEHAVIOR_SUFFIX = ' is exported in the Pyric type namespace';

function brotliBase64(text: string): string {
  return brotliCompressSync(Buffer.from(text, 'utf8'), {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 10,
      [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  }).toString('base64');
}

function unionOf(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(' | ');
}

function sharedHeader(sourceNote: string, supports: readonly { surface: string }[]): string[] {
  const surfaces = [...new Set(supports.map(({ surface }) => surface))].sort();
  return [
    '// GENERATED FILE. Do not edit or commit.',
    '// Regenerate: bun run compat:conformance',
    sourceNote,
    `export type DeveloperSurface = ${surfaces.map((surface) => JSON.stringify(surface)).join(' | ')};`,
    `export type Availability = ${unionOf(AVAILABILITIES)};`,
    `export type Fidelity = ${unionOf(FIDELITIES)};`,
    `export type Assurance = ${unionOf(ASSURANCES)};`,
  ];
}

type ClaimRow = [
  id: string,
  kind: number,
  surface: number,
  behavior: number,
  status: number,
  evidence: number,
  assurance: number,
];

type CliSupportRow = [...SupportRow, claims: number[]];

interface CliTables extends SupportTables {
  claimKinds: InternTable<string>;
  claimSurfaces: InternTable<string>;
  claimBehaviors: InternTable<string>;
  claimStatuses: InternTable<string>;
  claimEvidence: InternTable<string>;
  claimEvidenceLists: InternTable<readonly number[]>;
  claims: InternTable<ClaimRow>;
}

function emptyCliTables(): CliTables {
  return {
    ...emptyTables(),
    claimKinds: new InternTable(),
    claimSurfaces: new InternTable(),
    claimBehaviors: new InternTable(),
    claimStatuses: new InternTable(),
    claimEvidence: new InternTable(),
    claimEvidenceLists: new InternTable(),
    claims: new InternTable(),
  };
}

function encodeClaim(support: FeatureSupport, claim: FeatureClaim, tables: CliTables): number {
  if (
    claim.kind === 'runtime-export' &&
    claim.id === `${support.surface}:runtime:${support.feature}` &&
    claim.surface === support.surface &&
    claim.behavior === `${support.feature}${RUNTIME_EXPORT_BEHAVIOR_SUFFIX}` &&
    claim.status === 'mapped' &&
    claim.evidence.length === 0 &&
    claim.assurance === 'not-applicable'
  ) {
    return RUNTIME_EXPORT_CLAIM_CODE;
  }
  if (
    claim.kind === 'type-export' &&
    claim.id === `${support.surface}:type:${support.feature}` &&
    claim.surface === support.surface &&
    claim.behavior === `${support.feature}${TYPE_EXPORT_BEHAVIOR_SUFFIX}` &&
    claim.status === 'mapped' &&
    claim.evidence.length === 0 &&
    claim.assurance === 'not-applicable'
  ) {
    return TYPE_EXPORT_CLAIM_CODE;
  }
  const evidenceList = tables.claimEvidenceLists.index(
    claim.evidence.map((item) => tables.claimEvidence.index(item)),
  );
  return tables.claims.index([
    claim.id,
    tables.claimKinds.index(claim.kind),
    tables.claimSurfaces.index(claim.surface),
    tables.claimBehaviors.index(claim.behavior),
    tables.claimStatuses.index(claim.status),
    evidenceList,
    tables.assurances.index(claim.assurance),
  ]);
}

function toCliRow(support: FeatureSupport, tables: CliTables): CliSupportRow {
  return [
    ...toRow(support, tables),
    support.claims.map((claim) => encodeClaim(support, claim, tables)),
  ];
}

const DECODE_CLI_SUPPORTS = [
  'type ClaimRow = readonly [id: string, kind: number, surface: number, behavior: number, status: number, evidence: number, assurance: number];',
  'type CliSupportRow = readonly [feature: string, surface: number, importPaths: number, evidenceSlug: number, availability: number, fidelity: number, assurance: number, summary: number | string, caveats: readonly number[], claims: readonly number[]];',
  'type CliPayload = readonly [surfaces: readonly DeveloperSurface[], importPaths: readonly (readonly string[])[], evidenceSlugs: readonly string[], availabilities: readonly Availability[], fidelities: readonly Fidelity[], assurances: readonly Assurance[], summarySuffixes: readonly string[], caveats: readonly string[], claimKinds: readonly FeatureClaimKind[], claimSurfaces: readonly string[], claimBehaviors: readonly string[], claimStatuses: readonly string[], claimEvidence: readonly string[], claimEvidenceLists: readonly (readonly number[])[], claims: readonly ClaimRow[], rows: readonly CliSupportRow[]];',
  'const [SURFACES, IMPORT_PATHS, EVIDENCE_SLUGS, AVAILABILITY_VALUES, FIDELITY_VALUES, ASSURANCE_VALUES, SUMMARY_SUFFIXES, CAVEAT_TEXT, CLAIM_KINDS, CLAIM_SURFACES, CLAIM_BEHAVIORS, CLAIM_STATUSES, CLAIM_EVIDENCE, CLAIM_EVIDENCE_LISTS, CLAIMS, SUPPORT_ROWS] = JSON.parse(brotliDecompressSync(Buffer.from(ENCODED_SUPPORTS_BR_B64, "base64")).toString("utf8")) as CliPayload;',
  'function decodeSummary(feature: string, summary: number | string): string {',
  "  if (typeof summary === 'number') return feature + (SUMMARY_SUFFIXES[summary] ?? '');",
  '  return summary;',
  '}',
  'function decodeClaim(feature: string, surface: DeveloperSurface, code: number): FeatureClaim {',
  `  if (code === ${RUNTIME_EXPORT_CLAIM_CODE}) return { id: \`\${surface}:runtime:\${feature}\`, kind: 'runtime-export', surface, behavior: \`\${feature}${RUNTIME_EXPORT_BEHAVIOR_SUFFIX}\`, status: 'mapped', evidence: [], assurance: 'not-applicable' };`,
  `  if (code === ${TYPE_EXPORT_CLAIM_CODE}) return { id: \`\${surface}:type:\${feature}\`, kind: 'type-export', surface, behavior: \`\${feature}${TYPE_EXPORT_BEHAVIOR_SUFFIX}\`, status: 'mapped', evidence: [], assurance: 'not-applicable' };`,
  '  const [id, kind, claimSurface, behavior, status, evidence, assurance] = CLAIMS[code]!;',
  '  return {',
  '    id,',
  '    kind: CLAIM_KINDS[kind]!,',
  '    surface: CLAIM_SURFACES[claimSurface]!,',
  '    behavior: CLAIM_BEHAVIORS[behavior]!,',
  '    status: CLAIM_STATUSES[status]!,',
  '    evidence: CLAIM_EVIDENCE_LISTS[evidence]!.map((index) => CLAIM_EVIDENCE[index]!),',
  '    assurance: ASSURANCE_VALUES[assurance]!,',
  '  };',
  '}',
  'export const CONFORMANCE_SUPPORTS: readonly FeatureSupport[] = SUPPORT_ROWS.map(',
  '  ([feature, surface, importPaths, evidenceSlug, availability, fidelity, assurance, summary, caveats, claims]) => {',
  '    const resolvedSurface = SURFACES[surface]!;',
  '    return {',
  '      feature,',
  '      surface: resolvedSurface,',
  '      importPaths: [...IMPORT_PATHS[importPaths]!],',
  '      evidenceSlug: EVIDENCE_SLUGS[evidenceSlug]!,',
  '      availability: AVAILABILITY_VALUES[availability]!,',
  '      fidelity: FIDELITY_VALUES[fidelity]!,',
  '      assurance: ASSURANCE_VALUES[assurance]!,',
  '      summary: decodeSummary(feature, summary),',
  '      caveats: caveats.map((index) => CAVEAT_TEXT[index]!),',
  '      claims: claims.map((code) => decodeClaim(feature, resolvedSurface, code)),',
  '    };',
  '  },',
  ');',
].join('\n');

export function renderCliQuery(model: ConformanceModel): string {
  const tables = emptyCliTables();
  const rows = model.supports.map((support) => toCliRow(support, tables));
  const payload = JSON.stringify([
    tables.surfaces.values,
    tables.importPaths.values,
    tables.evidenceSlugs.values,
    tables.availabilities.values,
    tables.fidelities.values,
    tables.assurances.values,
    tables.summarySuffixes.values,
    tables.caveats.values,
    tables.claimKinds.values,
    tables.claimSurfaces.values,
    tables.claimBehaviors.values,
    tables.claimStatuses.values,
    tables.claimEvidence.values,
    tables.claimEvidenceLists.values,
    tables.claims.values,
    rows,
  ]);
  const encoded = brotliBase64(payload);
  return [
    ...sharedHeader('// Source: the central conformance model and its canonical can-i-use-query runtime.', model.supports),
    "import { brotliDecompressSync } from 'node:zlib';",
    "export type FeatureClaimKind = 'runtime-export' | 'type-export' | 'registry-row' | 'rules-construct';",
    'export interface FeatureClaim { id: string; kind: FeatureClaimKind; surface: string; behavior: string; status: string; evidence: readonly string[]; assurance: Assurance; }',
    'export interface FeatureSupport { feature: string; surface: DeveloperSurface; importPaths: readonly string[]; evidenceSlug: string; availability: Availability; fidelity: Fidelity; assurance: Assurance; summary: string; caveats: readonly string[]; claims: readonly FeatureClaim[]; }',
    'export interface ImportEvidence { importPath: string; surface: DeveloperSurface; evidenceSlug: string; }',
    `const ENCODED_SUPPORTS_BR_B64 = ${JSON.stringify(encoded)};`,
    DECODE_CLI_SUPPORTS,
    `export const CONFORMANCE_IMPORT_EVIDENCE: readonly ImportEvidence[] = ${JSON.stringify(model.importEvidence)};`,
    '',
    QUERY_RUNTIME_SOURCE,
    '',
  ].join('\n');
}

/** Stores each distinct value once and hands out its index. Many features
 * share one registry row, so the same caveat text repeats across distant
 * records where gzip cannot see it, and the short enum fields repeat on
 * every row. */
class InternTable<T> {
  readonly values: T[] = [];
  private readonly indexByKey = new Map<string, number>();

  index(value: T): number {
    const key = JSON.stringify(value);
    const known = this.indexByKey.get(key);
    if (known !== undefined) return known;
    const nextIndex = this.values.length;
    this.values.push(value);
    this.indexByKey.set(key, nextIndex);
    return nextIndex;
  }
}

type EncodedSummary = number | string;

/** One support as a positional row. The order here, the generated
 * `SupportRow` type, and `DECODE_SUPPORTS` must agree. */
type SupportRow = [
  feature: string,
  surface: number,
  importPaths: number,
  evidenceSlug: number,
  availability: number,
  fidelity: number,
  assurance: number,
  summary: EncodedSummary,
  caveats: number[],
];

interface SupportTables {
  surfaces: InternTable<string>;
  importPaths: InternTable<readonly string[]>;
  evidenceSlugs: InternTable<string>;
  availabilities: InternTable<string>;
  fidelities: InternTable<string>;
  assurances: InternTable<string>;
  summarySuffixes: InternTable<string>;
  caveats: InternTable<string>;
}

function emptyTables(): SupportTables {
  return {
    surfaces: new InternTable(),
    importPaths: new InternTable(),
    evidenceSlugs: new InternTable(),
    availabilities: new InternTable(),
    fidelities: new InternTable(),
    assurances: new InternTable(),
    summarySuffixes: new InternTable(),
    caveats: new InternTable(),
  };
}

function encodeSummary(
  feature: string,
  summary: string,
  summarySuffixes: InternTable<string>,
): EncodedSummary {
  if (summary.startsWith(feature)) {
    return summarySuffixes.index(summary.slice(feature.length));
  }
  return summary;
}

function toRow(support: FeatureSupport, tables: SupportTables): SupportRow {
  return [
    support.feature,
    tables.surfaces.index(support.surface),
    tables.importPaths.index(support.importPaths),
    tables.evidenceSlugs.index(support.evidenceSlug),
    tables.availabilities.index(support.availability),
    tables.fidelities.index(support.fidelity),
    tables.assurances.index(support.assurance),
    encodeSummary(support.feature, support.summary, tables.summarySuffixes),
    support.caveats.map((caveat) => tables.caveats.index(caveat)),
  ];
}

function tableConstant(name: string, elementType: string, table: InternTable<unknown>): string {
  return `const ${name}: readonly ${elementType}[] = ${JSON.stringify(table.values)};`;
}

const GENERATED_SUPPORT_ROW_TYPE = 'type SupportRow = readonly [feature: string, surface: number, importPaths: number, evidenceSlug: number, availability: number, fidelity: number, assurance: number, summary: number | string, caveats: readonly number[]];';

/** Decodes each row into the same object, with the same key order, that the
 * model holds. Every row gets its own import path and caveat arrays. */
const DECODE_SUPPORTS = [
  'function decodeSummary(feature: string, summary: number | string): string {',
  "  if (typeof summary === 'number') return feature + (SUMMARY_SUFFIXES[summary] ?? '');",
  '  return summary;',
  '}',
  'export const CONFORMANCE_SUPPORTS: readonly BrowserFeatureSupport[] = SUPPORT_ROWS.map(',
  '  ([feature, surface, importPaths, evidenceSlug, availability, fidelity, assurance, summary, caveats]) => ({',
  '    feature,',
  '    surface: SURFACES[surface]!,',
  '    importPaths: [...IMPORT_PATHS[importPaths]!],',
  '    evidenceSlug: EVIDENCE_SLUGS[evidenceSlug]!,',
  '    availability: AVAILABILITY_VALUES[availability]!,',
  '    fidelity: FIDELITY_VALUES[fidelity]!,',
  '    assurance: ASSURANCE_VALUES[assurance]!,',
  '    summary: decodeSummary(feature, summary),',
  '    caveats: caveats.map((index) => CAVEAT_TEXT[index]!),',
  '  }),',
  ');',
].join('\n');

/** Render the deliberately compact browser projection. Claims and their
 * evidence chains stay in the Node projection. Each support is a positional
 * row whose repeated fields point into small tables, and the module decodes
 * the rows back into whole answers. Caveats ship whole, and for a registry
 * row that does not conform they include the row's evidence text. */
export function renderBrowserQuery(model: ConformanceModel): string {
  const tables = emptyTables();
  const rows = model.supports.map((support) => toRow(support, tables));
  return [
    ...sharedHeader('// Source: the central conformance model; claims and their evidence chains remain Node-only.', model.supports),
    'export interface BrowserFeatureSupport { feature: string; surface: DeveloperSurface; importPaths: readonly string[]; evidenceSlug: string; availability: Availability; fidelity: Fidelity; assurance: Assurance; summary: string; caveats: readonly string[]; }',
    tableConstant('SURFACES', 'DeveloperSurface', tables.surfaces),
    tableConstant('IMPORT_PATHS', '(readonly string[])', tables.importPaths),
    tableConstant('EVIDENCE_SLUGS', 'string', tables.evidenceSlugs),
    tableConstant('AVAILABILITY_VALUES', 'Availability', tables.availabilities),
    tableConstant('FIDELITY_VALUES', 'Fidelity', tables.fidelities),
    tableConstant('ASSURANCE_VALUES', 'Assurance', tables.assurances),
    tableConstant('SUMMARY_SUFFIXES', 'string', tables.summarySuffixes),
    tableConstant('CAVEAT_TEXT', 'string', tables.caveats),
    GENERATED_SUPPORT_ROW_TYPE,
    `const SUPPORT_ROWS: readonly SupportRow[] = ${JSON.stringify(rows)};`,
    DECODE_SUPPORTS,
    '',
    QUERY_RUNTIME_SOURCE,
    '',
  ].join('\n');
}
