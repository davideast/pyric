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
  deleteCrashlyticsUnsentReports,
  inspectCrashlyticsApp,
  listCrashlyticsApps,
  sendCrashlyticsUnsentReports,
  setCrashlyticsCollectionEnabled,
  type CrashlyticsAppSummary,
  type CrashlyticsClearScope,
  type CrashlyticsInspectData,
  type CrashlyticsReport,
} from './crashlytics-client.js';
import {
  FILTER_BAR_THRESHOLD,
  formatClearSummary,
  groupReportsBySignature,
  keyLogEntries,
  matchesLogQuery,
  matchesReportQuery,
  pluralCount,
  type GroupedCrashlyticsReport,
} from './crashlytics-model.js';
import type {
  CrashlyticsSeverityFilter,
  CrashlyticsSubView,
} from './CrashlyticsChrome.js';

const NOOP_SUBSCRIBE = () => () => {};

function routedAppFromLocation(): string | undefined {
  const loc = currentPath();
  if (loc.tab !== 'crashlytics') return undefined;
  const raw = loc.query?.app;
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

function useRoutedCrashlyticsApp(): readonly [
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
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [clearOpen, setClearOpen] = useState(false);
  const [clearScope, setClearScope] = useState<CrashlyticsClearScope>('all');
  const [clearing, setClearing] = useState(false);
  const [togglingCollection, setTogglingCollection] = useState(false);
  const [sendingUnsent, setSendingUnsent] = useState(false);
  const [deleteUnsentOpen, setDeleteUnsentOpen] = useState(false);
  const [deletingUnsent, setDeletingUnsent] = useState(false);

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
    setDeleteUnsentOpen(false);
    setSubView('reports');
    setSeverity('all');
    setSearchQuery('');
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

  const hasUnsent = (detail?.totalUnsentCount ?? 0) > 0;
  const activeSubView: CrashlyticsSubView =
    subView === 'unsent' && !hasUnsent ? 'reports' : subView;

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

  const allGroupedReports = useMemo(
    () => groupReportsBySignature(reportsNewest),
    [reportsNewest],
  );
  const allGroupedUnsent = useMemo(
    () => groupReportsBySignature(unsentNewest),
    [unsentNewest],
  );

  const filterReports = useCallback(
    (items: readonly CrashlyticsReport[]) =>
      items.filter((report) => {
        if (severity === 'fatal' && !report.fatal) return false;
        return matchesReportQuery(report, searchQuery);
      }),
    [severity, searchQuery],
  );

  const groupedActiveReports = useMemo<GroupedCrashlyticsReport[]>(() => {
    const source = activeSubView === 'unsent' ? unsentNewest : reportsNewest;
    return groupReportsBySignature(filterReports(source));
  }, [activeSubView, filterReports, reportsNewest, unsentNewest]);

  const filteredLogs = useMemo(
    () => logsNewest.filter(({ entry }) => matchesLogQuery(entry, searchQuery)),
    [logsNewest, searchQuery],
  );

  const hasActiveFilters =
    searchQuery.trim().length > 0 || (activeSubView !== 'logs' && severity === 'fatal');

  const activeUnfilteredCount =
    activeSubView === 'logs'
      ? logsNewest.length
      : activeSubView === 'unsent'
        ? allGroupedUnsent.length
        : allGroupedReports.length;

  const showFilters = activeUnfilteredCount > FILTER_BAR_THRESHOLD || hasActiveFilters;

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

  const handleToggleCollection = useCallback(async () => {
    if (!activeAppId || !detail || togglingCollection) return;
    const nextEnabled = detail.collectionEnabled === false;
    setTogglingCollection(true);
    try {
      const result = await setCrashlyticsCollectionEnabled(live.db, {
        appId: activeAppId,
        enabled: nextEnabled,
      });
      toast({
        title: result.enabled ? 'Collection enabled' : 'Collection disabled',
        body: result.enabled
          ? `New errors for ${activeAppId} will record directly into Reports.`
          : `New errors for ${activeAppId} will queue in Unsent until sent or deleted.`,
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not update collection setting', body: msg, kind: 'error' });
    } finally {
      setTogglingCollection(false);
    }
  }, [activeAppId, detail, live.db, refresh, toast, togglingCollection]);

  const handleSendUnsent = useCallback(async () => {
    if (!activeAppId || sendingUnsent || deletingUnsent) return;
    setSendingUnsent(true);
    try {
      const result = await sendCrashlyticsUnsentReports(live.db, { appId: activeAppId });
      setSubView('reports');
      toast({
        title: 'Unsent reports sent',
        body:
          result.sentCount === 0
            ? 'No unsent reports were queued.'
            : `Moved ${pluralCount(result.sentCount, 'unsent report', 'unsent reports')} into Reports.`,
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not send unsent reports', body: msg, kind: 'error' });
    } finally {
      setSendingUnsent(false);
    }
  }, [activeAppId, deletingUnsent, live.db, refresh, sendingUnsent, toast]);

  const handleConfirmDeleteUnsent = useCallback(async () => {
    if (!activeAppId || deletingUnsent || sendingUnsent) return;
    setDeletingUnsent(true);
    try {
      const result = await deleteCrashlyticsUnsentReports(live.db, { appId: activeAppId });
      setDeleteUnsentOpen(false);
      toast({
        title: 'Unsent reports deleted',
        body:
          result.deletedCount === 0
            ? 'No unsent reports were queued.'
            : `Dropped ${pluralCount(result.deletedCount, 'unsent report', 'unsent reports')}.`,
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not delete unsent reports', body: msg, kind: 'error' });
    } finally {
      setDeletingUnsent(false);
    }
  }, [activeAppId, deletingUnsent, live.db, refresh, sendingUnsent, toast]);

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
    subView: activeSubView,
    setSubView,
    hasUnsent,
    severity,
    setSeverity,
    searchQuery,
    setSearchQuery,
    showFilters,
    expandedIds,
    setRowOpen,
    clearOpen,
    setClearOpen,
    clearScope,
    setClearScope,
    clearing,
    handleConfirmClear,
    togglingCollection,
    handleToggleCollection,
    sendingUnsent,
    handleSendUnsent,
    deleteUnsentOpen,
    setDeleteUnsentOpen,
    deletingUnsent,
    handleConfirmDeleteUnsent,
    unknownRoutedApp,
    activeAppId,
    customKeys,
    filteredLogs,
    groupedActiveReports,
    fatalCount,
    hasAnyTelemetry,
    hasActiveFilters,
    resetFilters,
  };
}
