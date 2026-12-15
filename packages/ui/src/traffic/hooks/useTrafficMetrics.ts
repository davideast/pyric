import { useMemo } from 'react';
import type { ObservedCallService } from 'pyric/sandbox';
import { coverageMethodOf, isObservedRtdbListener, observedMethod } from 'pyric/sandbox/internal';
import type { TimeWindow } from './useTrafficBuckets.js';
import type { TrafficEvent } from '../types.js';

/**
 * Billable-metrics + rules-metrics aggregation (Traffic tab: "Billable
 * metrics" and "Rules"). Mirrors the Firebase Console
 * Usage tab's shape (per-series totals + a bucketed time series), built
 * on top of the same half-open `[window.start, window.end)` bucketing
 * kernel {@link bucketTraffic} already uses.
 *
 * ── Billable mapping (documented; verified against the sandbox source) ──
 *   reads    = get (1) + list (`returnedCount`, 1 per returned doc, or 1 if unmeasured)
 *   writes   = create + update + set
 *   deletes  = delete + remove
 *
 * Allowed Firestore `list`/query events attach `returnedCount` after query
 * execution so real Firestore billing (1 read per returned document) is
 * reflected directly rather than an op-count proxy. Denied, errored,
 * missing-index, unsupported, or not-applicable events bill nothing.
 *
 * An op only bills if it actually ran against data: a `deny`/`error`/
 * `unsupported`/`not-applicable` result means nothing was read or
 * written, so those never count toward billable totals. An `admin`
 * (rules-bypassed) op DOES run — admin reads/writes still bill in real
 * Firestore — so admin ops count toward billable totals even though they
 * never touch the rules-metrics series below.
 *
 * ── Rules metrics ──
 * Allows / denies / errors are rules-ENGINE verdicts: how many times the
 * rules engine actually ran and what it decided. An admin (bypassed) op
 * never reaches rules, so it must never inflate "allows" — that would
 * misrepresent the rules engine as having evaluated something it never
 * saw. `unsupported` / `not-applicable` results aren't rules verdicts
 * either (the simulator declined to evaluate) and are excluded too.
 *
 * ── Admin classification ──
 * The base `TrafficEvent` carries only `origin` (no `detail` field — the
 * sandbox-layer `RequestEvent.detail.admin` doesn't survive the
 * `operation`-kind adapter path, and rides untyped through the
 * `request`-kind cast). `origin === 'admin'` is the one signal declared
 * on the public type, so it's the default `isAdmin` predicate here.
 * Firestore's admin-lens ops don't currently set `origin: 'admin'`
 * (RTDB's do) — callers that can see the richer Studio provenance
 * (`authLens.mode === 'admin'`, as `verdict.ts#verdictFor` already
 * checks) should pass their own `isAdmin` predicate to close that gap.
 */
/*
 * ── A call production served ──
 * A live row (`production` present) names the SDK export the app called
 * (`getDocs`, `setDoc`, `writeBatch`), and production billed it per
 * document. It counts the documents its recorder measured: a delivery's
 * `billedDocuments` or the usage's reads, and the usage's writes and
 * deletes. A call measured with no document counts once, under the request
 * its export makes (`observedMethod`). Production's allow is `result:
 * 'allow'`; a denied or failed call bills nothing here.
 */

const READ_METHODS = new Set(['get', 'list']);
const WRITE_METHODS = new Set(['create', 'update', 'set']);
const DELETE_METHODS = new Set(['delete', 'remove']);

export type BillableSeriesKey = 'reads' | 'writes' | 'deletes';
export type RtdbTransferSeriesKey = 'deliveries' | 'writes' | 'removes';
export type RulesSeriesKey = 'allows' | 'denies' | 'errors';

export const BILLABLE_SERIES_DEFS: ReadonlyArray<{ key: BillableSeriesKey; label: string }> = [
  { key: 'reads', label: 'Billable reads' },
  { key: 'writes', label: 'Writes' },
  { key: 'deletes', label: 'Deletes' },
];

export const RTDB_TRANSFER_SERIES_DEFS: ReadonlyArray<{
  key: RtdbTransferSeriesKey;
  label: string;
}> = [
  { key: 'deliveries', label: 'Deliveries' },
  { key: 'writes', label: 'Writes' },
  { key: 'removes', label: 'Removes' },
];

export const RULES_SERIES_DEFS: ReadonlyArray<{ key: RulesSeriesKey; label: string }> = [
  { key: 'allows', label: 'Allows' },
  { key: 'denies', label: 'Denies' },
  { key: 'errors', label: 'Errors' },
];

