/**
 * Pyric Studio Crashlytics surface structured around one user goal:
 * "See what just crashed in my app and why."
 *
 * Primary content (crash report list) sits directly beneath quiet Traffic-style
 * underline tabs; exception notices appear only when true; filters appear only
 * when the list is long enough to need them; tertiary app metadata rests in a
 * collapsed `App details` Fold below the list.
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
import { useStudioEventFeed } from '../../shell/studio-events.js';
import { useSandboxWorkerLive } from '../../shell/use-sandbox-worker-gate.js';
import {
  VIRTUALIZE_THRESHOLD,
  formatAppShortLabel,
  type GroupedCrashlyticsReport,
} from './crashlytics-model.js';
import {
  CrashlyticsAppDetailsFold,
  CrashlyticsClearDialog,
  CrashlyticsEmptyTab,
  CrashlyticsExceptionNotice,
  CrashlyticsLogRow,
  WorkerPendingCard,
  type CrashlyticsSeverityFilter,
  type CrashlyticsSubView,
} from './CrashlyticsChrome.js';
import {
  CrashlyticsDeleteUnsentDialog,
  CrashlyticsPaginationBar,
  CrashlyticsUnsentBar,
} from './CrashlyticsControls.js';
import { CrashlyticsReportRow } from './CrashlyticsReportRow.js';
import {
  useCrashlyticsData,
  useWorkerRuntimeSnapshot,
  type CrashlyticsDataSource,
} from './use-crashlytics-data.js';
import './crashlytics.css';
import './crashlytics-detail.css';

const SEVERITY_OPTIONS: ReadonlyArray<SegmentedOption<CrashlyticsSeverityFilter>> = [
  { value: 'all', label: 'All' },
  { value: 'fatal', label: 'Fatal' },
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
  const studioFeed = useStudioEventFeed();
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
    if (liveHost.telemetry === 'capture' && !passThrough) {
      return (
        <CrashlyticsViewer
          source={{ kind: 'live-capture', projectId: liveHost.projectId, feed: studioFeed }}
          liveProjectId={liveHost.projectId}
        />
      );
    }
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
          <SurfaceIntro copy="Crash reports and logs recorded by your app." />
        </header>
        <WorkerPendingCard runtimeError={awaitingInitialHostedAttach ? runtimeSnap.error : null} />
      </section>
    );
  }

  return <CrashlyticsViewer source={live} />;
}

function CrashlyticsViewer({
  source,
  liveProjectId,
}: {
  readonly source: CrashlyticsDataSource;
  readonly liveProjectId?: string;
}) {
  const state = useCrashlyticsData(source);

  const appOptions = useMemo<ReadonlyArray<SegmentedOption<string>>>(
    () =>
      state.apps.map((entry) => ({
        value: entry.appId,
        label: (
          <span className="crashlytics__app-name" title={entry.appId}>
            {formatAppShortLabel(entry.appId)}
          </span>
        ),
      })),
    [state.apps],
  );

  const subViewOptions = useMemo<ReadonlyArray<SegmentedOption<CrashlyticsSubView>>>(() => {
    const items: SegmentedOption<CrashlyticsSubView>[] = [{ value: 'reports', label: 'Reports' }];
    if (state.hasUnsent) {
      items.push({ value: 'unsent', label: 'Unsent' });
    }
    items.push({ value: 'logs', label: 'Logs' });
    return items;
  }, [state.hasUnsent]);

  const renderReportEntry = (item: GroupedCrashlyticsReport) => (
    <CrashlyticsReportRow
      key={item.key}
      report={item.report}
      occurrences={item.occurrences}
      open={state.expandedIds.has(item.key)}
      onOpenChange={(next) => state.setRowOpen(item.key, next)}
      currentAppCustomKeys={state.detail?.customKeys}
      onExportReport={(reportId) => void state.handleExportReport(reportId)}
    />
  );

  return (
    <section
      className="studio-surface crashlytics-surface"
      aria-labelledby="crashlytics-title"
      data-pyric-ui={state.readOnly ? 'crashlytics-live-capture' : 'crashlytics-sandbox'}
    >
      <header className="crashlytics__header">
        <SurfaceIntro
          copy={
            state.readOnly
              ? `Live-session Crashlytics capture for ${liveProjectId ?? 'live host'} in local host memory with zero Google egress.`
              : 'Crash reports and logs recorded by your app.'
          }
        />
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
            <>
              <button
                type="button"
                className="studio-button"
                data-crashlytics-control="export-json"
                disabled={state.exporting}
                onClick={() => void state.handleExportApp()}
              >
                {state.exporting ? 'Exporting...' : 'Export JSON'}
              </button>
              {!state.readOnly ? (
                <button
                  type="button"
                  className="studio-button"
                  disabled={state.clearing}
                  onClick={() => {
                    state.setClearScope('all');
                    state.setClearOpen(true);
                  }}
                >
                  Clear…
                </button>
              ) : null}
            </>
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
          <div className="crashlytics__nav">
            {state.apps.length > 1 && state.activeAppId ? (
              <SegmentedControl
                options={appOptions}
                value={state.activeAppId}
                onChange={state.setRoutedApp}
                ariaLabel="Crashlytics apps"
                className="crashlytics__apps"
              />
            ) : null}

            <SegmentedControl
              options={subViewOptions}
              value={state.subView}
              onChange={state.setSubView}
              ariaLabel="Crashlytics view"
              className="crashlytics__tabs"
            />
          </div>

          <CrashlyticsExceptionNotice
            detail={state.detail}
            togglingCollection={state.togglingCollection}
            onToggleCollection={
              state.readOnly ? undefined : () => void state.handleToggleCollection()
            }
          />

          {!state.readOnly && state.subView === 'unsent' && state.detail.totalUnsentCount > 0 ? (
            <CrashlyticsUnsentBar
              unsentCount={state.detail.totalUnsentCount}
              sending={state.sendingUnsent}
              deleting={state.deletingUnsent}
              onSend={() => void state.handleSendUnsent()}
              onRequestDelete={() => state.setDeleteUnsentOpen(true)}
            />
          ) : null}

          {state.showFilters ? (
            <div className="crashlytics__filters" data-pyric-ui="crashlytics-filters">
              {state.subView !== 'logs' ? (
                <SegmentedControl
                  options={SEVERITY_OPTIONS}
                  value={state.severity}
                  onChange={state.setSeverity}
                  ariaLabel="Severity filter"
                  className="crashlytics__pills"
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
          ) : null}

          <div className="crashlytics__stream">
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
                  estimateSize={38}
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
                estimateSize={42}
                height="min(68vh, 680px)"
                getItemKey={(item) => item.key}
                renderItem={(item) => renderReportEntry(item)}
              />
            ) : (
              <div className="crashlytics__list">
                {state.groupedActiveReports.map((item) => renderReportEntry(item))}
              </div>
            )}

            {state.activePage.hasMore ? (
              <CrashlyticsPaginationBar
                loadedCount={state.activeLoadedRawCount}
                totalCount={state.activePage.total}
                nounSingular={
                  state.subView === 'logs'
                    ? 'log'
                    : state.subView === 'unsent'
                      ? 'unsent report'
                      : 'report'
                }
                nounPlural={
                  state.subView === 'logs'
                    ? 'logs'
                    : state.subView === 'unsent'
                      ? 'unsent reports'
                      : 'reports'
                }
                filtered={state.hasActiveFilters}
                loading={state.loadingOlder}
                onLoadOlder={() => void state.handleLoadOlder()}
              />
            ) : null}
          </div>

          {state.activeAppId ? (
            <>
              <CrashlyticsAppDetailsFold
                appId={state.activeAppId}
                detail={state.detail}
                fatalCount={state.fatalCount}
                customKeys={state.customKeys}
                togglingCollection={state.togglingCollection}
                onToggleCollection={
                  state.readOnly ? undefined : () => void state.handleToggleCollection()
                }
                updatingRetention={state.updatingRetention}
                onSetRetention={
                  state.readOnly ? undefined : (cap) => void state.handleSetRetention(cap)
                }
              />

              {!state.readOnly ? (
                <>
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

                  <CrashlyticsDeleteUnsentDialog
                    open={state.deleteUnsentOpen}
                    deleting={state.deletingUnsent}
                    appId={state.activeAppId}
                    unsentCount={state.detail.totalUnsentCount}
                    onOpenChange={state.setDeleteUnsentOpen}
                    onConfirm={() => void state.handleConfirmDeleteUnsent()}
                  />
                </>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
