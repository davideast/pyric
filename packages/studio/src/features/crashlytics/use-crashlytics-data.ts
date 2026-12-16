/**
 * State, routing, runtime-connection, paging, and live-feed subscription hooks
 * for the Pyric Studio Crashlytics surface.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useToast } from '@pyric/ui/primitives';
import type { WorkerLivePlane } from '../../clients/worker-live.js';
import type { StudioWorkerRuntimeSnapshot } from '../../clients/worker-runtime.js';
import { currentPath, pushPath, subscribeToLocation } from '../../shell/router.js';
import {
  fetchLiveCrashlytics,
  inspectCrashlyticsApp,
  listCrashlyticsApps,
  prependUniqueReports,
  type CrashlyticsAppSummary,
  type CrashlyticsInspectData,
  type CrashlyticsPageMeta,
  type CrashlyticsReport,
} from './crashlytics-client.js';
import {
  FILTER_BAR_THRESHOLD,
  groupReportsBySignature,
  keyLogEntries,
  matchesLogQuery,
  matchesReportQuery,
  type GroupedCrashlyticsReport,
} from './crashlytics-model.js';
import type {
  CrashlyticsSeverityFilter,
  CrashlyticsSubView,
} from './CrashlyticsChrome.js';
import { useCrashlyticsActions } from './use-crashlytics-actions.js';

const NOOP_SUBSCRIBE = () => () => {};
const STUDIO_PAGE_SIZE = 50;
const FILTER_DEBOUNCE_MS = 120;

const EMPTY_PAGE: CrashlyticsPageMeta = {
  returned: 0,
  total: 0,
  hasMore: false,
  nextCursor: null,
  nextOffset: null,
};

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

export interface CrashlyticsLiveCaptureSource {
  readonly kind: 'live-capture';
  readonly projectId: string;
  readonly feed: WorkerLivePlane['feed'];
}

export type CrashlyticsDataSource = WorkerLivePlane | CrashlyticsLiveCaptureSource;

function isLiveCaptureSource(source: CrashlyticsDataSource): source is CrashlyticsLiveCaptureSource {
  return 'kind' in source && source.kind === 'live-capture';
}

export function useCrashlyticsData(source: CrashlyticsDataSource) {
  const readOnly = isLiveCaptureSource(source);
  const db = readOnly ? null : source.db;
  const feed = source.feed;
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
  const [loadingOlder, setLoadingOlder] = useState(false);

  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const mountedRef = useRef(true);
  const routedAppRef = useRef(routedApp);
  routedAppRef.current = routedApp;
  const loadedLimitRef = useRef(STUDIO_PAGE_SIZE);
  const serverFilterRef = useRef<{ fatalOnly: boolean; query: string }>({
    fatalOnly: false,
    query: '',
  });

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
      const requested = routedAppRef.current;
      const activeServerFilter = serverFilterRef.current;
      let nextApps: CrashlyticsAppSummary[];
      let nextDetail: CrashlyticsInspectData | null;
      if (db === null) {
        const snapshot = await fetchLiveCrashlytics({
          appId: requested,
          fatalOnly: activeServerFilter.fatalOnly ? true : undefined,
          query: activeServerFilter.query.length > 0 ? activeServerFilter.query : undefined,
          limit: loadedLimitRef.current,
        });
        nextApps = snapshot.apps;
        const requestedExists =
          requested !== undefined && nextApps.some((a) => a.appId === requested);
        nextDetail = requested !== undefined && !requestedExists ? null : snapshot.detail;
      } else {
        nextApps = await listCrashlyticsApps(db);
        const requestedExists =
          requested !== undefined && nextApps.some((a) => a.appId === requested);
        const selected = requestedExists
          ? requested
          : requested !== undefined
            ? undefined
            : nextApps[0]?.appId;
        nextDetail =
          selected !== undefined
            ? await inspectCrashlyticsApp(db, {
                appId: selected,
                fatalOnly: activeServerFilter.fatalOnly ? true : undefined,
                query: activeServerFilter.query.length > 0 ? activeServerFilter.query : undefined,
                limit: loadedLimitRef.current,
                includeLogs: true,
              })
            : null;
      }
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
  }, [db]);

  const activeAppSummary = useMemo(
    () => apps.find((entry) => entry.appId === (detail?.appId ?? routedApp ?? apps[0]?.appId)),
    [apps, detail?.appId, routedApp],
  );
  const activeAppId = detail?.appId ?? activeAppSummary?.appId;

  const clearExpanded = useCallback(() => {
    setExpandedIds(new Set());
  }, []);

  const actions = useCrashlyticsActions({
    db,
    readOnly,
    activeAppId,
    detail,
    severity,
    searchQuery,
    mountedRef,
    refresh,
    setSubView,
    clearExpanded,
  });

  useEffect(() => {
    actions.resetDialogs();
    setSubView('reports');
    setSeverity('all');
    setSearchQuery('');
    setExpandedIds(new Set());
    loadedLimitRef.current = STUDIO_PAGE_SIZE;
    serverFilterRef.current = { fatalOnly: false, query: '' };
    void refresh();
  }, [actions.resetDialogs, refresh, routedApp]);

  useEffect(() => {
    return feed.subscribe((event) => {
      if (
        (event.kind === 'service_mutation' && event.service === 'crashlytics') ||
        event.kind === 'session_boundary'
      ) {
        void refresh();
      }
    });
  }, [feed, refresh]);

  const hasUnsent = (detail?.totalUnsentCount ?? 0) > 0;
  const activeSubView: CrashlyticsSubView =
    subView === 'unsent' && !hasUnsent ? 'reports' : subView;

  const unknownRoutedApp =
    !loading &&
    error === null &&
    routedApp !== undefined &&
    !apps.some((entry) => entry.appId === routedApp);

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

  const activePage: CrashlyticsPageMeta = useMemo(() => {
    if (!detail?.page) return EMPTY_PAGE;
    return activeSubView === 'logs'
      ? detail.page.logs
      : activeSubView === 'unsent'
        ? detail.page.unsent
        : detail.page.reports;
  }, [activeSubView, detail?.page]);

  const activeLoadedRawCount =
    activeSubView === 'logs'
      ? detail?.logs.length ?? 0
      : activeSubView === 'unsent'
        ? detail?.unsentReports.length ?? 0
        : detail?.reports.length ?? 0;

  const hasBrokerOverflow =
    detail !== null &&
    (detail.totalReportCount > STUDIO_PAGE_SIZE ||
      detail.totalUnsentCount > STUDIO_PAGE_SIZE ||
      detail.totalLogCount > STUDIO_PAGE_SIZE);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    const fatalOnly = severity === 'fatal';
    const prev = serverFilterRef.current;
    const needsBrokerSync = hasBrokerOverflow || prev.fatalOnly || prev.query.length > 0;
    if (!needsBrokerSync) return;
    if (prev.fatalOnly === fatalOnly && prev.query === trimmed) return;
    const timer = setTimeout(() => {
      serverFilterRef.current = { fatalOnly, query: trimmed };
      loadedLimitRef.current = STUDIO_PAGE_SIZE;
      void refresh();
    }, FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [hasBrokerOverflow, refresh, searchQuery, severity]);

  const activeUnfilteredCount =
    activeSubView === 'logs'
      ? logsNewest.length
      : activeSubView === 'unsent'
        ? allGroupedUnsent.length
        : allGroupedReports.length;

  const showFilters =
    activeUnfilteredCount > FILTER_BAR_THRESHOLD || hasActiveFilters || activePage.hasMore;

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

  const handleLoadOlder = useCallback(async () => {
    if (!activeAppId || !detail || !activePage.hasMore || !activePage.nextCursor || loadingOlder) {
      return;
    }
    setLoadingOlder(true);
    try {
      const activeServerFilter = serverFilterRef.current;
      const inspectArgs = {
        appId: activeAppId,
        bucket: activeSubView,
        limit: STUDIO_PAGE_SIZE,
        cursor: activePage.nextCursor,
        fatalOnly: activeServerFilter.fatalOnly ? true : undefined,
        query: activeServerFilter.query.length > 0 ? activeServerFilter.query : undefined,
        includeLogs: activeSubView === 'logs',
      };
      const older =
        db === null
          ? (await fetchLiveCrashlytics(inspectArgs)).detail
          : await inspectCrashlyticsApp(db, inspectArgs);
      if (!mountedRef.current || !older) return;
      setDetail((prev) => {
        if (!prev || prev.appId !== activeAppId) return prev;
        const prevPage = prev.page ?? {
          reports: EMPTY_PAGE,
          unsent: EMPTY_PAGE,
          logs: EMPTY_PAGE,
        };
        if (activeSubView === 'reports') {
          const nextReports = prependUniqueReports(older.reports, prev.reports);
          loadedLimitRef.current = Math.max(loadedLimitRef.current, nextReports.length);
          const nextMeta = older.page?.reports ?? EMPTY_PAGE;
          return {
            ...prev,
            reports: nextReports,
            page: { ...prevPage, reports: { ...nextMeta, returned: nextReports.length } },
          };
        }
        if (activeSubView === 'unsent') {
          const nextUnsent = prependUniqueReports(older.unsentReports, prev.unsentReports);
          loadedLimitRef.current = Math.max(loadedLimitRef.current, nextUnsent.length);
          const nextMeta = older.page?.unsent ?? EMPTY_PAGE;
          return {
            ...prev,
            unsentReports: nextUnsent,
            page: { ...prevPage, unsent: { ...nextMeta, returned: nextUnsent.length } },
          };
        }
        const nextLogs = [...older.logs, ...prev.logs];
        loadedLimitRef.current = Math.max(loadedLimitRef.current, nextLogs.length);
        const nextMeta = older.page?.logs ?? EMPTY_PAGE;
        return {
          ...prev,
          logs: nextLogs,
          page: { ...prevPage, logs: { ...nextMeta, returned: nextLogs.length } },
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not load older entries', body: msg, kind: 'error' });
    } finally {
      if (mountedRef.current) setLoadingOlder(false);
    }
  }, [activeAppId, activePage, activeSubView, db, detail, loadingOlder, toast]);

  const resetFilters = useCallback(() => {
    setSeverity('all');
    setSearchQuery('');
  }, []);

  return {
    readOnly,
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
    activePage,
    activeLoadedRawCount,
    loadingOlder,
    handleLoadOlder,
    expandedIds,
    setRowOpen,
    unknownRoutedApp,
    activeAppId,
    customKeys,
    filteredLogs,
    groupedActiveReports,
    fatalCount,
    hasAnyTelemetry,
    hasActiveFilters,
    resetFilters,
    ...actions,
  };
}