/** Default admin predicate: the one signal the public `TrafficEvent`
 *  type declares. See the module doc for the known Firestore gap. */
export function isAdminEvent(event: Pick<TrafficEvent, 'origin'>): boolean {
  return event.origin === 'admin';
}

/** What production billed for a call it served: document counts only, never a value. */
export interface BillableProduction {
  billedDocuments?: number;
  usage?: { documentReads?: number; documentWrites?: number; documentDeletes?: number };
}

/** A traffic event, with production's bill when production served it. */
export type BillableEvent = TrafficEvent & { production?: BillableProduction };

/** The billable units one event adds to each series. */
export type BillableUnits = Partial<Record<BillableSeriesKey, number>>;

type ClassifiedEvent = Pick<
  BillableEvent,
  'method' | 'result' | 'origin' | 'service' | 'production' | 'returnedCount'
> & { detail?: { failure?: unknown } };

const OPERATION_METERED_SERVICES: ReadonlySet<ObservedCallService> = new Set([
  'firestore',
  'storage',
]);
const CACHE_ONLY_FIRESTORE_METHODS = new Set(['getDocFromCache', 'getDocsFromCache']);
const AGGREGATE_FIRESTORE_METHODS = new Set([
  'getCountFromServer',
  'getAggregateFromServer',
]);
const RTDB_WRITE_EXPORTS = new Set([
  'set',
  'setWithPriority',
  'setPriority',
  'update',
  'push',
  'runTransaction',
]);

function normalizeObservedService(raw: string | undefined): ObservedCallService | null {
  const value = raw ?? 'firestore';
  if (value === 'database' || value === 'rtdb') return 'rtdb';
  if (value === 'firestore' || value === 'storage' || value === 'auth' || value === 'ai' || value === 'messaging') {
    return value;
  }
  return null;
}

/**
 * The request an operation-metered method names: the sandbox's own, or the one
 * an observed Firestore or Cloud Storage SDK export makes. Realtime Database is
 * bandwidth-metered rather than operation-metered and is classified by
 * {@link classifyRtdbTransfer}.
 */
function requestMethod(event: ClassifiedEvent): { service?: ObservedCallService; method: string } | null {
  if (event.production === undefined) {
    return { service: normalizeObservedService(event.service) ?? undefined, method: event.method };
  }
  const service = normalizeObservedService(event.service);
  if (service === null || !OPERATION_METERED_SERVICES.has(service)) return null;
  const normalized = coverageMethodOf(service, event.method);
  if (service === 'firestore' && CACHE_ONLY_FIRESTORE_METHODS.has(normalized)) return null;
  if (service === 'firestore' && AGGREGATE_FIRESTORE_METHODS.has(normalized)) {
    return { service, method: 'get' };
  }
  const mapped = observedMethod(service, normalized);
  return mapped === null ? null : { service, method: mapped };
}

function didTrafficEventExecute(
  event: Pick<ClassifiedEvent, 'production' | 'result' | 'origin'>,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean,
): boolean {
  if (event.production !== undefined) return event.result === 'allow';
  if (event.result === 'allow') return true;
  return isAdmin(event);
}

/** Classify an operation-metered op, or `null` if it isn't one / never ran. */
export function classifyBillable(
  event: ClassifiedEvent,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean = isAdminEvent,
): BillableSeriesKey | null {
  if (!didTrafficEventExecute(event, isAdmin)) return null;
  const mapped = requestMethod(event);
  if (mapped === null) return null;
  // Cloud Storage `list` / `listAll` are Class A operations (billed at the Write SKU rate).
  if (mapped.service === 'storage' && mapped.method === 'list') return 'writes';
  if (READ_METHODS.has(mapped.method)) return 'reads';
  if (WRITE_METHODS.has(mapped.method)) return 'writes';
  if (DELETE_METHODS.has(mapped.method)) return 'deletes';
  return null;
}

/**
 * Classify a successful Realtime Database transfer/fan-out event:
 * - `deliveries`: `onValue` / `onChild*` callbacks and `get` responses (drive egress bandwidth).
 * - `writes`: `set`, `setWithPriority`, `setPriority`, `update`, `push`, `runTransaction`.
 * - `removes`: `remove`.
 */
