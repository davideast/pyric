import {
  canonicalIndexFieldPath,
  evaluateIndexRequirement,
  type IndexFilterLeaf,
  type IndexOrder,
  type IndexRequirementQuery,
} from '../firestore/sandbox/index-requirement.js';
import type { IndexesConfig, IndexesConfigEntry } from './types.js';

/** Index diagnostics contain field names and operators, never query operands. */
export interface IndexQuery extends IndexRequirementQuery {
  filters: IndexFilterLeaf[];
  orders: IndexOrder[];
}

export interface CaptureIndexQueryOptions {
  readonly aggregateFields?: readonly string[];
  readonly limitToLast?: boolean;
  readonly hasCursor?: boolean;
}

export type IndexFinding =
  | { status: 'covered'; basis: 'automatic' | 'configured' }
  | { status: 'missing'; index: IndexesConfigEntry }
  | { status: 'unavailable'; reason: string; index?: IndexesConfigEntry };

const MAX_DEPTH = 12;
const MAX_LEAVES = 64;
const MAX_ARMS = 30;
const LIMITS_MSG = 'This query exceeds the index checker’s supported limits.';
const UNSUPPORTED_FILTER_MSG = 'This query uses a filter the index checker does not support yet.';

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readEntryField(entry: Record<string, unknown>): string | undefined {
  if (Array.isArray(entry.fieldSegments) && entry.fieldSegments.length > 0 && entry.fieldSegments.every((seg) => typeof seg === 'string' && seg.length > 0)) {
    return canonicalIndexFieldPath(entry.fieldSegments as string[]);
  }
  return typeof entry.field === 'string' ? entry.field : undefined;
}

type FilterTree =
  | { kind: 'where'; leaf: IndexFilterLeaf }
  | { kind: 'and' | 'or'; filters: FilterTree[] };

function parseFilter(input: unknown, depth: number, query: IndexQuery, budget: { nodes: number }): FilterTree | null {
  budget.nodes += 1;
  const entry = object(input);
  if (!entry || depth > MAX_DEPTH || query.filters.length >= MAX_LEAVES || budget.nodes > MAX_LEAVES * 4) {
    query.unsupported = LIMITS_MSG;
    return null;
  }
  if ((entry.kind === 'and' || entry.kind === 'or') && Array.isArray(entry.filters)) {
    if (entry.filters.length > MAX_LEAVES) {
      query.unsupported = LIMITS_MSG;
      return null;
    }
    const filters: FilterTree[] = [];
    for (const child of entry.filters) {
      const parsed = parseFilter(child, depth + 1, query, budget);
      if (parsed === null) return null;
      filters.push(parsed);
    }
    return { kind: entry.kind, filters };
  }
  const field = readEntryField(entry);
  if (entry.kind !== 'where' || field === undefined || typeof entry.op !== 'string') {
    query.unsupported = UNSUPPORTED_FILTER_MSG;
    return null;
  }
  const leaf: IndexFilterLeaf = { field, op: entry.op };
  query.filters.push(leaf);
  return { kind: 'where', leaf };
}

function hasOrNode(node: FilterTree): boolean {
  if (node.kind === 'or') return true;
  if (node.kind === 'and') return node.filters.some(hasOrNode);
  return false;
}

function expandAnd(nodes: readonly FilterTree[]): IndexFilterLeaf[][] | null {
  let arms: IndexFilterLeaf[][] = [[]];
  for (const node of nodes) {
    const choices = expandNode(node);
    if (choices === null) return null;
    const next: IndexFilterLeaf[][] = [];
    for (const prefix of arms) {
      for (const choice of choices) {
        if (next.length >= MAX_ARMS || prefix.length + choice.length > MAX_LEAVES) return null;
        next.push([...prefix, ...choice]);
      }
    }
    arms = next;
  }
  return arms;
}

function expandNode(node: FilterTree): IndexFilterLeaf[][] | null {
  if (node.kind === 'where') return [[node.leaf]];
  if (node.kind === 'and') return expandAnd(node.filters);
  if (node.filters.length === 0) return [[]];
  const arms: IndexFilterLeaf[][] = [];
  for (const child of node.filters) {
    const choices = expandNode(child);
    if (choices === null) return null;
    for (const choice of choices) {
      if (arms.length >= MAX_ARMS) return null;
      arms.push(choice);
    }
  }
  return arms;
}

