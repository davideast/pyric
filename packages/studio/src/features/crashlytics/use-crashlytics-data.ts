/**
 * State, routing, runtime-connection, and live-feed subscription hooks for the
 * Pyric Studio Crashlytics surface.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useToast } from '@pyric/ui/primitives';
import type { WorkerLivePlane } from '../../clients/worker-live.js';
import type { StudioWorkerRuntimeSnapshot } from '../../clients/worker-runtime.js';
import { currentPath, pushPath, subscribeToLocation } from '../../shell/router.js';
import {
  clearCrashlyticsApp,
  inspectCrashlyticsApp,
  listCrashlyticsApps,
  type CrashlyticsAppSummary,
  type CrashlyticsClearScope,
  type CrashlyticsInspectData,
  type CrashlyticsReport,
} from './crashlytics-client.js';
import {
  formatClearSummary,
  groupReportsBySignature,
  hasDuplicateReports,
  keyLogEntries,
  matchesLogQuery,
  matchesReportQuery,
  type GroupedCrashlyticsReport,
} from './crashlytics-model.js';
import type {
  CrashlyticsSeverityFilter,
  CrashlyticsSubView,
} from './CrashlyticsChrome.js';

export type CrashlyticsOrderMode = 'flat' | 'grouped';

const NOOP_SUBSCRIBE = () => () => {};

function routedAppFromLocation(): string | undefined {
  const loc = currentPath();
  if (loc.tab !== 'crashlytics') return undefined;
  const raw = loc.query?.app;
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

export function useRoutedCrashlyticsApp(): readonly [
  string | undefined,
  (appId: string | undefined) => void,
] {
  const appId = useSyncExternalStore(
    subscribeToLocation,
    routedAppFromLocation,
    () => undefined,
  );
  const setAppId = useCallback((next: string | undefined) => {
    const normalized = next && next.length > 0 ? next : undefined;
    const loc = currentPath();
    if (loc.tab === 'crashlytics' && loc.query?.app === normalized) return;
    pushPath(
      normalized === undefined
        ? { tab: 'crashlytics' }
        : { tab: 'crashlytics', query: { app: normalized } },
    );
  }, []);
  return [appId, setAppId] as const;
}

export function useWorkerRuntimeSnapshot(
  live: WorkerLivePlane | null | undefined,
): StudioWorkerRuntimeSnapshot | null {
  const subscribe = useCallback(
    (listener: () => void) => (live ? live.runtime.subscribe(listener) : NOOP_SUBSCRIBE()),
    [live],
  );
  const getSnapshot = useCallback(
    () => (live ? live.runtime.getSnapshot() : null),
    [live],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

export function useCrashlyticsData(live: WorkerLivePlane) {
  const { toast } = useToast();
  const [routedApp, setRoutedApp] = useRoutedCrashlyticsApp();
  const [apps, setApps] = useState<CrashlyticsAppSummary[]>([]);
  const [detail, setDetail] = useState<CrashlyticsInspectData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [subView, setSubView] = useState<CrashlyticsSubView>('reports');
  const [severity, setSeverity] = useState<CrashlyticsSeverityFilter>('all');
  const [orderMode, setOrderMode] = useState<CrashlyticsOrderMode>('flat');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [clearOpen, setClearOpen] = useState(false);
  const [clearScope, setClearScope] = useState<CrashlyticsClearScope>('all');
  const [clearing, setClearing] = useState(false);

  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const mountedRef = useRef(true);
  const routedAppRef = useRef(routedApp);
  routedAppRef.current = routedApp;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) {
      queuedRef.current = true;
      return;
    }
    inFlightRef.current = true;
    setRefreshing(true);
    try {
      const nextApps = await listCrashlyticsApps(live.db);
      const requested = routedAppRef.current;
      const requestedExists =
        requested !== undefined && nextApps.some((a) => a.appId === requested);
      const selected = requestedExists
        ? requested
        : requested !== undefined
          ? undefined
          : nextApps[0]?.appId;
      const nextDetail =
        selected !== undefined
          ? await inspectCrashlyticsApp(live.db, {
              appId: selected,
              fatalOnly: false,
              includeLogs: true,
            })
          : null;
      if (!mountedRef.current) return;
      setApps(nextApps);
      setDetail(nextDetail);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
      inFlightRef.current = false;
      if (queuedRef.current && mountedRef.current) {
        queuedRef.current = false;
        void refresh();
      }
    }
  }, [live.db]);

  useEffect(() => {
    setClearOpen(false);
    setExpandedIds(new Set());
    void refresh();
  }, [refresh, routedApp]);

  useEffect(() => {
    return live.feed.subscribe((event) => {
      if (
        (event.kind === 'service_mutation' && event.service === 'crashlytics') ||
        event.kind === 'session_boundary'
      ) {
        void refresh();
      }
    });
  }, [live.feed, refresh]);

  const unknownRoutedApp =
    !loading &&
    error === null &&
    routedApp !== undefined &&
    !apps.some((entry) => entry.appId === routedApp);

  const activeAppSummary = useMemo(
    () => apps.find((entry) => entry.appId === (detail?.appId ?? routedApp ?? apps[0]?.appId)),
    [apps, detail?.appId, routedApp],
  );
  const activeAppId = detail?.appId ?? activeAppSummary?.appId;

  const customKeys = useMemo(
    () => (detail ? Object.entries(detail.customKeys) : []),
    [detail],
  );
  const reportsNewest = useMemo(() => (detail ? [...detail.reports].reverse() : []), [detail]);
  const unsentNewest = useMemo(
    () => (detail ? [...detail.unsentReports].reverse() : []),
    [detail],
  );
  const logsNewest = useMemo(
    () => (detail ? keyLogEntries([...detail.logs].reverse()) : []),
    [detail],
  );

  const filterReports = useCallback(
    (items: readonly CrashlyticsReport[]) =>
      items.filter((report) => {
        if (severity === 'fatal' && !report.fatal) return false;
        return matchesReportQuery(report, searchQuery);
      }),
    [severity, searchQuery],
  );

  const filteredReports = useMemo(
    () => filterReports(reportsNewest),
    [filterReports, reportsNewest],
  );
  const filteredUnsent = useMemo(
    () => filterReports(unsentNewest),
    [filterReports, unsentNewest],
  );
  const filteredLogs = useMemo(
    () => logsNewest.filter(({ entry }) => matchesLogQuery(entry, searchQuery)),
    [logsNewest, searchQuery],
  );

  const activeReportList = subView === 'reports' ? filteredReports : filteredUnsent;
  const duplicatesPresent = useMemo(
    () => subView !== 'logs' && hasDuplicateReports(activeReportList),
    [subView, activeReportList],
  );
  const effectiveOrderMode: CrashlyticsOrderMode = duplicatesPresent ? orderMode : 'flat';

  const groupedActiveReports = useMemo<GroupedCrashlyticsReport[]>(() => {
    if (effectiveOrderMode === 'grouped') {
      return groupReportsBySignature(activeReportList);
    }
    return activeReportList.map((report) => ({
      key: report.reportId,
      report,
      count: 1,
      firstTimestampMs: report.timestampMs,
      latestTimestampMs: report.timestampMs,
    }));
  }, [activeReportList, effectiveOrderMode]);

  const setRowOpen = useCallback((id: string, isOpen: boolean) => {
    setExpandedIds((prev) => {
      if (prev.has(id) === isOpen) return prev;
      const next = new Set(prev);
      if (isOpen) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const fatalCount =
    activeAppSummary?.fatalCount ??
    (detail ? detail.reports.filter((r) => r.fatal).length : 0);
  const hasAnyTelemetry =
    detail !== null &&
    (detail.totalReportCount > 0 || detail.totalUnsentCount > 0 || detail.totalLogCount > 0);
  const hasActiveFilters =
    searchQuery.trim().length > 0 || (subView !== 'logs' && severity === 'fatal');

  const handleConfirmClear = useCallback(async () => {
    if (!activeAppId || clearing) return;
    setClearing(true);
    try {
      const result = await clearCrashlyticsApp(live.db, {
        appId: activeAppId,
        scope: clearScope,
      });
      setClearOpen(false);
      setExpandedIds(new Set());
      toast({
        title: 'Crashlytics state cleared',
        body: formatClearSummary(result, clearScope),
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not clear Crashlytics state', body: msg, kind: 'error' });
    } finally {
      setClearing(false);
    }
  }, [activeAppId, clearScope, clearing, live.db, refresh, toast]);

  const resetFilters = useCallback(() => {
    setSeverity('all');
    setSearchQuery('');
  }, []);

  return {
    routedApp,
    setRoutedApp,
    apps,
    detail,
    error,
    loading,
    refreshing,
    refresh,
    subView,
    setSubView,
    severity,
    setSeverity,
    effectiveOrderMode,
    setOrderMode,
    duplicatesPresent,
    searchQuery,
    setSearchQuery,
    expandedIds,
    setRowOpen,
    clearOpen,
    setClearOpen,
    clearScope,
    setClearScope,
    clearing,
    handleConfirmClear,
    unknownRoutedApp,
    activeAppId,
    customKeys,
    filteredReports,
    filteredUnsent,
    filteredLogs,
    groupedActiveReports,
    fatalCount,
    hasAnyTelemetry,
    hasActiveFilters,
    resetFilters,
  };
}