export function classifyRtdbTransfer(
  event: ClassifiedEvent,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean = isAdminEvent,
): RtdbTransferSeriesKey | null {
  const service = normalizeObservedService(event.service);
  if (service !== 'rtdb') return null;
  if (!didTrafficEventExecute(event, isAdmin)) return null;
  const normalized = coverageMethodOf('rtdb', event.method);
  if (normalized === 'get' || isObservedRtdbListener(normalized)) return 'deliveries';
  if (RTDB_WRITE_EXPORTS.has(normalized)) return 'writes';
  if (normalized === 'remove' || normalized === 'delete') return 'removes';
  return null;
}

/** The documents production billed a served call for, or `null` when the recorder measured none. */
function measuredUnits(production: BillableProduction): BillableUnits | null {
  const usage = production.usage;
  const measured: BillableUnits = {};
  const reads = production.billedDocuments ?? usage?.documentReads;
  if (reads !== undefined) measured.reads = reads;
  if (usage?.documentWrites !== undefined) measured.writes = usage.documentWrites;
  if (usage?.documentDeletes !== undefined) measured.deletes = usage.documentDeletes;
  return Object.keys(measured).length === 0 ? null : measured;
}

/**
 * What one event adds to each operation-metered series: one op for a sandbox
 * event, and production's measured documents for an observed Firestore/Storage call.
 */
export function billableUnits(
  event: ClassifiedEvent,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean = isAdminEvent,
): BillableUnits {
  if (event.production !== undefined) {
    const service = normalizeObservedService(event.service);
    if (service === null || !OPERATION_METERED_SERVICES.has(service)) return {};
    if (
      service === 'firestore' &&
      CACHE_ONLY_FIRESTORE_METHODS.has(coverageMethodOf('firestore', event.method))
    ) {
      return {};
    }
  }
  const key = classifyBillable(event, isAdmin);
  const production = event.production;
  const servedAndAllowed = production !== undefined && event.result === 'allow';
  const measured = servedAndAllowed ? measuredUnits(production) : null;
  if (measured !== null) return measured;
  if (key === null) return {};
  if (event.detail?.failure === 'missing-index') return {};
  if (
    key === 'reads' &&
    event.method === 'list' &&
    typeof event.returnedCount === 'number' &&
    Number.isFinite(event.returnedCount) &&
    event.returnedCount >= 0
  ) {
    return { reads: event.returnedCount };
  }
  return { [key]: 1 };
}

/** Classify a rules-engine verdict, or `null` if it isn't one (bypassed,
 *  unsupported, or not-applicable). */
export function classifyRules(
  event: Pick<TrafficEvent, 'result' | 'origin'>,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean = isAdminEvent,
): RulesSeriesKey | null {
  if (isAdmin(event)) return null;
  if (event.result === 'allow') return 'allows';
  if (event.result === 'deny') return 'denies';
  if (event.result === 'error') return 'errors';
  return null;
}

export interface MetricPoint {
  /** 0-based bucket index, left (oldest) to right (newest). */
  index: number;
  /** Half-open bounds of this bucket `[start, end)` in epoch-ms. */
  start: number;
  end: number;
}

export interface MetricSeries {
  key: string;
  label: string;
  /** One count per bucket, aligned with `points`. */
  values: number[];
  /** Sum of `values` — the period total (the legend/card number). */
  total: number;
}

export interface TrafficMetricsResult {
  points: MetricPoint[];
  series: MetricSeries[];
  /** The largest single-bucket value across every series — the shared
   *  y-scale divisor a chart would use by default. */
  maxValue: number;
}

const EMPTY = (
  seriesDefs: ReadonlyArray<{ key: string; label: string }>,
): TrafficMetricsResult => ({
  points: [],
  series: seriesDefs.map((d) => ({ key: d.key, label: d.label, values: [], total: 0 })),
  maxValue: 0,
});

