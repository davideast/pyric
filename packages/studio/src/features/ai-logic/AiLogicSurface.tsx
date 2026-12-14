/**
 * Pyric Studio AI Logic inspector structured around Crashlytics's content hierarchy:
 * primary stream (recorded requests or scripted queue) sits directly beneath quiet
 * underline tabs; exception notices appear only when true; filters appear only
 * when lists exceed 8 items; engine/backend status rests in a collapsed Fold below.
 */
import { useEffect, useState } from 'react';
import { EmptyState } from '@pyric/ui/agents';
import {
  SegmentedControl,
  ToastProvider,
  VirtualList,
  type SegmentedOption,
} from '@pyric/ui/primitives';
import type { WorkerLivePlane } from '../../clients/worker-live.js';
import { LiveServiceUnavailable } from '../../components/LiveServiceUnavailable.js';
import { useLiveHost } from '../../shell/live-status.js';
import { useSandboxWorkerLive } from '../../shell/use-sandbox-worker-gate.js';
import {
  VIRTUALIZE_THRESHOLD,
  type AiRecordedRequest,
  type AiRequestOutcomeFilter,
  type AiScriptStatusFilter,
  type KeyedAiScriptEntry,
} from './ai-logic-model.js';
import {
  AiClearScriptsDialog,
  AiEngineStatusFold,
  AiLogicEmptyTab,
  AiLogicExceptionNotice,
  AiScriptRow,
  WorkerPendingCard,
} from './AiLogicChrome.js';
import { AiRequestRow } from './AiRequestRow.js';
import {
  useAiLogicData,
  useWorkerRuntimeSnapshot,
  type AiLogicSubView,
} from './use-ai-logic-data.js';
import './ai-logic.css';
import './ai-logic-detail.css';

const SUB_VIEW_OPTIONS: ReadonlyArray<SegmentedOption<AiLogicSubView>> = [
  { value: 'requests', label: 'Requests' },
  { value: 'scripts', label: 'Scripts' },
];

const REQUEST_FILTER_OPTIONS: ReadonlyArray<SegmentedOption<AiRequestOutcomeFilter>> = [
  { value: 'all', label: 'All' },
  { value: 'issues', label: 'Failed / blocked' },
];

const SCRIPT_FILTER_OPTIONS: ReadonlyArray<SegmentedOption<AiScriptStatusFilter>> = [
  { value: 'all', label: 'All' },
  { value: 'queued', label: 'Queued' },
  { value: 'consumed', label: 'Consumed' },
];

function SurfaceIntro({ copy }: { readonly copy: string }) {
  return (
    <div className="studio-surface__intro ai-logic__intro">
      <p className="studio-surface__eyebrow">AI Logic</p>
      <h1 id="ai-logic-title" className="studio-surface__title">
        AI Logic
      </h1>
      <p className="studio-surface__copy">{copy}</p>
    </div>
  );
}

export function AiLogicSurface() {
  return (
    <ToastProvider regionLabel="AI Logic notifications">
      <AiLogicSurfaceInner />
    </ToastProvider>
  );
}

function AiLogicSurfaceInner() {
  const liveHost = useLiveHost();
  const live = useSandboxWorkerLive();
  const runtimeSnap = useWorkerRuntimeSnapshot(live);
  const [hostedAttached, setHostedAttached] = useState(false);

  useEffect(() => {
    if (!live) {
      setHostedAttached(false);
      return;
    }
    if (runtimeSnap && (runtimeSnap.mode !== 'hosted' || runtimeSnap.error === null)) {
      setHostedAttached(true);
    }
  }, [live, runtimeSnap]);

  if (liveHost !== null) {
    return (
      <section className="studio-surface ai-logic-surface" aria-labelledby="ai-logic-title">
        <header className="ai-logic__header">
          <SurfaceIntro copy="Firebase AI Logic connects directly to your live project in live mode." />
        </header>
        <LiveServiceUnavailable view="ai" projectId={liveHost.projectId} />
      </section>
    );
  }

  const awaitingInitialHostedAttach =
    Boolean(live) &&
    !hostedAttached &&
    runtimeSnap?.mode === 'hosted' &&
    runtimeSnap.error !== null;

  if (!live || awaitingInitialHostedAttach) {
    return (
      <section className="studio-surface ai-logic-surface" aria-labelledby="ai-logic-title">
        <header className="ai-logic__header">
          <SurfaceIntro copy="Engine status, scripted responses, and recorded model requests." />
        </header>
        <WorkerPendingCard runtimeError={awaitingInitialHostedAttach ? runtimeSnap.error : null} />
      </section>
    );
  }

  return <SandboxAiLogicViewer live={live} />;
}

