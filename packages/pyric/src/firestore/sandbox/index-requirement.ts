/**
 * Firestore query and aggregation index requirement analysis.
 *
 * Implements standard Firestore sparse-index lookup and zigzag merge rules
 * against automatic single-field indexes, field-override exemptions, and
 * configured composite indexes. Used by the in-page sandbox, worker/Node
 * hosts (via runQuery/silentReadCollection), and `analyzeIndexQuery` for the
 * dev chip. Never inspects query operand values or cursors.
 */
import type { IndexesConfig, IndexesConfigEntry, IndexField, IndexFieldOrder } from '../../indexes/types.js';
import {
  INDEX_KEY_FIELD as KEY_FIELD,
  buildEffectiveIndexes,
  compareCanonicalFields,
  hasAutomaticIndex,
  normalizeIndexField,
  type EffectiveIndex,
  type IndexSegment,
} from './index-config-resolve.js';

export { canonicalIndexFieldPath, hasAutomaticIndex, normalizeIndexField, parseIndexFieldSegments } from './index-config-resolve.js';

export interface IndexFilterLeaf { field: string; op: string }
export interface IndexOrder { field: string; direction: 'asc' | 'desc' }
export interface IndexVectorSpec { field: string; dimension: number }

/** Normalized, operand-free query shape accepted by {@link evaluateIndexRequirement}. */
export interface IndexRequirementQuery {
  collectionGroup: string;
  queryScope: 'COLLECTION' | 'COLLECTION_GROUP';
  /** Flat ANDed leaves when `disjunctions` is absent; flattened display leaves otherwise. */
  filters: IndexFilterLeaf[];
  /** DNF conjunction arms when the query contains an OR composite filter. */
  disjunctions?: IndexFilterLeaf[][];
  orders: IndexOrder[];
  /** Distinct sum/average fields when analyzing an aggregation; `[]` for count-only. */
  aggregateFields?: string[];
  limitToLast?: boolean;
  hasCursor?: boolean;
  vector?: IndexVectorSpec;
  unsupported?: string;
}

export type IndexRequirementResult =
  | { status: 'covered'; basis: 'automatic' | 'configured' }
  | { status: 'missing-composite'; index: IndexesConfigEntry }
  | { status: 'missing-single-field'; index: IndexesConfigEntry; reason: string }
  | { status: 'unsupported'; reason: string };

const EQ_OPS = new Set(['==', 'in']);
const ARRAY_OPS = new Set(['array-contains', 'array-contains-any']);
const INEQ_OPS = new Set(['<', '<=', '>', '>=', '!=', 'not-in']);
const VALID_OPS = new Set([...EQ_OPS, ...ARRAY_OPS, ...INEQ_OPS]);
const MAX_DNF_ARMS = 30;

interface DirOrder { readonly field: string; readonly order: IndexFieldOrder }

interface ArmInfo {
  readonly eq: ReadonlySet<string>;
  readonly contains: ReadonlySet<string>;
  readonly ineq: ReadonlySet<string>;
  readonly nameEq: boolean;
  readonly atoms: readonly string[];
}

function flipOrder(order: IndexFieldOrder): IndexFieldOrder {
  return order === 'DESCENDING' ? 'ASCENDING' : 'DESCENDING';
}

function classifyArm(leaves: readonly IndexFilterLeaf[]): ArmInfo {
  const eq = new Set<string>();
  const contains = new Set<string>();
  const ineq = new Set<string>();
  let nameEq = false;
  for (const leaf of leaves) {
    if (EQ_OPS.has(leaf.op)) {
      if (leaf.field === KEY_FIELD) nameEq = true;
      else eq.add(leaf.field);
    } else if (ARRAY_OPS.has(leaf.op)) {
      contains.add(leaf.field);
    } else if (INEQ_OPS.has(leaf.op) && leaf.field !== KEY_FIELD) {
      ineq.add(leaf.field);
    }
  }
  const atoms = [...[...eq].map((f) => `eq:${f}`), ...[...contains].map((f) => `ac:${f}`)];
  return { eq, contains, ineq, nameEq, atoms };
}

