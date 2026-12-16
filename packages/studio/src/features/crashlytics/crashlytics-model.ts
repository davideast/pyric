/**
 * Pure formatting, filtering, grouping, and comparison helpers for the Studio
 * Crashlytics surface. Reuses `defaultFormatTime` from `@pyric/ui/traffic` so
 * timestamps match Home, Traffic, and Functions (`HH:MM:SS`, 24-hour).
 */
import { defaultFormatTime } from '@pyric/ui/traffic';
import type {
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsLogEntry,
  CrashlyticsReport,
} from './crashlytics-client.js';

export const VIRTUALIZE_THRESHOLD = 50;
/** Show filter pills and search only when the active list is long enough to need them. */
export const FILTER_BAR_THRESHOLD = 8;

const MISSING_STACK_SENTINEL = 'no stack trace available';

export interface GroupedCrashlyticsReport {
  readonly key: string;
  readonly report: CrashlyticsReport;
  readonly occurrences: readonly CrashlyticsReport[];
  readonly count: number;
  readonly firstTimestampMs: number;
  readonly latestTimestampMs: number;
}

/** True when `stack` carries real stack frames rather than the upstream empty sentinel. */
export function hasRealStack(stack: string | null | undefined): stack is string {
  if (typeof stack !== 'string') return false;
  const trimmed = stack.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== MISSING_STACK_SENTINEL;
}

/** Deterministic 24-hour `HH:MM:SS` label matching sibling Studio surfaces. */
export function formatShortTime(ms: number): string {
  if (!Number.isFinite(ms)) return '--:--:--';
  return defaultFormatTime(ms);
}

/** Full ISO timestamp preserving milliseconds for expanded details and `<time>`. */
export function formatIsoTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms);
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

/** Human-readable count label (`1 report`, `3 reports`). */
export function pluralCount(count: number, singular: string, plural: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${plural}`;
}

/**
 * Compact label for Firebase app IDs (`1:100000:ios:spaces-ios-4c1b` → `ios · spaces-ios-4c1b`)
 * while callers retain the full `appId` in `title` and accessible copy.
 */
export function formatAppShortLabel(appId: string): string {
  const parts = appId.split(':');
  if (parts.length === 4 && parts[2] && parts[3]) {
    return `${parts[2]} · ${parts[3]}`;
  }
  return appId;
}

/** Signature used to collapse repeated identical errors under a stable row key. */
function reportSignature(report: CrashlyticsReport): string {
  return `${report.fatal ? '1' : '0'}\0${report.sdkPlatform}\0${report.name}\0${report.message}\0${report.code ?? ''}`;
}

/** Collapse newest-first reports by signature while preserving newest ordering and occurrence list. */
export function groupReportsBySignature(
  newestFirst: readonly CrashlyticsReport[],
): GroupedCrashlyticsReport[] {
  const groups: Array<{
    key: string;
    report: CrashlyticsReport;
    occurrences: CrashlyticsReport[];
    count: number;
    firstTimestampMs: number;
    latestTimestampMs: number;
  }> = [];
  const bySig = new Map<string, (typeof groups)[number]>();
  for (const report of newestFirst) {
    const sig = reportSignature(report);
    const existing = bySig.get(sig);
    if (existing) {
      existing.count += 1;
      existing.occurrences.push(report);
      if (report.timestampMs < existing.firstTimestampMs) {
        existing.firstTimestampMs = report.timestampMs;
      }
      if (report.timestampMs > existing.latestTimestampMs) {
        existing.latestTimestampMs = report.timestampMs;
      }
    } else {
      const entry = {
        key: `group:${sig}`,
        report,
        occurrences: [report],
        count: 1,
        firstTimestampMs: report.timestampMs,
        latestTimestampMs: report.timestampMs,
      };
      bySig.set(sig, entry);
      groups.push(entry);
    }
  }
  return groups;
}

function attributeValueText(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    try {
      return JSON.stringify(value).toLowerCase();
    } catch {
      return String(value).toLowerCase();
    }
  }
  return String(value).toLowerCase();
}

export function matchesReportQuery(report: CrashlyticsReport, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (report.name.toLowerCase().includes(needle)) return true;
  if (report.message.toLowerCase().includes(needle)) return true;
  if (report.reportId.toLowerCase().includes(needle)) return true;
  if (report.sdkPlatform.toLowerCase().includes(needle)) return true;
  if (report.code && report.code.toLowerCase().includes(needle)) return true;
  if (report.cause && report.cause.toLowerCase().includes(needle)) return true;
  if (hasRealStack(report.stack) && report.stack.toLowerCase().includes(needle)) return true;
  if (
    report.symbolicatedStack !== undefined &&
    report.symbolicatedStack.formattedStack.toLowerCase().includes(needle)
  ) {
    return true;
  }
  for (const [key, value] of Object.entries(report.attributes)) {
    if (key.toLowerCase().includes(needle) || attributeValueText(value).includes(needle)) {
      return true;
    }
  }
  return false;
}

export function matchesLogQuery(entry: CrashlyticsLogEntry, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (entry.message.toLowerCase().includes(needle)) return true;
  if (entry.attributes) {
    for (const [key, value] of Object.entries(entry.attributes)) {
      if (key.toLowerCase().includes(needle) || attributeValueText(value).includes(needle)) {
        return true;
      }
    }
  }
  return false;
}

/** Shallow equality for flat scalar custom-key maps. */
export function customKeysEqual(
  a: Readonly<Record<string, string | number | boolean>>,
  b: Readonly<Record<string, string | number | boolean>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

/** True when a value is a non-null object/array better viewed via `<JsonView>`. */
export function hasNestedAttribute(record: Readonly<Record<string, unknown>>): boolean {
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === 'object') return true;
  }
  return false;
}

/** Assign collision-free stable keys for log entries without relying on raw index alone. */
export function keyLogEntries(
  entries: readonly CrashlyticsLogEntry[],
): Array<{ readonly key: string; readonly entry: CrashlyticsLogEntry }> {
  const counts = new Map<string, number>();
  return entries.map((entry) => {
    const base = `${entry.timestampMs}:${entry.message}:${entry.attributes ? JSON.stringify(entry.attributes) : ''}`;
    const seen = (counts.get(base) ?? 0) + 1;
    counts.set(base, seen);
    return { key: `${base}#${seen}`, entry };
  });
}

/** Concise toast body summarizing what `crashlytics.clear` removed. */
export function formatClearSummary(
  result: CrashlyticsClearResult,
  scope: CrashlyticsClearScope,
): string {
  const parts: string[] = [];
  if (scope === 'all' || scope === 'reports') {
    parts.push(pluralCount(result.clearedReports, 'report', 'reports'));
    if (result.clearedUnsentReports > 0) {
      parts.push(pluralCount(result.clearedUnsentReports, 'unsent report', 'unsent reports'));
    }
  }
  if (scope === 'all' || scope === 'logs') {
    parts.push(pluralCount(result.clearedLogs, 'log', 'logs'));
  }
  return `Removed ${parts.join(', ')}.`;
}
