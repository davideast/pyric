import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RulesEngine } from '../rules-language/load.ts';
import type { LanguageConstruct } from '../rules-language/types.ts';
import type { ConstructCapability } from './rules-language-capability.ts';
import type { ConstructCoverage } from './rules-language-coverage.ts';

export const RULES_SCORE_CLASSIFICATIONS = [
  'conformant',
  'diverged',
  'unknown',
  'acceptance-mismatch',
  'local-unsupported',
  'local-error',
  'unprobeable',
] as const;

export type RulesScoreClassification = typeof RULES_SCORE_CLASSIFICATIONS[number];
export type RulesLocalAcceptance = 'accepted' | 'rejected' | 'unsupported' | 'unprobeable';

export interface ScorecardUniverse {
  hashAlgorithm: 'sha256';
  hash: string;
  denominator: number;
  constructIds: readonly string[];
}

export interface ScorecardScore {
  numerator: number;
  denominator: number;
  ratio: number;
  percent: number;
}

export interface ScorecardAxes {
  productionAcceptance: Readonly<Record<LanguageConstruct['status'], number>>;
  localAcceptance: Readonly<Record<RulesLocalAcceptance, number>>;
  localCapability: Readonly<Record<ConstructCapability['classification'], number>>;
  productionEvidence: Readonly<Record<ConstructCoverage['verdict'], number>>;
}

export type ScorecardCounts = Readonly<Record<RulesScoreClassification, number>>;

export interface BaseConstructFacts {
  productionAcceptance: LanguageConstruct['status'];
  localAcceptance: RulesLocalAcceptance;
  localCapability: ConstructCapability['classification'];
  productionEvidence: ConstructCoverage['verdict'];
  classification: RulesScoreClassification;
  verifiedBy: readonly string[];
  verifiedByRows: readonly string[];
  divergedByRows: readonly string[];
}

export interface ProbeConstructFacts extends BaseConstructFacts {
  productionRejectionSignature?: string;
  localRejectionSignature?: string;
  productionProbeDigest?: string;
  currentProbeDigest?: string;
  acceptanceProbeBound: boolean;
  productionEvaluationAgreement?: boolean;
  localEvaluationAgreement?: boolean;
}

export const SCORECARD_ARRAY_FIELDS: readonly (keyof BaseConstructFacts)[] = [
  'verifiedBy',
  'verifiedByRows',
  'divergedByRows',
];

export const PROBE_SCORECARD_SCALAR_FIELDS: readonly (keyof ProbeConstructFacts)[] = [
  'productionAcceptance',
  'localAcceptance',
  'productionRejectionSignature',
  'localRejectionSignature',
  'localCapability',
  'productionProbeDigest',
  'currentProbeDigest',
  'acceptanceProbeBound',
  'productionEvaluationAgreement',
  'localEvaluationAgreement',
  'productionEvidence',
  'classification',
];

export function extractProbeConstructFacts(construct: ProbeConstructFacts): ProbeConstructFacts {
  const entries: Array<[keyof ProbeConstructFacts, unknown]> = [
    ['productionAcceptance', construct.productionAcceptance],
    ['localAcceptance', construct.localAcceptance],
  ];
  if (construct.productionRejectionSignature) {
    entries.push(['productionRejectionSignature', construct.productionRejectionSignature]);
  }
  if (construct.localRejectionSignature) {
    entries.push(['localRejectionSignature', construct.localRejectionSignature]);
  }
  entries.push(['localCapability', construct.localCapability]);
  if (construct.productionProbeDigest) {
    entries.push(['productionProbeDigest', construct.productionProbeDigest]);
  }
  if (construct.currentProbeDigest) {
    entries.push(['currentProbeDigest', construct.currentProbeDigest]);
  }
  entries.push(['acceptanceProbeBound', construct.acceptanceProbeBound]);
  if (construct.productionEvaluationAgreement !== undefined) {
    entries.push(['productionEvaluationAgreement', construct.productionEvaluationAgreement]);
  }
  if (construct.localEvaluationAgreement !== undefined) {
    entries.push(['localEvaluationAgreement', construct.localEvaluationAgreement]);
  }
  entries.push(
    ['productionEvidence', construct.productionEvidence],
    ['classification', construct.classification],
    ['verifiedBy', construct.verifiedBy],
    ['verifiedByRows', construct.verifiedByRows],
    ['divergedByRows', construct.divergedByRows],
  );
  return Object.fromEntries(entries) as unknown as ProbeConstructFacts;
}

