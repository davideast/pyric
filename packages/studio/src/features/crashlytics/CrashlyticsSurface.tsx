/**
 * Pyric Studio Crashlytics surface.
 *
 * Composes shared `@pyric/ui` primitives (`Badge`, `ConfirmDialog`, `CopyButton`,
 * `EmptyState`, `Fold`, `JsonView`, `SegmentedControl`, `ToastProvider`,
 * `VirtualList`), `LiveServiceUnavailable`, and `.studio-*` styles so design,
 * keyboard accessibility, and light/dark tokens match sibling Studio surfaces.
 */
import { useEffect, useMemo, useState } from 'react';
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
  formatAppShortLabel,
  pluralCount,
  type GroupedCrashlyticsReport,
} from './crashlytics-model.js';
import {
  CrashlyticsClearDialog,
  CrashlyticsEmptyTab,
  CrashlyticsLogRow,
  CrashlyticsSummaryStrip,
  WorkerPendingCard,
  type CrashlyticsSeverityFilter,
  type CrashlyticsSubView,
} from './CrashlyticsChrome.js';
import { CrashlyticsReportRow } from './CrashlyticsReportRow.js';
import {
  useCrashlyticsData,
  useWorkerRuntimeSnapshot,
  type CrashlyticsOrderMode,
} from './use-crashlytics-data.js';
import './crashlytics.css';
import './crashlytics-detail.css';

const SEVERITY_OPTIONS: ReadonlyArray<SegmentedOption<CrashlyticsSeverityFilter>> = [
  { value: 'all', label: 'All' },
  { value: 'fatal', label: 'Fatal', tone: 'error' },
];

const ORDER_OPTIONS: ReadonlyArray<SegmentedOption<CrashlyticsOrderMode>> = [
  { value: 'flat', label: 'Chronological' },
  { value: 'grouped', label: 'Grouped' },
];

function isCrashlyticsPassThrough(passThrough: readonly string[] | undefined): boolean {
  if (!passThrough) return false;
  return passThrough.some(
    (spec) => spec === 'firebase/crashlytics' || spec.startsWith('firebase/crashlytics/'),
  );
}

function SurfaceIntro({ copy }: { readonly copy: string }) {
  return (
    <div className="studio-surface__intro crashlytics__intro">
      <p className="studio-surface__eyebrow">Crashlytics</p>
      <h1 id="crashlytics-title" className="studio-surface__title">
        Crashlytics
      </h1>
      <p className="studio-surface__copy">{copy}</p>
    </div>
  );
}

export function CrashlyticsSurface() {
  return (
    <ToastProvider regionLabel="Crashlytics notifications">
      <CrashlyticsSurfaceInner />
    </ToastProvider>
  );
}

function CrashlyticsSurfaceInner() {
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

  const passThrough = isCrashlyticsPassThrough(liveHost?.passThrough);

  if (liveHost !== null) {
    return (
      <section className="studio-surface crashlytics-surface" aria-labelledby="crashlytics-title">
        <header className="crashlytics__header">
          <SurfaceIntro
            copy={
              passThrough
                ? 'Crashlytics is passed through directly to Firebase under live mode.'
                : 'Crashlytics telemetry is silenced locally under live mode with zero egress to Google.'
            }
          />
        </header>
        <LiveServiceUnavailable
          view="crashlytics"
          projectId={liveHost.projectId}
          passThrough={passThrough}
        />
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
      <section className="studio-surface crashlytics-surface" aria-labelledby="crashlytics-title">
        <header className="crashlytics__header">
          <SurfaceIntro copy="Inspect recorded crash reports, breadcrumbs, logs, and clear per-app sandbox state." />
        </header>
        <WorkerPendingCard runtimeError={awaitingInitialHostedAttach ? runtimeSnap.error : null} />
      </section>
    );
  }

  return <SandboxCrashlyticsViewer live={live} />;
}