/** The shared bucketing kernel behind both metric hooks below. */
function bucketMetrics<K extends string, E extends TrafficEvent>(
  events: readonly E[],
  window: TimeWindow,
  bucketCount: number,
  seriesDefs: ReadonlyArray<{ key: K; label: string }>,
  classify: (event: E) => Partial<Record<K, number>>,
): TrafficMetricsResult {
  const span = window.end - window.start;
  if (bucketCount <= 0 || span <= 0) return EMPTY(seriesDefs);

  const width = span / bucketCount;
  const valuesByKey = new Map<K, number[]>(
    seriesDefs.map((d) => [d.key, new Array<number>(bucketCount).fill(0)]),
  );
  const totals = new Map<K, number>(seriesDefs.map((d) => [d.key, 0]));

  for (const event of events) {
    const at = event.at;
    if (at < window.start || at >= window.end) continue;
    let i = Math.floor((at - window.start) / width);
    if (i >= bucketCount) i = bucketCount - 1;
    for (const [key, units] of Object.entries(classify(event)) as Array<[K, number]>) {
      valuesByKey.get(key)![i] += units;
      totals.set(key, (totals.get(key) ?? 0) + units);
    }
  }

  let maxValue = 0;
  for (const values of valuesByKey.values()) {
    for (const v of values) if (v > maxValue) maxValue = v;
  }

  const points: MetricPoint[] = new Array(bucketCount);
  for (let i = 0; i < bucketCount; i++) {
    points[i] = { index: i, start: window.start + i * width, end: window.start + (i + 1) * width };
  }

  const series: MetricSeries[] = seriesDefs.map((d) => ({
    key: d.key,
    label: d.label,
    values: valuesByKey.get(d.key)!,
    total: totals.get(d.key) ?? 0,
  }));

  return { points, series, maxValue };
}

/** Pure kernel behind {@link useBillableMetrics} — usable outside React. */
export function bucketBillableMetrics(
  events: readonly BillableEvent[],
  window: TimeWindow,
  bucketCount = 24,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean = isAdminEvent,
): TrafficMetricsResult {
  return bucketMetrics(events, window, bucketCount, BILLABLE_SERIES_DEFS, (e) =>
    billableUnits(e, isAdmin),
  );
}

/** Pure kernel behind {@link useRtdbTransferMetrics} — usable outside React. */
export function bucketRtdbTransferMetrics(
  events: readonly BillableEvent[],
  window: TimeWindow,
  bucketCount = 24,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean = isAdminEvent,
): TrafficMetricsResult {
  return bucketMetrics(events, window, bucketCount, RTDB_TRANSFER_SERIES_DEFS, (e) => {
    const key = classifyRtdbTransfer(e, isAdmin);
    return key === null ? {} : { [key]: 1 };
  });
}

/** Pure kernel behind {@link useRulesMetrics} — usable outside React. */
export function bucketRulesMetrics(
  events: readonly TrafficEvent[],
  window: TimeWindow,
  bucketCount = 24,
  isAdmin: (event: Pick<TrafficEvent, 'origin'>) => boolean = isAdminEvent,
): TrafficMetricsResult {
  return bucketMetrics(events, window, bucketCount, RULES_SERIES_DEFS, (e) => {
    const key = classifyRules(e, isAdmin);
    return key === null ? {} : { [key]: 1 };
  });
}

export interface UseTrafficMetricsOptions {
  events: BillableEvent[];
  window: TimeWindow;
  /** Number of buckets to divide the window into. The window itself
   *  should already be sized to the session (sandbox sessions run
   *  minutes, not days) — bucket count doesn't need to change, only the
   *  window a caller passes in. Default 24. */
  bucketCount?: number;
  /** Override admin classification (e.g. a Studio caller with
   *  `authLens` provenance available — see the module doc). Defaults to
   *  `origin === 'admin'`. */
  isAdmin?: (event: Pick<TrafficEvent, 'origin'>) => boolean;
}

/** Reads / writes / deletes, bucketed over `window`. */
export function useBillableMetrics({
  events,
  window,
  bucketCount = 24,
  isAdmin,
}: UseTrafficMetricsOptions): TrafficMetricsResult {
  return useMemo(
    () => bucketBillableMetrics(events, window, bucketCount, isAdmin),
    [events, window.start, window.end, bucketCount, isAdmin],
  );
}

/** Realtime Database outbound deliveries / writes / removes, bucketed over `window`. */
export function useRtdbTransferMetrics({
  events,
  window,
  bucketCount = 24,
  isAdmin,
}: UseTrafficMetricsOptions): TrafficMetricsResult {
  return useMemo(
    () => bucketRtdbTransferMetrics(events, window, bucketCount, isAdmin),
    [events, window.start, window.end, bucketCount, isAdmin],
  );
}

/** Allows / denies / errors, bucketed over `window`. Excludes
 *  rules-bypassed (admin) ops — see the module doc. */
export function useRulesMetrics({
  events,
  window,
  bucketCount = 24,
  isAdmin,
}: UseTrafficMetricsOptions): TrafficMetricsResult {
  return useMemo(
    () => bucketRulesMetrics(events, window, bucketCount, isAdmin),
    [events, window.start, window.end, bucketCount, isAdmin],
  );
}