function consumeAtomPrefix(segments: readonly IndexSegment[], arm: ArmInfo): { index: number; covered: Set<string> } {
  const covered = new Set<string>();
  let i = 0;
  while (i < segments.length) {
    const seg = segments[i]!;
    if (seg.mode === 'CONTAINS' && arm.contains.has(seg.field)) {
      covered.add(`ac:${seg.field}`);
      i += 1;
    } else if (seg.mode !== 'CONTAINS' && seg.field !== KEY_FIELD && arm.eq.has(seg.field)) {
      covered.add(`eq:${seg.field}`);
      i += 1;
    } else {
      break;
    }
  }
  return { index: i, covered };
}

function matchesSuffixExactly(
  segments: readonly IndexSegment[],
  start: number,
  suffix: readonly DirOrder[],
  ignoreTrailingName: boolean,
): boolean {
  let end = segments.length;
  if (ignoreTrailingName && end > start && segments[end - 1]!.field === KEY_FIELD && segments[end - 1]!.mode !== 'CONTAINS') {
    end -= 1;
  }
  if (end - start !== suffix.length) return false;
  for (let offset = 0; offset < suffix.length; offset += 1) {
    const seg = segments[start + offset]!;
    const req = suffix[offset]!;
    if (seg.field !== req.field || seg.mode !== req.order) return false;
  }
  return true;
}

function coverBasis(
  atoms: readonly string[],
  candidates: ReadonlyArray<{ covered: ReadonlySet<string>; basis: 'automatic' | 'configured' }>,
): 'automatic' | 'configured' | null {
  if (atoms.length === 0) {
    if (candidates.some((c) => c.basis === 'configured')) return 'configured';
    return candidates.length > 0 ? 'automatic' : null;
  }
  let usedConfigured = false;
  for (const atom of atoms) {
    const providers = candidates.filter((c) => c.covered.has(atom));
    if (providers.length === 0) return null;
    if (providers.some((c) => c.basis === 'configured')) usedConfigured = true;
  }
  return usedConfigured ? 'configured' : 'automatic';
}

function armCoveredBySuffix(
  indexes: readonly EffectiveIndex[],
  arm: ArmInfo,
  normalizedOrders: readonly DirOrder[],
): 'automatic' | 'configured' | null {
  const ignoreTrailingName = arm.nameEq;
  const suffix = normalizedOrders.filter((o) => !arm.eq.has(o.field) && !(ignoreTrailingName && o.field === KEY_FIELD));
  const candidates: Array<{ covered: Set<string>; basis: 'automatic' | 'configured' }> = [];
  for (const idx of indexes) {
    const prefix = consumeAtomPrefix(idx.segments, arm);
    if (matchesSuffixExactly(idx.segments, prefix.index, suffix, ignoreTrailingName)) {
      candidates.push({ covered: prefix.covered, basis: idx.basis });
    }
  }
  return coverBasis(arm.atoms, candidates);
}

/** Cursor-free single-conjunction aggregates do not pin order/direction of implicit ranges or aggregate fields. */
function armCoveredFlexibleAggregate(
  indexes: readonly EffectiveIndex[],
  arm: ArmInfo,
  fixedOrders: readonly DirOrder[],
  aggFields: readonly string[],
): 'automatic' | 'configured' | null {
  const fixed = fixedOrders.filter((o) => !arm.eq.has(o.field) && !(arm.nameEq && o.field === KEY_FIELD));
  const fixedSet = new Set(fixed.map((o) => o.field));
  const unordered = new Set<string>();
  for (const field of [...arm.ineq, ...aggFields]) {
    if (field !== KEY_FIELD && !arm.eq.has(field) && !fixedSet.has(field)) unordered.add(field);
  }
  const hasExplicitName = fixedSet.has(KEY_FIELD);
  const bySuffix = new Map<string, Array<{ covered: Set<string>; basis: 'automatic' | 'configured' }>>();
  for (const idx of indexes) {
    const prefix = consumeAtomPrefix(idx.segments, arm);
    const tail = idx.segments.slice(prefix.index);
    if (tail.some((seg) => seg.mode === 'CONTAINS') || tail.length < fixed.length) continue;
    let ok = true;
    for (let i = 0; i < fixed.length; i += 1) {
      if (tail[i]!.field !== fixed[i]!.field || tail[i]!.mode !== fixed[i]!.order) { ok = false; break; }
    }
    if (!ok) continue;
    const rest = tail.slice(fixed.length);
    let end = rest.length;
    if (!hasExplicitName && end > 0 && rest[end - 1]!.field === KEY_FIELD) end -= 1;
    if (end !== unordered.size) continue;
    const seen = new Set<string>();
    for (let i = 0; i < end; i += 1) {
      const f = rest[i]!.field;
      if (!unordered.has(f) || seen.has(f)) { ok = false; break; }
      seen.add(f);
    }
    if (!ok) continue;
    const key = tail.map((seg) => `${seg.field}:${seg.mode}`).join('\0');
    const bucket = bySuffix.get(key) ?? [];
    bucket.push({ covered: prefix.covered, basis: idx.basis });
    bySuffix.set(key, bucket);
  }
  let best: 'automatic' | 'configured' | null = null;
  for (const bucket of bySuffix.values()) {
    const basis = coverBasis(arm.atoms, bucket);
    if (basis === 'configured') return 'configured';
    if (basis === 'automatic') best = 'automatic';
  }
  return best;
}

