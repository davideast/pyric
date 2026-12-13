/**
 * Runtime missing-index enforcement and warn-once diagnostics for Firestore
 * `runQuery` and `silentReadCollection` paths.
 *
 * When a project's `firestore.indexes.json` is attached to the sandbox
 * database (via `setIndexes` or project bootstrap), missing composite or
 * overridden/collection-group single-field indexes reject with
 * `failed-precondition`. When no index config is attached, queries still run
 * but warn once per index shape.
 */
import { captureIndexQuery } from '../../indexes/query-analysis.js';
import type { IndexesConfig } from '../../indexes/types.js';
import { makeError, type FirestoreSimError } from './errors.js';
import {
  evaluateIndexRequirement,
  missingIndexErrorMessage,
  missingIndexWarningMessage,
  type IndexRequirementResult,
} from './index-requirement.js';
import { queryDataFieldValue, type QueryExecutionSpec, type QueryRow, type QueryScope } from './query-execution.js';

type MissingResult = Extract<IndexRequirementResult, { status: 'missing-composite' | 'missing-single-field' }>;

const EMPTY_CONFIG: IndexesConfig = { indexes: [], fieldOverrides: [] };
const WARN_CAP = 256;
const WARNED_KEY = Symbol.for('pyric.firestore.missingIndexWarnings');
interface WarnState { seen: Set<string>; overflowed: boolean }
const globalStore = globalThis as Record<PropertyKey, unknown>;

function warnState(): WarnState {
  const existing = globalStore[WARNED_KEY] as WarnState | undefined;
  if (existing !== undefined) return existing;
  const created: WarnState = { seen: new Set(), overflowed: false };
  globalStore[WARNED_KEY] = created;
  return created;
}

/** Clear the process/realm warn-once set (primarily for deterministic tests). */
export function resetMissingIndexWarnings(): void {
  const state = warnState();
  state.seen.clear();
  state.overflowed = false;
}

function warningsSuppressed(): boolean {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.PYRIC_SUPPRESS_MISSING_INDEX_WARNINGS === '1';
}

export interface ExecutionIndexCheck {
  /** Present when an attached index config lacks the required index. */
  readonly error?: FirestoreSimError;
  /** Call after rules authorize to emit the warn-once notice when no config is attached. */
  readonly warnIfAllowed?: () => void;
}

function isMissing(result: IndexRequirementResult): result is MissingResult {
  return result.status === 'missing-composite' || result.status === 'missing-single-field';
}

export function checkExecutionIndex(
  scope: QueryScope,
  execution: QueryExecutionSpec | undefined,
  config: IndexesConfig | null | undefined,
  databaseId: string | undefined,
  aggregateFields?: readonly string[],
): ExecutionIndexCheck {
  const filters = execution?.filters ?? [];
  const orders = execution?.orders ?? [];
  const hasAggFields = aggregateFields !== undefined && aggregateFields.length > 0;
  // Bare unfiltered, unordered scans (and count-only over them) never need extra indexes.
  if (filters.length === 0 && orders.length === 0 && !hasAggFields) return {};
  const path = scope.kind === 'collection' ? scope.path : scope.collectionId;
  const captured = captureIndexQuery(path, scope.kind === 'collection-group', filters, orders, {
    ...(aggregateFields !== undefined ? { aggregateFields } : {}),
    limitToLast: execution?.limitFromEnd === true,
    hasCursor: execution?.start !== undefined || execution?.end !== undefined,
  });
  const effectiveConfig = config ?? EMPTY_CONFIG;
  const result = evaluateIndexRequirement(captured, effectiveConfig);
  if (!isMissing(result)) return {};
  if (config !== null && config !== undefined) {
    return { error: makeError('failed-precondition', missingIndexErrorMessage(result)) };
  }
  return {
    warnIfAllowed: () => {
      if (warningsSuppressed()) return;
      const db = databaseId ?? '(default)';
      const key = `${db}:${result.status}:${JSON.stringify(result.index)}`;
      const state = warnState();
      if (state.seen.has(key)) return;
      if (state.seen.size >= WARN_CAP) {
        if (!state.overflowed) {
          state.overflowed = true;
          console.warn('[pyric/firestore] Additional missing-index warnings suppressed for this session.');
        }
        return;
      }
      state.seen.add(key);
      console.warn(missingIndexWarningMessage(result, db));
    },
  };
}

/** Pre-limit sparse-index existence filter for aggregations. */
export function filterRowsForAggregateFields(
  rows: QueryRow[],
  aggregateFields: readonly string[] | undefined,
): QueryRow[] {
  if (aggregateFields === undefined || aggregateFields.length === 0) return rows;
  return rows.filter((row) => aggregateFields.every((field) => queryDataFieldValue(row.data, field) !== undefined));
}