export interface ScorecardBaseline<TFacts extends BaseConstructFacts> {
  schema: string;
  generatedNote: string;
  universe: ScorecardUniverse;
  constructs: Readonly<Record<string, TFacts>>;
}

export interface ScorecardSnapshot<TFacts extends BaseConstructFacts> {
  universe: ScorecardUniverse;
  score: ScorecardScore;
  axes: ScorecardAxes;
  counts: ScorecardCounts;
  constructs: ReadonlyArray<TFacts & { id: string }>;
}

export interface ScorecardBaselineComparison {
  universeChanges: string[];
  factChanges: string[];
  aggregateChanges: string[];
}

export interface ScorecardUpdateResult {
  written: number;
  deleted: number;
  universeUpdated: boolean;
}

export interface CommittedScorecardSummary {
  engine: RulesEngine;
  universe: ScorecardUniverse;
  score: ScorecardScore;
  axes: ScorecardAxes;
  counts: ScorecardCounts;
  constructs: ReadonlyArray<BaseConstructFacts & { id: string }>;
  nonConformantIds: readonly string[];
}

interface UniverseBaselineFile {
  schema: string;
  generatedNote: string;
  hashAlgorithm: 'sha256';
  hash: string;
  denominator: number;
  constructIds: readonly string[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const UNIVERSE_FILE = '_universe.json';

export function scorecardBaselineDir(engine: RulesEngine): string {
  return join(HERE, '..', 'baselines', `${engine}-rules-scorecard`);
}

export function scorecardConstructFilename(id: string): string {
  return `${encodeURIComponent(id)}.json`;
}

export function hasScorecardBaselineDir(dir: string): boolean {
  return existsSync(join(dir, UNIVERSE_FILE));
}

function universeHash(ids: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

function countByValue<T extends string>(
  values: readonly T[],
  universe: readonly T[],
): Record<T, number> {
  const counts = Object.fromEntries(universe.map((key) => [key, 0])) as Record<T, number>;
  for (const value of values) {
    if (value in counts) {
      counts[value] += 1;
    }
  }
  return counts;
}

export function computeBaselineAggregates<TFacts extends BaseConstructFacts>(
  constructIds: readonly string[],
  constructs: Readonly<Record<string, TFacts>>,
): { score: ScorecardScore; axes: ScorecardAxes; counts: ScorecardCounts } {
  const present: TFacts[] = [];
  for (const id of constructIds) {
    const facts = constructs[id];
    if (facts) {
      present.push(facts);
    }
  }
  const counts = countByValue(
    present.map((facts) => facts.classification),
    RULES_SCORE_CLASSIFICATIONS,
  );
  const denominator = present.length;
  const numerator = counts.conformant;
  const score: ScorecardScore = {
    numerator,
    denominator,
    ratio: denominator === 0 ? 0 : numerator / denominator,
    percent: denominator === 0 ? 0 : Math.round((numerator / denominator) * 1000) / 10,
  };
  const axes: ScorecardAxes = {
    productionAcceptance: countByValue(
      present.map((facts) => facts.productionAcceptance),
      ['unprobed', 'accepted', 'rejected', 'unprobeable'],
    ),
    localAcceptance: countByValue(
      present.map((facts) => facts.localAcceptance),
      ['accepted', 'rejected', 'unsupported', 'unprobeable'],
    ),
    localCapability: countByValue(
      present.map((facts) => facts.localCapability),
      ['implemented', 'unsupported', 'error', 'unprobeable'],
    ),
    productionEvidence: countByValue(
      present.map((facts) => facts.productionEvidence),
      ['verified', 'diverged', 'unverified'],
    ),
  };
  return { score, axes, counts };
}

export function loadScorecardBaselineDir<TFacts extends BaseConstructFacts>(
  dir: string,
): ScorecardBaseline<TFacts> {
  const universePath = join(dir, UNIVERSE_FILE);
  if (!existsSync(universePath)) {
    throw new Error(`Missing scorecard universe file: ${universePath}`);
  }
  const rawUniverse = JSON.parse(readFileSync(universePath, 'utf8')) as UniverseBaselineFile;
  if (!Array.isArray(rawUniverse.constructIds) || typeof rawUniverse.hash !== 'string') {
    throw new Error(`Invalid scorecard universe file: ${universePath}`);
  }
  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.json') && file !== UNIVERSE_FILE)
    .sort();
  const entries = files.map((file) => {
    const id = decodeURIComponent(file.slice(0, -'.json'.length));
    const facts = JSON.parse(readFileSync(join(dir, file), 'utf8')) as TFacts;
    return [id, facts] as const;
  });
  const byId = new Map(entries);
  if (byId.size !== entries.length) {
    throw new Error(`Duplicate construct identities in ${dir}`);
  }
  return {
    schema: rawUniverse.schema,
    generatedNote: rawUniverse.generatedNote,
    universe: {
      hashAlgorithm: rawUniverse.hashAlgorithm,
      hash: rawUniverse.hash,
      denominator: rawUniverse.denominator,
      constructIds: rawUniverse.constructIds,
    },
    constructs: Object.fromEntries(entries),
  };
}

export function writeScorecardBaselineDir<TFacts extends BaseConstructFacts>(
  dir: string,
  baseline: ScorecardBaseline<TFacts>,
): ScorecardUpdateResult {
  mkdirSync(dir, { recursive: true });
  const universePayload: UniverseBaselineFile = {
    schema: baseline.schema,
    generatedNote: baseline.generatedNote,
    hashAlgorithm: baseline.universe.hashAlgorithm,
    hash: baseline.universe.hash,
    denominator: baseline.universe.denominator,
    constructIds: baseline.universe.constructIds,
  };
  const nextUniverseJson = `${JSON.stringify(universePayload, null, 2)}\n`;
  const universePath = join(dir, UNIVERSE_FILE);
  let universeUpdated = false;
  if (!existsSync(universePath) || readFileSync(universePath, 'utf8') !== nextUniverseJson) {
    writeFileSync(universePath, nextUniverseJson, 'utf8');
    universeUpdated = true;
  }

  const expectedFiles = new Set<string>();
  let written = 0;
  for (const id of baseline.universe.constructIds) {
    const facts = baseline.constructs[id];
    if (!facts) {
      throw new Error(`Cannot write scorecard baseline: missing facts for ${id}`);
    }
    const file = scorecardConstructFilename(id);
    expectedFiles.add(file);
    const filePath = join(dir, file);
    const nextJson = `${JSON.stringify(facts, null, 2)}\n`;
    if (!existsSync(filePath) || readFileSync(filePath, 'utf8') !== nextJson) {
      writeFileSync(filePath, nextJson, 'utf8');
      written += 1;
    }
  }

  let deleted = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json') || file === UNIVERSE_FILE) continue;
    if (!expectedFiles.has(file)) {
      unlinkSync(join(dir, file));
      deleted += 1;
    }
  }

  return { written, deleted, universeUpdated };
}

export function compareConstructScorecardBaseline<TFacts extends BaseConstructFacts>(
  baseline: ScorecardBaseline<TFacts>,
  current: ScorecardSnapshot<TFacts>,
  scalarFields: readonly (keyof TFacts)[],
  arrayFields: readonly (keyof TFacts)[],
): ScorecardBaselineComparison {
  const universeChanges: string[] = [];
  const factChanges: string[] = [];
  const aggregateChanges: string[] = [];

  const baselineIds = baseline.universe.constructIds;
  const currentIds = current.universe.constructIds;
  const baselineSet = new Set(baselineIds);
  const currentSet = new Set(currentIds);

  const added = currentIds.filter((id) => !baselineSet.has(id));
  const removed = baselineIds.filter((id) => !currentSet.has(id));
  if (added.length > 0) universeChanges.push(`constructs added: ${added.join(', ')}`);
  if (removed.length > 0) universeChanges.push(`constructs removed: ${removed.join(', ')}`);
  if (baseline.universe.denominator !== baselineIds.length) {
    universeChanges.push(
      `baseline denominator ${baseline.universe.denominator} != ${baselineIds.length} constructIds`,
    );
  }
  if (baseline.universe.hash !== universeHash(baselineIds)) {
    universeChanges.push('baseline ordered-universe hash does not match constructIds');
  }
  if (baseline.universe.denominator !== current.universe.denominator) {
    universeChanges.push(`denominator ${baseline.universe.denominator} -> ${current.universe.denominator}`);
  }
  if (baseline.universe.hash !== current.universe.hash) {
    universeChanges.push(`ordered-universe hash ${baseline.universe.hash} -> ${current.universe.hash}`);
  }

  const currentById = new Map(current.constructs.map((construct) => [construct.id, construct]));
  const baselineFactIds = Object.keys(baseline.constructs);
  const baselineFactSet = new Set(baselineFactIds);
  const currentFactSet = new Set(currentById.keys());

  for (const id of baselineIds) {
    if (!baselineFactSet.has(id)) factChanges.push(`${id}: baseline construct facts missing`);
    if (!currentFactSet.has(id)) factChanges.push(`${id}: current construct facts missing`);
  }
  for (const id of baselineFactIds.filter((id) => !baselineSet.has(id)).sort()) {
    factChanges.push(`${id}: baseline construct facts outside universe`);
  }
  for (const id of [...currentFactSet].filter((id) => !currentSet.has(id)).sort()) {
    factChanges.push(`${id}: current construct facts outside universe`);
  }

  for (const id of [...new Set([...baselineIds, ...currentIds])].sort()) {
    const before = baseline.constructs[id];
    const after = currentById.get(id);
    if (!before || !after) continue;
    for (const field of scalarFields) {
      if (before[field] !== after[field]) {
        factChanges.push(`${id}: ${String(field)} ${String(before[field])} -> ${String(after[field])}`);
      }
    }
    for (const field of arrayFields) {
      const beforeJson = JSON.stringify(before[field]);
      const afterJson = JSON.stringify(after[field]);
      if (beforeJson !== afterJson) {
        factChanges.push(`${id}: ${String(field)} ${beforeJson} -> ${afterJson}`);
      }
    }
  }

  const baselineAggregates = computeBaselineAggregates(baselineIds, baseline.constructs);
  if (JSON.stringify(baselineAggregates.score) !== JSON.stringify(current.score)) {
    aggregateChanges.push(
      `score ${baselineAggregates.score.numerator}/${baselineAggregates.score.denominator} ` +
      `(${baselineAggregates.score.percent}%) -> ` +
      `${current.score.numerator}/${current.score.denominator} (${current.score.percent}%)`,
    );
  }
  if (JSON.stringify(baselineAggregates.axes) !== JSON.stringify(current.axes)) {
    aggregateChanges.push('per-axis counts changed');
  }
  if (JSON.stringify(baselineAggregates.counts) !== JSON.stringify(current.counts)) {
    aggregateChanges.push('classification counts changed');
  }

  return { universeChanges, factChanges, aggregateChanges };
}

export function readCommittedScorecardSummary(engine: RulesEngine): CommittedScorecardSummary {
  const dir = scorecardBaselineDir(engine);
  const baseline = loadScorecardBaselineDir<BaseConstructFacts>(dir);
  const ids = baseline.universe.constructIds;
  const expectedSet = new Set(ids);
  const factIds = Object.keys(baseline.constructs);

  const missing = ids.filter((id) => !(id in baseline.constructs));
  if (missing.length > 0) {
    throw new Error(`Committed ${engine} scorecard is missing construct facts: ${missing.join(', ')}`);
  }
  const extra = factIds.filter((id) => !expectedSet.has(id));
  if (extra.length > 0) {
    throw new Error(`Committed ${engine} scorecard has out-of-universe constructs: ${extra.join(', ')}`);
  }
  if (baseline.universe.denominator !== ids.length) {
    throw new Error(`Committed ${engine} scorecard denominator mismatch`);
  }

  const { score, axes, counts } = computeBaselineAggregates(ids, baseline.constructs);
  const constructs = ids.map((id) => ({ id, ...baseline.constructs[id]! }));
  const nonConformantIds = constructs
    .filter((construct) => construct.classification !== 'conformant')
    .map((construct) => construct.id);

  return {
    engine,
    universe: baseline.universe,
    score,
    axes,
    counts,
    constructs,
    nonConformantIds,
  };
}