/** For cursor-free OR aggregates, also accept any implicit tail order projected from available indexes. */
function orAggregateTailCandidates(
  indexes: readonly EffectiveIndex[],
  explicit: readonly DirOrder[],
  allIneq: ReadonlySet<string>,
  aggFields: readonly string[],
  defaultOrders: readonly DirOrder[],
): DirOrder[][] {
  const explicitSet = new Set(explicit.map((o) => o.field));
  const unordered = new Set<string>();
  for (const f of [...allIneq, ...aggFields]) {
    if (f !== KEY_FIELD && !explicitSet.has(f)) unordered.add(f);
  }
  const hasExplicitName = explicitSet.has(KEY_FIELD);
  const candidates: DirOrder[][] = [[...defaultOrders]];
  const seenKeys = new Set([defaultOrders.map((o) => `${o.field}:${o.order}`).join('\0')]);
  const add = (orders: DirOrder[]): void => {
    const key = orders.map((o) => `${o.field}:${o.order}`).join('\0');
    if (!seenKeys.has(key)) { seenKeys.add(key); candidates.push(orders); }
  };
  if (unordered.size === 0 && !hasExplicitName) {
    add([...explicit, { field: KEY_FIELD, order: 'DESCENDING' }]);
    return candidates;
  }
  for (const idx of indexes) {
    const picked: DirOrder[] = [];
    const pickedSet = new Set<string>();
    let nameOrder: IndexFieldOrder = 'ASCENDING';
    for (const seg of idx.segments) {
      if (seg.mode === 'CONTAINS') continue;
      if (seg.field === KEY_FIELD) { nameOrder = seg.mode; continue; }
      if (unordered.has(seg.field) && !pickedSet.has(seg.field)) {
        pickedSet.add(seg.field);
        picked.push({ field: seg.field, order: seg.mode });
      }
    }
    if (picked.length !== unordered.size) continue;
    const built = [...explicit, ...picked];
    if (!hasExplicitName) built.push({ field: KEY_FIELD, order: nameOrder });
    add(built);
  }
  return candidates;
}

function dedupExplicitOrders(orders: readonly IndexOrder[], flip = false): DirOrder[] {
  const out: DirOrder[] = [];
  const seen = new Set<string>();
  for (const order of orders) {
    if (seen.has(order.field)) continue;
    seen.add(order.field);
    const base: IndexFieldOrder = order.direction === 'desc' ? 'DESCENDING' : 'ASCENDING';
    out.push({ field: order.field, order: flip ? flipOrder(base) : base });
  }
  return out;
}

function buildNormalizedOrders(
  explicit: readonly DirOrder[],
  allIneq: ReadonlySet<string>,
  extraAgg: readonly string[],
  limitToLast: boolean,
): DirOrder[] {
  const out = [...explicit];
  const seen = new Set(out.map((o) => o.field));
  const lastOrder = explicit.at(-1)?.order ?? 'ASCENDING';
  for (const field of [...allIneq].filter((f) => f !== KEY_FIELD && !seen.has(f)).sort(compareCanonicalFields)) {
    seen.add(field);
    out.push({ field, order: lastOrder });
  }
  for (const field of [...new Set(extraAgg)].filter((f) => f !== KEY_FIELD && !seen.has(f)).sort(compareCanonicalFields)) {
    seen.add(field);
    out.push({ field, order: 'ASCENDING' });
  }
  const tailOrder = out.at(-1)?.order ?? 'ASCENDING';
  if (!seen.has(KEY_FIELD)) out.push({ field: KEY_FIELD, order: tailOrder });
  return limitToLast ? out.map((entry) => ({ field: entry.field, order: flipOrder(entry.order) })) : out;
}

