/**
 * Typed Crashlytics client over the existing `callTool(live.db, ...)` worker
 * transport. Wraps each call in a bounded deadline so an unresponsive worker or
 * dropped bridge frame surfaces an actionable error instead of hanging Studio
 * in a permanent loading state.
 */
import { callTool, type ClientDb } from '@pyric/cli/serve/worker';
import type {
  CrashlyticsAppSummary,
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsExportPayload,
  CrashlyticsLogEntry,
  CrashlyticsPageBucket,
  CrashlyticsPageMeta,
  CrashlyticsReport,
  CrashlyticsSdkPlatform,
  CrashlyticsSetRetentionResult,
} from 'pyric/crashlytics/internal';

export type {
  CrashlyticsAppSummary,
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsExportPayload,
  CrashlyticsLogEntry,
  CrashlyticsPageBucket,
  CrashlyticsPageMeta,
  CrashlyticsReport,
  CrashlyticsSdkPlatform,
  CrashlyticsSetRetentionResult,
};

export interface CrashlyticsInspectData {
  appId: string | null;
  collectionEnabled: boolean;
  userId: string | null;
  customKeys: Record<string, string | number | boolean>;
  appVersion: string | null;
  region: string | null;
  didCrashOnPreviousExecution: boolean;
  reports: CrashlyticsReport[];
  unsentReports: CrashlyticsReport[];
  logs: CrashlyticsLogEntry[];
  totalReportCount: number;
  totalUnsentCount: number;
  totalLogCount: number;
  matchedReportCount?: number;
  matchedUnsentCount?: number;
  matchedLogCount?: number;
  reportsCap: number;
  logsCap: number;
  maxRetentionCap?: number;
  evictedReports?: number;
  evictedUnsentReports?: number;
  evictedLogs?: number;
  page?: {
    reports: CrashlyticsPageMeta;
    unsent: CrashlyticsPageMeta;
    logs: CrashlyticsPageMeta;
  };
}