function SandboxAiLogicViewer({ live }: { readonly live: WorkerLivePlane }) {
  const state = useAiLogicData(live);

  const renderRequestRow = (req: AiRecordedRequest) => (
    <AiRequestRow
      key={req.id}
      request={req}
      open={state.expandedIds.has(req.id)}
      onOpenChange={(next) => state.setRowOpen(req.id, next)}
    />
  );

  const renderScriptRow = (item: KeyedAiScriptEntry) => (
    <AiScriptRow
      key={item.key}
      index={item.index}
      entry={item.entry}
      open={state.expandedIds.has(item.key)}
      onOpenChange={(next) => state.setRowOpen(item.key, next)}
    />
  );

  return (
    <section
      className="studio-surface ai-logic-surface"
      aria-labelledby="ai-logic-title"
      data-pyric-ui="ai-logic-sandbox"
    >
      <header className="ai-logic__header">
        <SurfaceIntro copy="Engine status, scripted responses, and recorded model requests." />
        <div className="ai-logic__header-actions">
          <button
            type="button"
            className="studio-button"
            disabled={state.refreshing}
            onClick={() => void state.refresh()}
          >
            {state.refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
          {state.canClearScripts ? (
            <button
              type="button"
              className="studio-button"
              disabled={state.clearing}
              onClick={() => state.setClearOpen(true)}
            >
              Clear scripts...
            </button>
          ) : null}
        </div>
      </header>

      {state.error ? (
        <div className="ai-logic__alert" role="alert" data-pyric-ui="ai-logic-error">
          <div className="ai-logic__alert-copy">
            <p className="ai-logic__alert-title">Could not load AI Logic state</p>
            <p className="ai-logic__alert-msg">{state.error}</p>
          </div>
          <button
            type="button"
            className="studio-button"
            disabled={state.refreshing}
            onClick={() => void state.refresh()}
          >
            Retry
          </button>
        </div>
      ) : null}

      {state.loading && state.status === null ? (
        <div className="ai-logic__state-card" role="status" data-pyric-ui="ai-logic-loading">
          <EmptyState
            className="ai-logic__empty-state"
            title="Loading AI Logic status..."
            body="Querying resolved engine status and scripted queue from the local sandbox broker."
          />
        </div>
      ) : state.error !== null && state.status === null ? null : (
        <>
          <div className="ai-logic__nav">
            <SegmentedControl
              options={SUB_VIEW_OPTIONS}
              value={state.subView}
              onChange={state.setSubView}
              ariaLabel="AI Logic view"
              className="ai-logic__tabs"
            />
          </div>

          <AiLogicExceptionNotice
            status={state.status}
            scriptsSnap={state.scriptsSnap}
            subView={state.subView}
          />

          {state.showFilters ? (
            <div className="ai-logic__filters" data-pyric-ui="ai-logic-filters">
              {state.subView === 'requests' ? (
                <SegmentedControl
                  options={REQUEST_FILTER_OPTIONS}
                  value={state.requestFilter}
                  onChange={state.setRequestFilter}
                  ariaLabel="Request outcome filter"
                  className="ai-logic__pills"
                />
              ) : (
                <SegmentedControl
                  options={SCRIPT_FILTER_OPTIONS}
                  value={state.scriptFilter}
                  onChange={state.setScriptFilter}
                  ariaLabel="Script status filter"
                  className="ai-logic__pills"
                />
              )}

              <input
                type="search"
                className="ai-logic__search"
                aria-label={
                  state.subView === 'requests'
                    ? 'Search AI Logic requests'
                    : 'Search scripted responses'
                }
                placeholder={
                  state.subView === 'requests'
                    ? 'Filter by model, response, error...'
                    : 'Filter by matcher, type, payload...'
                }
                value={state.searchQuery}
                onChange={(e) => state.setSearchQuery(e.target.value)}
              />
            </div>
          ) : null}

          <div className="ai-logic__stream">
            {state.subView === 'requests' ? (
              state.filteredRequests.length === 0 ? (
                <AiLogicEmptyTab
                  subView={state.subView}
                  status={state.status}
                  scriptsSnap={state.scriptsSnap}
                  totalRequests={state.requests.length}
                  totalScripts={state.keyedScripts.length}
                  requestFilter={state.requestFilter}
                  scriptFilter={state.scriptFilter}
                  searchQuery={state.searchQuery}
                  hasActiveFilters={state.hasActiveFilters}
                  onResetFilters={state.resetFilters}
                />
              ) : state.filteredRequests.length > VIRTUALIZE_THRESHOLD ? (
                <VirtualList
                  items={state.filteredRequests}
                  estimateSize={42}
                  height="min(68vh, 680px)"
                  getItemKey={(item) => item.id}
                  renderItem={(item) => renderRequestRow(item)}
                />
              ) : (
                <div className="ai-logic__list">
                  {state.filteredRequests.map((item) => renderRequestRow(item))}
                </div>
              )
            ) : state.filteredScripts.length === 0 ? (
              <AiLogicEmptyTab
                subView={state.subView}
                status={state.status}
                scriptsSnap={state.scriptsSnap}
                totalRequests={state.requests.length}
                totalScripts={state.keyedScripts.length}
                requestFilter={state.requestFilter}
                scriptFilter={state.scriptFilter}
                searchQuery={state.searchQuery}
                hasActiveFilters={state.hasActiveFilters}
                onResetFilters={state.resetFilters}
              />
            ) : state.filteredScripts.length > VIRTUALIZE_THRESHOLD ? (
              <VirtualList
                items={state.filteredScripts}
                estimateSize={42}
                height="min(68vh, 680px)"
                getItemKey={(item) => item.key}
                renderItem={(item) => renderScriptRow(item)}
              />
            ) : (
              <div className="ai-logic__list">
                {state.filteredScripts.map((item) => renderScriptRow(item))}
              </div>
            )}
          </div>

          {state.status ? (
            <AiEngineStatusFold
              status={state.status}
              scriptsSnap={state.scriptsSnap}
              queuedCount={state.queuedScriptCount}
              totalScripts={state.keyedScripts.length}
              totalRequests={state.requests.length}
              issueCount={state.issueCount}
            />
          ) : null}

          <AiClearScriptsDialog
            open={state.clearOpen}
            clearing={state.clearing}
            scriptCount={state.keyedScripts.length}
            onOpenChange={state.setClearOpen}
            onConfirm={() => void state.handleConfirmClear()}
          />
        </>
      )}
    </section>
  );
}