function suggestedFields(arm: ArmInfo, normalizedOrders: readonly DirOrder[]): IndexField[] {
  const fields: IndexField[] = [];
  for (const fieldPath of [...arm.eq].sort(compareCanonicalFields)) fields.push({ fieldPath, order: 'ASCENDING' });
  for (const fieldPath of [...arm.contains].sort(compareCanonicalFields)) fields.push({ fieldPath, arrayConfig: 'CONTAINS' });
  for (const entry of normalizedOrders) {
    if (arm.eq.has(entry.field) || (arm.nameEq && entry.field === KEY_FIELD)) continue;
    fields.push({ fieldPath: entry.field, order: entry.order });
  }
  const last = fields.at(-1);
  if (last && last.fieldPath === KEY_FIELD && last.order !== undefined) {
    let prevOrder: IndexFieldOrder = 'ASCENDING';
    for (let i = fields.length - 2; i >= 0; i -= 1) {
      if (fields[i]!.order !== undefined) { prevOrder = fields[i]!.order!; break; }
    }
    if (fields.length === 1 || last.order === prevOrder) {
      fields.pop();
    } else if (fields.length === 2 && fields[0]!.order !== undefined && arm.eq.has(fields[0]!.fieldPath)) {
      fields[0] = { fieldPath: fields[0]!.fieldPath, order: last.order };
      fields.pop();
    }
  }
  return fields;
}

function missingForArm(
  config: IndexesConfig,
  query: NormalizedQuery,
  arm: ArmInfo,
  normalizedOrders: readonly DirOrder[],
): IndexRequirementResult {
  const fields = suggestedFields(arm, normalizedOrders);
  const index: IndexesConfigEntry = { collectionGroup: query.collectionGroup, queryScope: query.queryScope, fields };
  if (fields.length <= 1) {
    return { status: 'missing-single-field', index, reason: 'This query needs a single-field index. Review its field override.' };
  }
  const nonNameSuffix = normalizedOrders.filter((o) => o.field !== KEY_FIELD && !arm.eq.has(o.field));
  const nameOrder = normalizedOrders.find((o) => o.field === KEY_FIELD)?.order ?? 'ASCENDING';
  const containsCompatible = arm.contains.size === 0 || nameOrder === 'ASCENDING';
  if (query.queryScope === 'COLLECTION' && nonNameSuffix.length === 0 && containsCompatible) {
    const reason = 'A field used by this query has no matching single-field index. Review its field override.';
    for (const fieldPath of [...arm.eq].sort(compareCanonicalFields)) {
      if (!hasAutomaticIndex(config, query.collectionGroup, query.queryScope, fieldPath, nameOrder)) {
        return { status: 'missing-single-field', reason, index: { ...index, fields: [{ fieldPath, order: nameOrder }] } };
      }
    }
    for (const fieldPath of [...arm.contains].sort(compareCanonicalFields)) {
      if (!hasAutomaticIndex(config, query.collectionGroup, query.queryScope, fieldPath, 'CONTAINS')) {
        return { status: 'missing-single-field', reason, index: { ...index, fields: [{ fieldPath, arrayConfig: 'CONTAINS' }] } };
      }
    }
  }
  return { status: 'missing-composite', index };
}

interface NormalizedQuery {
  collectionGroup: string;
  queryScope: 'COLLECTION' | 'COLLECTION_GROUP';
  arms: IndexFilterLeaf[][];
  hasOr: boolean;
  orders: IndexOrder[];
  aggregateFields?: string[];
  limitToLast: boolean;
  hasCursor: boolean;
  vector?: IndexVectorSpec;
}

