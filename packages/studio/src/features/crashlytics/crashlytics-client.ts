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
  CrashlyticsLogEntry,
  CrashlyticsReport,
} from 'pyric/crashlytics/internal';

export type {
  CrashlyticsAppSummary,
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsLogEntry,
  CrashlyticsReport,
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
  reportsCap: number;
  logsCap: number;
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
  } = {},
  timeoutMs = CRASHLYTICS_RPC_TIMEOUT_MS,
): Promise<CrashlyticsInspectData> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  if (args.fatalOnly !== undefined) payload.fatalOnly = args.fatalOnly;
  if (args.limit !== undefined) payload.limit = args.limit;
  if (args.includeLogs !== undefined) payload.includeLogs = args.includeLogs;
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
