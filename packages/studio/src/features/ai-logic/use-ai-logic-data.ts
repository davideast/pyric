/**
 * State, live-feed subscription, runtime snapshot, and RPC hooks for the
 * Pyric Studio AI Logic inspector.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useToast } from '@pyric/ui/primitives';
import type { SandboxEvent } from 'pyric/sandbox';
import type { WorkerLivePlane } from '../../clients/worker-live.js';
import type { StudioWorkerRuntimeSnapshot } from '../../clients/worker-runtime.js';
import { foldSessionEventLog } from '../../events/fold.js';
import {
  clearAiLogicScripts,
  getAiLogicStatus,
  listAiLogicScripts,
  type AiLogicStatus,
  type AiScriptsSnapshot,
} from './ai-logic-client.js';
import {
  FILTER_BAR_THRESHOLD,
  isRequestIssue,
  keyScriptEntries,
  matchesRequestQuery,
  matchesScriptQuery,
  pluralCount,
  selectAiRequests,
  type AiRequestOutcomeFilter,
  type AiScriptStatusFilter,
} from './ai-logic-model.js';

export type AiLogicSubView = 'requests' | 'scripts';

const NOOP_SUBSCRIBE = () => () => {};
const EVENT_CAP = 500;

function isRelevantAiEvent(event: SandboxEvent): boolean {
  if (event.kind === 'session_boundary') return true;
  if (event.kind === 'operation' && event.service === 'ai') return true;
  if (event.kind === 'service_mutation' && event.service === 'ai') return true;
  return false;
}

function capRelevant(events: readonly SandboxEvent[]): readonly SandboxEvent[] {
  const filtered = events.filter(isRelevantAiEvent);
  return filtered.length <= EVENT_CAP ? filtered : filtered.slice(-EVENT_CAP);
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

export function useAiLogicData(live: WorkerLivePlane) {
  const { toast } = useToast();
  const [events, setEvents] = useState<readonly SandboxEvent[]>(() =>
    capRelevant(live.feed.history()),
  );
  const [status, setStatus] = useState<AiLogicStatus | null>(null);
  const [scriptsSnap, setScriptsSnap] = useState<AiScriptsSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [subView, setSubView] = useState<AiLogicSubView>('requests');
  const [requestFilter, setRequestFilter] = useState<AiRequestOutcomeFilter>('all');
  const [scriptFilter, setScriptFilter] = useState<AiScriptStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const mountedRef = useRef(true);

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
      const [nextStatus, nextScripts] = await Promise.all([
        getAiLogicStatus(live.db),
        listAiLogicScripts(live.db),
      ]);
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      setScriptsSnap(nextScripts);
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
    setEvents(capRelevant(live.feed.history()));
    void refresh();
    const unsub = live.feed.subscribe((event) => {
      if (!isRelevantAiEvent(event)) return;
      setEvents((prev) => capRelevant(foldSessionEventLog(prev, event)));
      void refresh();
    });
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      unsub();
      window.removeEventListener('focus', onFocus);
    };
  }, [live.feed, refresh]);

  const handleSubViewChange = useCallback(
    (next: AiLogicSubView) => {
      setSubView(next);
      setSearchQuery('');
      if (next === 'scripts') {
        void refresh();
      }
    },
    [refresh],
  );

  const requests = useMemo(() => selectAiRequests(events), [events]);
  const issueCount = useMemo(() => requests.filter(isRequestIssue).length, [requests]);

  const filteredRequests = useMemo(
    () =>
      requests.filter((req) => {
        if (requestFilter === 'issues' && !isRequestIssue(req)) return false;
        return matchesRequestQuery(req, searchQuery);
      }),
    [requests, requestFilter, searchQuery],
  );

  const keyedScripts = useMemo(
    () => keyScriptEntries(scriptsSnap?.scripts ?? []),
    [scriptsSnap],
  );
  const queuedScriptCount = useMemo(
    () => keyedScripts.filter((item) => !item.entry.consumed).length,
    [keyedScripts],
  );
  const consumedScriptCount = keyedScripts.length - queuedScriptCount;

  const filteredScripts = useMemo(
    () =>
      keyedScripts.filter(({ entry }) => {
        if (scriptFilter === 'queued' && entry.consumed) return false;
        if (scriptFilter === 'consumed' && !entry.consumed) return false;
        return matchesScriptQuery(entry, searchQuery);
      }),
    [keyedScripts, scriptFilter, searchQuery],
  );

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    (subView === 'requests' && requestFilter !== 'all') ||
    (subView === 'scripts' && scriptFilter !== 'all');

  const activeUnfilteredCount =
    subView === 'requests' ? requests.length : keyedScripts.length;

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

  const canClearScripts =
    status?.engine === 'scripted' &&
    scriptsSnap?.available !== false &&
    keyedScripts.length > 0;

  const handleConfirmClear = useCallback(async () => {
    if (clearing) return;
    setClearing(true);
    const prevCount = keyedScripts.length;
    try {
      await clearAiLogicScripts(live.db);
      setClearOpen(false);
      setExpandedIds(new Set());
      toast({
        title: 'Scripted queue cleared',
        body: `Removed ${pluralCount(prevCount, 'scripted response', 'scripted responses')} from the local engine.`,
        kind: 'success',
      });
      await refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: 'Could not clear scripted queue', body: msg, kind: 'error' });
    } finally {
      setClearing(false);
    }
  }, [clearing, keyedScripts.length, live.db, refresh, toast]);

  const resetFilters = useCallback(() => {
    setRequestFilter('all');
    setScriptFilter('all');
    setSearchQuery('');
  }, []);

  return {
    status,
    scriptsSnap,
    error,
    loading,
    refreshing,
    refresh,
    subView,
    setSubView: handleSubViewChange,
    requestFilter,
    setRequestFilter,
    scriptFilter,
    setScriptFilter,
    searchQuery,
    setSearchQuery,
    showFilters,
    hasActiveFilters,
    resetFilters,
    expandedIds,
    setRowOpen,
    requests,
    issueCount,
    filteredRequests,
    keyedScripts,
    queuedScriptCount,
    consumedScriptCount,
    filteredScripts,
    canClearScripts,
    clearOpen,
    setClearOpen,
    clearing,
    handleConfirmClear,
  };
}
