/**
 * Typed Crashlytics client over the existing `callTool(live.db, ...)` worker
 * transport. Works identically in SharedWorker and HostedRuntime modes without
 * adding any lines to `worker-live.ts` or widening `dispatch-table.test.ts`.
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

export async function listCrashlyticsApps(db: ClientDb): Promise<CrashlyticsAppSummary[]> {
  const res = await callTool(db, 'crashlytics.list', {});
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
): Promise<CrashlyticsInspectData> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  if (args.fatalOnly !== undefined) payload.fatalOnly = args.fatalOnly;
  if (args.limit !== undefined) payload.limit = args.limit;
  if (args.includeLogs !== undefined) payload.includeLogs = args.includeLogs;
  const res = await callTool(db, 'crashlytics.inspect', payload);
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to inspect Crashlytics app.');
  }
  return res.data as CrashlyticsInspectData;
}

export async function clearCrashlyticsApp(
  db: ClientDb,
  args: { appId?: string; all?: boolean; scope?: CrashlyticsClearScope },
): Promise<CrashlyticsClearResult> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  if (args.all !== undefined) payload.all = args.all;
  if (args.scope !== undefined) payload.scope = args.scope;
  const res = await callTool(db, 'crashlytics.clear', payload);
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
