/**
 * State, live event-feed subscription, and delivery-cursor clear hooks for the
 * Pyric Studio Cloud Messaging surface.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useToast } from '@pyric/ui/primitives';
import type { WorkerLivePlane } from '../../clients/worker-live.js';
import type { StudioWorkerRuntimeSnapshot } from '../../clients/worker-runtime.js';
import {
  listMessagingDeliveries,
  listMessagingTokens,
  type DeliveryLogEntry,
  type RegisteredToken,
} from './messaging-client.js';
import {
  FILTER_BAR_THRESHOLD,
  deliverySignature,
  formatClearDeliveriesSummary,
  keyDeliveriesNewest,
  matchesDeliveryFilter,
  matchesDeliveryQuery,
  matchesTokenFilter,
  matchesTokenQuery,
  summarizeTopics,
  type MessagingDeliveryFilter,
  type MessagingSubView,
  type MessagingTokenFilter,
} from './messaging-model.js';

const NOOP_SUBSCRIBE = () => () => {};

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

export function useMessagingData(live: WorkerLivePlane) {
  const { toast } = useToast();
  const [tokens, setTokens] = useState<RegisteredToken[]>([]);
  const [deliveries, setDeliveries] = useState<DeliveryLogEntry[]>([]);
  const [clearedSinceMs, setClearedSinceMs] = useState<number | null>(null);
  const [clearedSignatures, setClearedSignatures] = useState<ReadonlySet<string>>(() => new Set());
  const [clearedCount, setClearedCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [subView, setSubView] = useState<MessagingSubView>('deliveries');
  const [deliveryFilter, setDeliveryFilter] = useState<MessagingDeliveryFilter>('all');
  const [tokenFilter, setTokenFilter] = useState<MessagingTokenFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [clearOpen, setClearOpen] = useState(false);

  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const mountedRef = useRef(true);
  const clearedSinceRef = useRef<number | null>(clearedSinceMs);
  clearedSinceRef.current = clearedSinceMs;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(
    async (sinceOverride?: number | null) => {
      if (inFlightRef.current) {
        queuedRef.current = true;
        return;
      }
      inFlightRef.current = true;
      setRefreshing(true);
      try {
        const effectiveSince =
          sinceOverride !== undefined ? sinceOverride : clearedSinceRef.current;
        const [nextTokens, nextDeliveries] = await Promise.all([
          listMessagingTokens(live.db),
          listMessagingDeliveries(
            live.db,
            effectiveSince !== null ? { since: effectiveSince } : {},
          ),
        ]);
        if (!mountedRef.current) return;
        setTokens(nextTokens);
        setDeliveries(nextDeliveries);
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
    },
    [live.db],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    return live.feed.subscribe((event) => {
      if (event.kind === 'session_boundary') {
        clearedSinceRef.current = null;
        setClearedSinceMs(null);
        setClearedSignatures(new Set());
        setClearedCount(0);
        void refresh(null);
        return;
      }
      if (event.kind === 'service_mutation' && event.service === 'messaging') {
        void refresh();
      }
    });
  }, [live.feed, refresh]);

  const visibleDeliveries = useMemo(
    () =>
      clearedSignatures.size === 0
        ? deliveries
        : deliveries.filter((entry) => !clearedSignatures.has(deliverySignature(entry))),
    [deliveries, clearedSignatures],
  );

  const keyedDeliveries = useMemo(
    () => keyDeliveriesNewest(visibleDeliveries),
    [visibleDeliveries],
  );

  const filteredDeliveries = useMemo(
    () =>
      keyedDeliveries.filter(
        ({ entry }) =>
          matchesDeliveryFilter(entry, deliveryFilter) && matchesDeliveryQuery(entry, searchQuery),
      ),
    [keyedDeliveries, deliveryFilter, searchQuery],
  );

  const filteredTokens = useMemo(
    () =>
      tokens.filter(
        (token) => matchesTokenFilter(token, tokenFilter) && matchesTokenQuery(token, searchQuery),
      ),
    [tokens, tokenFilter, searchQuery],
  );

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    (subView === 'deliveries' ? deliveryFilter !== 'all' : tokenFilter !== 'all');

  const activeUnfilteredCount =
    subView === 'deliveries' ? keyedDeliveries.length : tokens.length;

  const showFilters = activeUnfilteredCount > FILTER_BAR_THRESHOLD || hasActiveFilters;

  const hasAnyData =
    tokens.length > 0 || visibleDeliveries.length > 0 || clearedSinceMs !== null;

  const unhandledCount = useMemo(
    () => visibleDeliveries.filter((entry) => !entry.handled).length,
    [visibleDeliveries],
  );
  const foregroundCount = useMemo(
    () => visibleDeliveries.filter((entry) => entry.route === 'foreground').length,
    [visibleDeliveries],
  );
  const backgroundCount = visibleDeliveries.length - foregroundCount;
  const receivedCount = useMemo(
    () => visibleDeliveries.filter((entry) => entry.receipt === 'received').length,
    [visibleDeliveries],
  );
  const activeTokenCount = useMemo(
    () => tokens.filter((t) => t.state === 'active').length,
    [tokens],
  );
  const unregisteredTokenCount = useMemo(
    () => tokens.filter((t) => t.state === 'unregistered').length,
    [tokens],
  );
  const unknownTokenCount = tokens.length - activeTokenCount - unregisteredTokenCount;
  const topics = useMemo(() => summarizeTopics(tokens), [tokens]);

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
    const countToClear = visibleDeliveries.length;
    if (countToClear === 0) {
      setClearOpen(false);
      return;
    }
    let maxAt = 0;
    const nextClearedSigs = new Set(clearedSignatures);
    for (const entry of visibleDeliveries) {
      if (entry.at > maxAt) maxAt = entry.at;
      nextClearedSigs.add(deliverySignature(entry));
    }
    const nextSince = maxAt > 0 ? maxAt + 1 : Date.now();
    clearedSinceRef.current = nextSince;
    setClearedSinceMs(nextSince);
    setClearedSignatures(nextClearedSigs);
    setClearedCount((prev) => prev + countToClear);
    setExpandedIds(new Set());
    setClearOpen(false);
    toast({
      title: 'Deliveries cleared',
      body: formatClearDeliveriesSummary(countToClear),
      kind: 'success',
    });
    await refresh(nextSince);
  }, [clearedSignatures, refresh, toast, visibleDeliveries]);

  const handleRestoreEarlier = useCallback(async () => {
    clearedSinceRef.current = null;
    setClearedSinceMs(null);
    setClearedSignatures(new Set());
    setClearedCount(0);
    await refresh(null);
  }, [refresh]);

  const resetFilters = useCallback(() => {
    setDeliveryFilter('all');
    setTokenFilter('all');
    setSearchQuery('');
  }, []);

  return {
    tokens,
    deliveries: visibleDeliveries,
    clearedSinceMs,
    clearedCount,
    error,
    loading,
    refreshing,
    refresh,
    subView,
    setSubView,
    deliveryFilter,
    setDeliveryFilter,
    tokenFilter,
    setTokenFilter,
    searchQuery,
    setSearchQuery,
    showFilters,
    hasActiveFilters,
    resetFilters,
    expandedIds,
    setRowOpen,
    clearOpen,
    setClearOpen,
    handleConfirmClear,
    handleRestoreEarlier,
    filteredDeliveries,
    filteredTokens,
    hasAnyData,
    unhandledCount,
    foregroundCount,
    backgroundCount,
    receivedCount,
    activeTokenCount,
    unregisteredTokenCount,
    unknownTokenCount,
    topics,
  };
}