const CRASHLYTICS_RPC_TIMEOUT_MS = 10_000;

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for ${label} after ${Math.round(timeoutMs / 1000)}s. Confirm the sandbox worker or hosted server is running and retry.`,
        ),
      );
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function listCrashlyticsApps(
  db: ClientDb,
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsAppSummary[]> {
  const res = await withTimeout(
    callTool(db, 'crashlytics.list', {}),
    timeoutMs,
    'crashlytics.list',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to list Crashlytics apps.');
  }
  const data = res.data as { apps?: CrashlyticsAppSummary[] } | undefined;
  return Array.isArray(data?.apps) ? data.apps : [];
}

export async function inspectCrashlyticsApp(
  db: ClientDb,
  args: {
    appId?: string;
    fatalOnly?: boolean;
    limit?: number;
    includeLogs?: boolean;
    bucket?: CrashlyticsPageBucket;
    query?: string;
    platform?: CrashlyticsSdkPlatform;
    offset?: number;
    cursor?: string;
  } = {},
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsInspectData> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  if (args.fatalOnly !== undefined) payload.fatalOnly = args.fatalOnly;
  if (args.limit !== undefined) payload.limit = args.limit;
  if (args.includeLogs !== undefined) payload.includeLogs = args.includeLogs;
  if (args.bucket !== undefined) payload.bucket = args.bucket;
  if (args.query !== undefined) payload.query = args.query;
  if (args.platform !== undefined) payload.platform = args.platform;
  if (args.offset !== undefined) payload.offset = args.offset;
  if (args.cursor !== undefined) payload.cursor = args.cursor;
  const res = await withTimeout(
    callTool(db, 'crashlytics.inspect', payload),
    timeoutMs,
    'crashlytics.inspect',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to inspect Crashlytics app.');
  }
  return res.data as CrashlyticsInspectData;
}

export interface CrashlyticsSetCollectionData {
  appId: string;
  enabled: boolean;
  collectionEnabled: boolean;
}

export interface CrashlyticsSendUnsentData {
  appId: string | null;
  sentCount: number;
  remainingUnsentCount: number;
  reportCount: number;
}

export interface CrashlyticsDeleteUnsentData {
  appId: string | null;
  deletedCount: number;
  remainingUnsentCount: number;
}

export async function clearCrashlyticsApp(
  db: ClientDb,
  args: { appId?: string; all?: boolean; scope?: CrashlyticsClearScope },
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsClearResult> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  if (args.all !== undefined) payload.all = args.all;
  if (args.scope !== undefined) payload.scope = args.scope;
  const res = await withTimeout(
    callTool(db, 'crashlytics.clear', payload),
    timeoutMs,
    'crashlytics.clear',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to clear Crashlytics data.');
  }
  const data = res.data as CrashlyticsClearResult | undefined;
  return (
    data ?? {
      appIds: [],
      clearedReports: 0,
      clearedUnsentReports: 0,
      clearedLogs: 0,
    }
  );
}

export async function setCrashlyticsCollectionEnabled(
  db: ClientDb,
  args: { appId?: string; enabled: boolean | null },
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsSetCollectionData> {
  const payload: Record<string, unknown> = { enabled: args.enabled };
  if (args.appId !== undefined) payload.appId = args.appId;
  const res = await withTimeout(
    callTool(db, 'crashlytics.setCollectionEnabled', payload),
    timeoutMs,
    'crashlytics.setCollectionEnabled',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to update Crashlytics collection setting.');
  }
  return res.data as CrashlyticsSetCollectionData;
}

export async function sendCrashlyticsUnsentReports(
  db: ClientDb,
  args: { appId?: string } = {},
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsSendUnsentData> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  const res = await withTimeout(
    callTool(db, 'crashlytics.sendUnsentReports', payload),
    timeoutMs,
    'crashlytics.sendUnsentReports',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to send unsent Crashlytics reports.');
  }
  return res.data as CrashlyticsSendUnsentData;
}

export async function deleteCrashlyticsUnsentReports(
  db: ClientDb,
  args: { appId?: string } = {},
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsDeleteUnsentData> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  const res = await withTimeout(
    callTool(db, 'crashlytics.deleteUnsentReports', payload),
    timeoutMs,
    'crashlytics.deleteUnsentReports',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to delete unsent Crashlytics reports.');
  }
  return res.data as CrashlyticsDeleteUnsentData;
}

export async function setCrashlyticsRetention(
  db: ClientDb,
  args: { reportsCap?: number; logsCap?: number },
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsSetRetentionResult> {
  const payload: Record<string, unknown> = {};
  if (args.reportsCap !== undefined) payload.reportsCap = args.reportsCap;
  if (args.logsCap !== undefined) payload.logsCap = args.logsCap;
  const res = await withTimeout(
    callTool(db, 'crashlytics.setRetention', payload),
    timeoutMs,
    'crashlytics.setRetention',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to update Crashlytics retention cap.');
  }
  return res.data as CrashlyticsSetRetentionResult;
}

export async function exportCrashlyticsPayload(
  db: ClientDb,
  args: {
    appId?: string;
    all?: boolean;
    reportId?: string;
    fatalOnly?: boolean;
    query?: string;
    platform?: CrashlyticsSdkPlatform;
    includeUnsent?: boolean;
    includeLogs?: boolean;
  } = {},
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsExportPayload> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  if (args.all !== undefined) payload.all = args.all;
  if (args.reportId !== undefined) payload.reportId = args.reportId;
  if (args.fatalOnly !== undefined) payload.fatalOnly = args.fatalOnly;
  if (args.query !== undefined) payload.query = args.query;
  if (args.platform !== undefined) payload.platform = args.platform;
  if (args.includeUnsent !== undefined) payload.includeUnsent = args.includeUnsent;
  if (args.includeLogs !== undefined) payload.includeLogs = args.includeLogs;
  const res = await withTimeout(
    callTool(db, 'crashlytics.export', payload),
    timeoutMs,
    'crashlytics.export',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to export Crashlytics JSON payload.');
  }
  return res.data as CrashlyticsExportPayload;
}

/** Prepend older chronological reports ahead of `current`, deduplicating by `reportId`. */
export function prependUniqueReports(
  older: readonly CrashlyticsReport[],
  current: readonly CrashlyticsReport[],
): CrashlyticsReport[] {
  const seen = new Set(current.map((item) => item.reportId));
  const prefix = older.filter((item) => !seen.has(item.reportId));
  return [...prefix, ...current];
}

/** Build a filesystem-safe download filename for exported Crashlytics JSON. */
export function crashlyticsExportFilename(label: string): string {
  const safe = label
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `crashlytics-${safe || 'export'}.json`;
}

/** Trigger a client-side JSON file download with zero network egress. */
export function downloadCrashlyticsJson(filename: string, payload: CrashlyticsExportPayload): void {
  const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

export const LIVE_CRASHLYTICS_PATH = '/__pyric/live/crashlytics';

export interface LiveCrashlyticsResponse {
  readonly captured: boolean;
  readonly apps: CrashlyticsAppSummary[];
  readonly detail: CrashlyticsInspectData | null;
}

function buildLiveCrashlyticsUrl(params: {
  appId?: string;
  bucket?: CrashlyticsPageBucket;
  cursor?: string;
  fatalOnly?: boolean;
  query?: string;
  limit?: number;
  reportId?: string;
  export?: boolean;
}): string {
  const search = new URLSearchParams();
  if (params.appId !== undefined) search.set('appId', params.appId);
  if (params.bucket !== undefined) search.set('bucket', params.bucket);
  if (params.cursor !== undefined) search.set('cursor', params.cursor);
  if (params.fatalOnly === true) search.set('fatalOnly', 'true');
  if (params.query !== undefined && params.query.length > 0) search.set('query', params.query);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (params.reportId !== undefined) search.set('reportId', params.reportId);
  if (params.export === true) search.set('export', 'true');
  const qs = search.toString();
  return qs.length > 0 ? `${LIVE_CRASHLYTICS_PATH}?${qs}` : LIVE_CRASHLYTICS_PATH;
}

/** Reads in-memory Crashlytics capture state from the live host without touching sandbox persistence. */
export async function fetchLiveCrashlytics(
  params: {
    appId?: string;
    bucket?: CrashlyticsPageBucket;
    cursor?: string;
    fatalOnly?: boolean;
    query?: string;
    limit?: number;
  } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<LiveCrashlyticsResponse> {
  const response = await fetchImpl(buildLiveCrashlyticsUrl(params), {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`Live Crashlytics query failed (${response.status}).`);
  }
  return (await response.json()) as LiveCrashlyticsResponse;
}

/** Exports live-captured Crashlytics telemetry as JSON with zero sandbox mutation. */
export async function exportLiveCrashlyticsPayload(
  params: {
    appId?: string;
    reportId?: string;
    fatalOnly?: boolean;
    query?: string;
  } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<CrashlyticsExportPayload> {
  const response = await fetchImpl(
    buildLiveCrashlyticsUrl({ ...params, export: true }),
    { headers: { Accept: 'application/json' } },
  );
  const body = (await response.json()) as {
    ok?: boolean;
    payload?: CrashlyticsExportPayload;
    error?: string;
  };
  if (!response.ok || body.ok !== true || body.payload === undefined) {
    throw new Error(body.error ?? 'Failed to export live Crashlytics JSON payload.');
  }
  return body.payload;
}