function SandboxCrashlyticsViewer({ live }: { readonly live: WorkerLivePlane }) {
  const state = useCrashlyticsData(live);

  const appOptions = useMemo<ReadonlyArray<SegmentedOption<string>>>(
    () =>
      state.apps.map((entry) => ({
        value: entry.appId,
        label: (
          <span className="crashlytics__app-option" title={entry.appId}>
            <span className="crashlytics__app-name">{formatAppShortLabel(entry.appId)}</span>
            <span className="crashlytics__app-meta">
              {pluralCount(entry.reportCount, 'report', 'reports')} ·{' '}
              {pluralCount(entry.logCount, 'log', 'logs')}
            </span>
          </span>
        ),
      })),
    [state.apps],
  );

  const subViewOptions = useMemo<ReadonlyArray<SegmentedOption<CrashlyticsSubView>>>(
    () => [
      { value: 'reports', label: `Reports (${state.filteredReports.length})` },
      { value: 'unsent', label: `Unsent (${state.filteredUnsent.length})` },
      { value: 'logs', label: `Logs (${state.filteredLogs.length})` },
    ],
    [state.filteredReports.length, state.filteredUnsent.length, state.filteredLogs.length],
  );

  const renderReportEntry = (item: GroupedCrashlyticsReport) => (
    <CrashlyticsReportRow
      key={item.key}
      report={item.report}
      open={state.expandedIds.has(item.key)}
      onOpenChange={(next) => state.setRowOpen(item.key, next)}
      occurrenceCount={item.count}
      firstTimestampMs={item.firstTimestampMs}
      currentAppCustomKeys={state.detail?.customKeys}
    />
  );

  return (
    <section
      className="studio-surface crashlytics-surface"
      aria-labelledby="crashlytics-title"
      data-pyric-ui="crashlytics-sandbox"
    >
      <header className="crashlytics__header">
        <SurfaceIntro copy="Inspect recorded crash reports, breadcrumbs, logs, and clear per-app sandbox state." />
        <div className="crashlytics__header-actions">
          <button
            type="button"
            className="studio-button"
            disabled={state.refreshing}
            onClick={() => void state.refresh()}
          >
            {state.refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          {state.activeAppId && state.hasAnyTelemetry ? (
            <button
              type="button"
              className="studio-button studio-button--danger"
              disabled={state.clearing}
              onClick={() => {
                state.setClearScope('all');
                state.setClearOpen(true);
              }}
            >
              Clear app…
            </button>
          ) : null}
        </div>
      </header>

      {state.error ? (
        <div className="crashlytics__alert" role="alert" data-pyric-ui="crashlytics-error">
          <div className="crashlytics__alert-copy">
            <p className="crashlytics__alert-title">Could not load Crashlytics telemetry</p>
            <p className="crashlytics__alert-msg">{state.error}</p>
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

      {state.loading && state.apps.length === 0 && state.detail === null ? (
        <div className="crashlytics__state-card" role="status" data-pyric-ui="crashlytics-loading">
          <EmptyState
            className="crashlytics__empty-state"
            title="Loading Crashlytics telemetry…"
            body="Querying captured reports, unsent queues, and logs from the local sandbox broker."
          />
        </div>
      ) : state.error !== null && state.detail === null ? null : state.unknownRoutedApp ? (
        <div
          className="crashlytics__state-card"
          role="status"
          data-pyric-ui="crashlytics-unknown-app"
        >
          <EmptyState
            className="crashlytics__empty-state"
            title="No Crashlytics data for this app"
            body={
              <>
                App <code className="mono">{state.routedApp}</code> has no recorded reports or logs
                in this sandbox session.
              </>
            }
          />
          <button
            type="button"
            className="studio-button"
            onClick={() => state.setRoutedApp(state.apps[0]?.appId)}
          >
            {state.apps.length > 0 ? 'View recorded apps' : 'Clear app filter'}
          </button>
        </div>
      ) : state.detail === null || (state.apps.length === 0 && !state.hasAnyTelemetry) ? (
        <div className="crashlytics__state-card" data-pyric-ui="crashlytics-empty">
          <EmptyState
            className="crashlytics__empty-state"
            title="No Crashlytics reports or logs recorded yet"
            body={
              <>
                Call <code className="mono">recordError()</code> or{' '}
                <code className="mono">log()</code> from Web (
                <code className="mono">firebase/crashlytics</code>), Android, iOS, or Flutter to
                inspect captured errors, stack traces, and breadcrumbs locally with zero egress.
              </>
            }
          />
        </div>
      ) : (
        <>
          {state.apps.length > 1 && state.activeAppId ? (
            <div className="crashlytics__app-bar">
              <SegmentedControl
                options={appOptions}
                value={state.activeAppId}
                onChange={state.setRoutedApp}
                ariaLabel="Crashlytics apps"
                className="crashlytics__segmented crashlytics__segmented--apps"
              />
            </div>
          ) : null}

          <CrashlyticsSummaryStrip
            detail={state.detail}
            fatalCount={state.fatalCount}
            customKeys={state.customKeys}
          />

          <div className="studio-panel crashlytics__panel">
            <div className="crashlytics__toolbar">
              <SegmentedControl
                options={subViewOptions}
                value={state.subView}
                onChange={state.setSubView}
                ariaLabel="Crashlytics view"
                className="crashlytics__segmented"
              />

              <div className="crashlytics__filters">
                {state.subView !== 'logs' ? (
                  <SegmentedControl
                    options={SEVERITY_OPTIONS}
                    value={state.severity}
                    onChange={state.setSeverity}
                    ariaLabel="Severity filter"
                    className="crashlytics__segmented"
                  />
                ) : null}

                {state.duplicatesPresent ? (
                  <SegmentedControl
                    options={ORDER_OPTIONS}
                    value={state.effectiveOrderMode}
                    onChange={state.setOrderMode}
                    ariaLabel="Report grouping"
                    className="crashlytics__segmented"
                  />
                ) : null}

                <input
                  type="search"
                  className="crashlytics__search"
                  aria-label={state.subView === 'logs' ? 'Search logs' : 'Search reports'}
                  placeholder={
                    state.subView === 'logs' ? 'Filter logs…' : 'Filter by error, code, stack…'
                  }
                  value={state.searchQuery}
                  onChange={(e) => state.setSearchQuery(e.target.value)}
                />
              </div>
            </div>

            <div className="crashlytics__body">
              {state.subView === 'logs' ? (
                state.filteredLogs.length === 0 ? (
                  <CrashlyticsEmptyTab
                    subView={state.subView}
                    detail={state.detail}
                    severity={state.severity}
                    searchQuery={state.searchQuery}
                    hasActiveFilters={state.hasActiveFilters}
                    onResetFilters={state.resetFilters}
                  />
                ) : state.filteredLogs.length > VIRTUALIZE_THRESHOLD ? (
                  <VirtualList
                    items={state.filteredLogs}
                    estimateSize={40}
                    height="min(68vh, 680px)"
                    getItemKey={(item) => item.key}
                    renderItem={(item) => <CrashlyticsLogRow entry={item.entry} />}
                  />
                ) : (
                  <div className="crashlytics__logs" role="list">
                    {state.filteredLogs.map(({ key, entry }) => (
                      <div key={key} role="listitem">
                        <CrashlyticsLogRow entry={entry} />
                      </div>
                    ))}
                  </div>
                )
              ) : state.groupedActiveReports.length === 0 ? (
                <CrashlyticsEmptyTab
                  subView={state.subView}
                  detail={state.detail}
                  severity={state.severity}
                  searchQuery={state.searchQuery}
                  hasActiveFilters={state.hasActiveFilters}
                  onResetFilters={state.resetFilters}
                />
              ) : state.groupedActiveReports.length > VIRTUALIZE_THRESHOLD ? (
                <VirtualList
                  items={state.groupedActiveReports}
                  estimateSize={46}
                  height="min(68vh, 680px)"
                  getItemKey={(item) => item.key}
                  renderItem={(item) => renderReportEntry(item)}
                />
              ) : (
                <div className="crashlytics__list">
                  {state.groupedActiveReports.map((item) => renderReportEntry(item))}
                </div>
              )}
            </div>
          </div>

          {state.activeAppId ? (
            <CrashlyticsClearDialog
              open={state.clearOpen}
              clearing={state.clearing}
              appId={state.activeAppId}
              detail={state.detail}
              scope={state.clearScope}
              onScopeChange={state.setClearScope}
              onOpenChange={state.setClearOpen}
              onConfirm={() => void state.handleConfirmClear()}
            />
          ) : null}
        </>
      )}
    </section>
  );
}