/** Adapters supply captured descriptors; values/cursors are deliberately never read. */
export function captureIndexQuery(
  path: string,
  group: boolean,
  filters: readonly unknown[],
  orders: readonly unknown[],
  options?: CaptureIndexQueryOptions,
): IndexQuery {
  const query: IndexQuery = {
    collectionGroup: path.split('/').filter(Boolean).at(-1) ?? '',
    queryScope: group ? 'COLLECTION_GROUP' : 'COLLECTION',
    filters: [],
    orders: [],
  };
  const parsed: FilterTree[] = [];
  const budget = { nodes: 0 };
  for (const entry of filters) {
    const node = parseFilter(entry, 0, query, budget);
    if (node === null) break;
    parsed.push(node);
  }
  if (!query.unsupported && parsed.some(hasOrNode)) {
    const arms = expandAnd(parsed);
    if (arms === null) query.unsupported = LIMITS_MSG;
    else query.disjunctions = arms;
  }
  for (const input of orders.slice(0, MAX_LEAVES)) {
    const entry = object(input);
    const field = entry ? readEntryField(entry) : undefined;
    if (!entry || field === undefined || (entry.direction !== 'asc' && entry.direction !== 'desc')) {
      query.unsupported = 'This sort order cannot be checked yet.';
      continue;
    }
    query.orders.push({ field, direction: entry.direction });
  }
  if (orders.length > MAX_LEAVES) query.unsupported = LIMITS_MSG;
  if (options?.aggregateFields !== undefined) {
    if (options.aggregateFields.length > MAX_LEAVES || options.aggregateFields.some((f) => typeof f !== 'string')) {
      query.unsupported = LIMITS_MSG;
    } else {
      query.aggregateFields = [...new Set(options.aggregateFields)];
    }
  }
  if (options?.limitToLast === true) query.limitToLast = true;
  if (options?.hasCursor === true) query.hasCursor = true;
  return query;
}

function hasOneIndexMode(field: Record<string, unknown>): boolean {
  const modes = [field.order, field.arrayConfig, field.vectorConfig].filter((value) => value !== undefined);
  if (modes.length !== 1) return false;
  return field.order === 'ASCENDING' || field.order === 'DESCENDING' || field.arrayConfig === 'CONTAINS' || object(field.vectorConfig) !== undefined;
}

/** Validate before claiming coverage or allowing a file edit. Preserve unrelated metadata. */
export function readIndexConfig(value: unknown): IndexesConfig {
  const config = object(value);
  if (!config || !Array.isArray(config.indexes) || (config.fieldOverrides !== undefined && !Array.isArray(config.fieldOverrides))) {
    throw new Error('The index configuration is invalid. Fix the file before adding an index.');
  }
  for (const item of config.indexes) {
    const index = object(item);
    if (!index || typeof index.collectionGroup !== 'string' || !['COLLECTION', 'COLLECTION_GROUP'].includes(String(index.queryScope)) || !Array.isArray(index.fields)) {
      throw new Error('The index configuration contains an invalid index.');
    }
    for (const raw of index.fields) {
      const field = object(raw);
      if (!field || typeof field.fieldPath !== 'string' || !hasOneIndexMode(field)) {
        throw new Error('The index configuration contains an invalid field.');
      }
    }
  }
  for (const raw of config.fieldOverrides ?? []) {
    const field = object(raw);
    if (!field || typeof field.collectionGroup !== 'string' || typeof field.fieldPath !== 'string' || (field.indexes !== undefined && !Array.isArray(field.indexes))) {
      throw new Error('The index configuration contains an invalid field override.');
    }
  }
  return config as unknown as IndexesConfig;
}

/** Unsupported shapes never produce a guessed requirement. Missing single-field overrides are `unavailable` because chip editing only adds composite indexes. */
export function analyzeIndexQuery(query: IndexQuery, config: IndexesConfig | null): IndexFinding {
  if (!config) {
    const againstEmpty = evaluateIndexRequirement(query, { indexes: [], fieldOverrides: [] });
    if (againstEmpty.status === 'unsupported') return { status: 'unavailable', reason: againstEmpty.reason };
    return {
      status: 'unavailable',
      reason: 'No local index configuration is connected.',
      ...(againstEmpty.status === 'missing-composite' ? { index: againstEmpty.index } : {}),
    };
  }
  const result = evaluateIndexRequirement(query, config);
  if (result.status === 'covered') return result;
  if (result.status === 'missing-composite') return { status: 'missing', index: result.index };
  if (result.status === 'missing-single-field') return { status: 'unavailable', reason: result.reason };
  return { status: 'unavailable', reason: result.reason };
}
