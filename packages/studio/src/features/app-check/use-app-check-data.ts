/**
 * State, URL app filter, runtime connection, and live event-feed subscription
 * hooks for the Pyric Studio App Check surface.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useToast } from '@pyric/ui/primitives';
import type { WorkerLivePlane } from '../../clients/worker-live.js';
import type { StudioWorkerRuntimeSnapshot } from '../../clients/worker-runtime.js';
import { currentPath, pushPath, subscribeToLocation } from '../../shell/router.js';
import {
  clearAppCheckConsumed,
  getAppCheckStatus,
  listAppCheckConsumed,
  listAppCheckTokens,
  type AppCheckConsumedData,
  type AppCheckStatusData,
  type AppCheckTokenMetadata,
} from './app-check-client.js';
import {
  FILTER_BAR_THRESHOLD,
  extractAppCheckActivity,
  formatClearConsumedSummary,
  keyTokenRecords,
  matchesActivityQuery,
  matchesConsumedQuery,
  matchesTokenFilter,
  matchesTokenQuery,
  summarizeEnforcementState,
  type AppCheckActivityEntry,
  type AppCheckSubView,
  type AppCheckTokenFilter,
} from './app-check-model.js';

const NOOP_SUBSCRIBE = () => () => {};
export const ALL_APPS_VALUE = '__all__';

export type AppCheckClearTarget =
  | { readonly kind: 'all' }
  | { readonly kind: 'single'; readonly tokenId: string };

function routedAppFromLocation(): string | undefined {
  const loc = currentPath();
  if (loc.tab !== 'app-check') return undefined;
  const raw = loc.query?.app;
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

function useRoutedAppCheckApp(): readonly [
  string | undefined,
  (appId: string | undefined) => void,
] {
  const appId = useSyncExternalStore(
    subscribeToLocation,
    routedAppFromLocation,
    () => undefined,
  );
  const setAppId = useCallback((next: string | undefined) => {
    const normalized = next && next.length > 0 && next !== ALL_APPS_VALUE ? next : undefined;
    const loc = currentPath();
    if (loc.tab === 'app-check' && loc.query?.app === normalized) return;
    pushPath(
      normalized === undefined
        ? { tab: 'app-check' }
        : { tab: 'app-check', query: { app: normalized } },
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

export function useAppCheckData(live: WorkerLivePlane) {
  const { toast } = useToast();
  const [routedApp, setRoutedApp] = useRoutedAppCheckApp();
  const [status, setStatus] = useState<AppCheckStatusData | null>(null);
  const [tokens, setTokens] = useState<AppCheckTokenMetadata[]>([]);
  const [consumed, setConsumed] = useState<AppCheckConsumedData | null>(null);
  const [activity, setActivity] = useState<AppCheckActivityEntry[]>(() =>
    extractAppCheckActivity(live.feed.history()),
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [subView, setSubView] = useState<AppCheckSubView>('tokens');
  const [tokenFilter, setTokenFilter] = useState<AppCheckTokenFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [clearTarget, setClearTarget] = useState<AppCheckClearTarget | null>(null);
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
      const requested = routedAppRef.current;
      const [nextStatus, nextTokensData, nextConsumed] = await Promise.all([
        getAppCheckStatus(live.db),
        listAppCheckTokens(live.db, {
          ...(requested !== undefined ? { appId: requested } : {}),
          includeExpired: true,
        }),
        listAppCheckConsumed(live.db),
      ]);
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      setTokens(nextTokensData.tokens);
      setConsumed(nextConsumed);
      setActivity(extractAppCheckActivity(live.feed.history()));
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
  }, [live.db, live.feed]);

  useEffect(() => {
    setClearTarget(null);
    setTokenFilter('all');
    setSearchQuery('');
    setExpandedIds(new Set());
    void refresh();
  }, [refresh, routedApp]);

  useEffect(() => {
    setActivity(extractAppCheckActivity(live.feed.history()));
    return live.feed.subscribe((event) => {
      if (
        (event.kind === 'service_mutation' && event.service === 'app_check') ||
        event.kind === 'session_boundary'
      ) {
        setActivity(extractAppCheckActivity(live.feed.history()));
        void refresh();
      }
    });
  }, [live.feed, refresh]);

  const appIds = status?.appIds ?? [];
  const unknownRoutedApp =
    !loading &&
    error === null &&
    routedApp !== undefined &&
    !appIds.includes(routedApp);

  const consumedSet = useMemo(() => new Set(consumed?.tokenIds ?? []), [consumed?.tokenIds]);

  const keyedTokens = useMemo(() => keyTokenRecords(tokens), [tokens]);

  const filteredTokens = useMemo(
    () =>
      keyedTokens.filter(
        ({ token }) =>
          matchesTokenFilter(token, tokenFilter) && matchesTokenQuery(token, searchQuery),
      ),
    [keyedTokens, tokenFilter, searchQuery],
  );

  const filteredConsumed = useMemo(
    () => (consumed?.tokenIds ?? []).filter((id) => matchesConsumedQuery(id, searchQuery)),
    [consumed?.tokenIds, searchQuery],
  );

  const filteredActivity = useMemo(
    () => activity.filter((entry) => matchesActivityQuery(entry, searchQuery)),
    [activity, searchQuery],
  );

  const hasActiveFilters =
    searchQuery.trim().length > 0 || (subView === 'tokens' && tokenFilter !== 'all');

  const activeUnfilteredCount =
    subView === 'tokens'
      ? keyedTokens.length
      : subView === 'consumed'
        ? (consumed?.count ?? 0)
        : activity.length;

  const showFilters = activeUnfilteredCount > FILTER_BAR_THRESHOLD || hasActiveFilters;

  const hasAnyData =
    (status?.recordedTokens ?? 0) > 0 || (consumed?.count ?? 0) > 0 || activity.length > 0;

  const enforcementSummary = useMemo(
    () => summarizeEnforcementState(status, tokens, activity),
    [status, tokens, activity],
  );

  const setRowOpen = useCallback((id: string, isOpen: boolean) => {
    setExpandedIds((prev) => {
      if (prev.has(id) === isOpen) return prev;
      const next = new Set(prev);
      if (isOpen) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleConfirmClear = useCallback(async () => {
    if (!clearTarget || clearing) return;
    setClearing(true);
    try {
      const result = await clearAppCheckConsumed(
        live.db,
        clearTarget.kind === 'all' ? { all: true } : { tokenId: clearTarget.tokenId },
      );
      setClearTarget(null);
      toast({
        title: 'Consumed App Check tokens cleared',
        body: formatClearConsumedSummary(result),
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not clear consumed tokens', body: msg, kind: 'error' });
    } finally {
      setClearing(false);
    }
  }, [clearTarget, clearing, live.db, refresh, toast]);

  const resetFilters = useCallback(() => {
    setTokenFilter('all');
    setSearchQuery('');
  }, []);

  return {
    routedApp,
    setRoutedApp,
    appIds,
    status,
    tokens,
    consumed,
    consumedSet,
    activity,
    enforcementSummary,
    error,
    loading,
    refreshing,
    refresh,
    subView,
    setSubView,
    tokenFilter,
    setTokenFilter,
    searchQuery,
    setSearchQuery,
    showFilters,
    hasActiveFilters,
    resetFilters,
    expandedIds,
    setRowOpen,
    clearTarget,
    setClearTarget,
    clearing,
    handleConfirmClear,
    unknownRoutedApp,
    filteredTokens,
    filteredConsumed,
    filteredActivity,
    hasAnyData,
  };
}