function normalizeQuery(query: IndexRequirementQuery): NormalizedQuery | { unsupported: string } {
  if (query.unsupported) return { unsupported: query.unsupported };
  if (!query.collectionGroup || query.collectionGroup.includes('/')) {
    return { unsupported: 'This query targets an invalid collection group.' };
  }
  if (query.queryScope !== 'COLLECTION' && query.queryScope !== 'COLLECTION_GROUP') {
    return { unsupported: 'This query scope cannot be checked.' };
  }
  const rawArms = query.disjunctions && query.disjunctions.length > 0 ? query.disjunctions : [query.filters];
  if (rawArms.length > MAX_DNF_ARMS) return { unsupported: "This query exceeds the index checker's disjunction limit." };
  const arms: IndexFilterLeaf[][] = [];
  for (const arm of rawArms) {
    const out: IndexFilterLeaf[] = [];
    for (const leaf of arm) {
      if (!VALID_OPS.has(leaf.op)) return { unsupported: 'This filter combination cannot be checked yet.' };
      const field = normalizeIndexField(leaf.field);
      if (field === null) return { unsupported: 'This query contains an invalid field path.' };
      if (field === KEY_FIELD && ARRAY_OPS.has(leaf.op)) return { unsupported: 'Array membership on documentId() is not supported.' };
      out.push({ field, op: leaf.op });
    }
    arms.push(out);
  }
  const orders: IndexOrder[] = [];
  for (const order of query.orders) {
    if (order.direction !== 'asc' && order.direction !== 'desc') return { unsupported: 'This sort order cannot be checked yet.' };
    const field = normalizeIndexField(order.field);
    if (field === null) return { unsupported: 'This query contains an invalid field path.' };
    orders.push({ field, direction: order.direction });
  }
  let aggregateFields: string[] | undefined;
  if (query.aggregateFields !== undefined) {
    const seen = new Set<string>();
    for (const raw of query.aggregateFields) {
      const field = normalizeIndexField(raw);
      if (field === null || field === KEY_FIELD) return { unsupported: 'This aggregation field cannot be checked yet.' };
      seen.add(field);
    }
    aggregateFields = [...seen];
  }
  let vector: IndexVectorSpec | undefined;
  if (query.vector !== undefined) {
    const field = normalizeIndexField(query.vector.field);
    if (field === null || field === KEY_FIELD || !Number.isInteger(query.vector.dimension) || query.vector.dimension <= 0) {
      return { unsupported: 'This vector query cannot be checked yet.' };
    }
    vector = { field, dimension: query.vector.dimension };
  }
  return {
    collectionGroup: query.collectionGroup, queryScope: query.queryScope, arms,
    hasOr: Boolean(query.disjunctions && query.disjunctions.length > 1),
    orders, aggregateFields, limitToLast: query.limitToLast === true, hasCursor: query.hasCursor === true, vector,
  };
}

function evaluateVector(query: NormalizedQuery, config: IndexesConfig): IndexRequirementResult {
  const vector = query.vector!;
  for (const armLeaves of query.arms) {
    const arm = classifyArm(armLeaves);
    const directional = new Set<string>([...arm.eq, ...arm.ineq]);
    const matched = config.indexes.some((entry) => {
      if (entry.collectionGroup !== query.collectionGroup || entry.queryScope !== query.queryScope) return false;
      const last = entry.fields.at(-1);
      if (!last || typeof last.fieldPath !== 'string' || !last.vectorConfig) return false;
      if (normalizeIndexField(last.fieldPath) !== vector.field || last.vectorConfig.dimension !== vector.dimension) return false;
      const seenDir = new Set<string>();
      const seenAc = new Set<string>();
      for (const field of entry.fields.slice(0, -1)) {
        if (!field || field.vectorConfig || typeof field.fieldPath !== 'string') return false;
        const norm = normalizeIndexField(field.fieldPath);
        if (norm === null || norm === KEY_FIELD) return false;
        if (field.arrayConfig === 'CONTAINS' && field.order === undefined) {
          if (!arm.contains.has(norm)) return false;
          seenAc.add(norm);
        } else if ((field.order === 'ASCENDING' || field.order === 'DESCENDING') && field.arrayConfig === undefined) {
          if (!directional.has(norm)) return false;
          seenDir.add(norm);
        } else {
          return false;
        }
      }
      return seenDir.size === directional.size && seenAc.size === arm.contains.size;
    });
    if (!matched) {
      const fields: IndexField[] = [
        ...[...directional].sort(compareCanonicalFields).map((fieldPath) => ({ fieldPath, order: 'ASCENDING' as const })),
        ...[...arm.contains].sort(compareCanonicalFields).map((fieldPath) => ({ fieldPath, arrayConfig: 'CONTAINS' as const })),
        { fieldPath: vector.field, vectorConfig: { dimension: vector.dimension, flat: {} } },
      ];
      return { status: 'missing-composite', index: { collectionGroup: query.collectionGroup, queryScope: query.queryScope, fields } };
    }
  }
  return { status: 'covered', basis: 'configured' };
}

export function evaluateIndexRequirement(input: IndexRequirementQuery, config: IndexesConfig): IndexRequirementResult {
  const normalized = normalizeQuery(input);
  if ('unsupported' in normalized) return { status: 'unsupported', reason: normalized.unsupported };
  if (normalized.vector !== undefined) return evaluateVector(normalized, config);

  const armInfos = normalized.arms.map(classifyArm);
  if (armInfos.some((arm) => arm.contains.size > 1)) {
    return { status: 'unsupported', reason: 'A query arm cannot combine multiple array-contains fields.' };
  }
  const allIneq = new Set<string>();
  const touched = new Set<string>(normalized.aggregateFields ?? []);
  for (const order of normalized.orders) touched.add(order.field);
  for (const arm of armInfos) {
    for (const f of arm.eq) touched.add(f);
    for (const f of arm.contains) touched.add(f);
    for (const f of arm.ineq) { touched.add(f); allIneq.add(f); }
  }

  const indexes = buildEffectiveIndexes(config, normalized.collectionGroup, normalized.queryScope, touched);
  const explicit = dedupExplicitOrders(normalized.orders);
  const aggFields = normalized.aggregateFields;
  const normalizedOrders = buildNormalizedOrders(explicit, allIneq, aggFields ?? [], normalized.limitToLast);
  const flexible = aggFields !== undefined && !normalized.hasCursor;

  if (flexible && !normalized.hasOr) {
    const fixed = normalized.limitToLast ? dedupExplicitOrders(normalized.orders, true) : explicit;
    const basis = armCoveredFlexibleAggregate(indexes, armInfos[0]!, fixed, aggFields);
    if (basis !== null) return { status: 'covered', basis };
    return missingForArm(config, normalized, armInfos[0]!, normalizedOrders);
  }

  if (flexible && normalized.hasOr) {
    const fixed = normalized.limitToLast ? dedupExplicitOrders(normalized.orders, true) : explicit;
    let best: 'automatic' | 'configured' | null = null;
    for (const candidate of orAggregateTailCandidates(indexes, fixed, allIneq, aggFields, normalizedOrders)) {
      let usedConfigured = false;
      let ok = true;
      for (const arm of armInfos) {
        const basis = armCoveredBySuffix(indexes, arm, candidate);
        if (basis === null) { ok = false; break; }
        if (basis === 'configured') usedConfigured = true;
      }
      if (ok) {
        if (usedConfigured) return { status: 'covered', basis: 'configured' };
        best = 'automatic';
      }
    }
    if (best !== null) return { status: 'covered', basis: best };
  }

  let usedConfigured = false;
  for (const arm of armInfos) {
    const basis = armCoveredBySuffix(indexes, arm, normalizedOrders);
    if (basis === null) return missingForArm(config, normalized, arm, normalizedOrders);
    if (basis === 'configured') usedConfigured = true;
  }
  return { status: 'covered', basis: usedConfigured ? 'configured' : 'automatic' };
}

type MissingResult = Extract<IndexRequirementResult, { status: 'missing-composite' | 'missing-single-field' }>;

/** Deterministic error message matching production's `failed-precondition` phrasing. */
export function missingIndexErrorMessage(result: MissingResult): string {
  const label = result.status === 'missing-single-field' ? 'field override' : 'composite index';
  return `The query requires an index. Add the ${label} to firestore.indexes.json (or run \`pyric firestore indexes generate <source-dir>\`): ${JSON.stringify(result.index)}`;
}

export function missingIndexWarningMessage(result: MissingResult, databaseId?: string): string {
  const dbNote = databaseId && databaseId !== '(default)' ? ` on database "${databaseId}"` : '';
  const action = result.status === 'missing-single-field'
    ? 'add a `fieldOverrides` entry to `firestore.indexes.json` and reference it from `firebase.json` (run `pyric firestore indexes generate <source-dir>` for composite indexes)'
    : 'run `pyric firestore indexes generate <source-dir>` and reference `firestore.indexes.json` from `firebase.json`';
  return `[pyric/firestore] The query${dbNote} requires an index in production, but no firestore.indexes.json is configured for this sandbox so pyric ran it. To catch this as failed-precondition, ${action}. Required: ${JSON.stringify(result.index)}`;
}
