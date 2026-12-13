/**
 * Pyric Studio App Check surface structured around one user goal:
 * "Inspect minted App Check token metadata, consumed limited-use IDs, and local
 * enforcement/debug state without exposing raw JWTs."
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
  type AppCheckSubView,
  type AppCheckTokenFilter,
} from './app-check-model.js';
import {
  AppCheckActivityRow,
  AppCheckClearDialog,
  AppCheckConsumedRow,
  AppCheckEmptyTab,
  AppCheckEnforcementFold,
  AppCheckExceptionNotice,
  AppCheckPendingCard,
} from './AppCheckChrome.js';
import { AppCheckTokenRow } from './AppCheckTokenRow.js';
import {
  ALL_APPS_VALUE,
  useAppCheckData,
  useWorkerRuntimeSnapshot,
} from './use-app-check-data.js';
import './app-check.css';
import './app-check-detail.css';

const SUB_VIEW_OPTIONS: ReadonlyArray<SegmentedOption<AppCheckSubView>> = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'consumed', label: 'Consumed' },
  { value: 'activity', label: 'Activity' },
];

const TOKEN_FILTER_OPTIONS: ReadonlyArray<SegmentedOption<AppCheckTokenFilter>> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'expired', label: 'Expired' },
  { value: 'limited', label: 'Limited-use' },
];

function SurfaceIntro({ copy }: { readonly copy: string }) {
  return (
    <div className="studio-surface__intro app-check__intro">
      <p className="studio-surface__eyebrow">App Check</p>
      <h1 id="app-check-title" className="studio-surface__title">
        App Check
      </h1>
      <p className="studio-surface__copy">{copy}</p>
    </div>
  );
}

export function AppCheckSurface() {
  return (
    <ToastProvider regionLabel="App Check notifications">
      <AppCheckSurfaceInner />
    </ToastProvider>
  );
}

function AppCheckSurfaceInner() {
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
      <section className="studio-surface app-check-surface" aria-labelledby="app-check-title">
        <header className="app-check__header">
          <SurfaceIntro copy="App Check uses the real Firebase SDK in live mode so attestation tokens reach Firebase directly." />
        </header>
        <LiveServiceUnavailable view="app-check" projectId={liveHost.projectId} />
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
      <section className="studio-surface app-check-surface" aria-labelledby="app-check-title">
        <header className="app-check__header">
          <SurfaceIntro copy="Metadata-only minted tokens, consumed limited-use IDs, and local enforcement state." />
        </header>
        <AppCheckPendingCard runtimeError={awaitingInitialHostedAttach ? runtimeSnap.error : null} />
      </section>
    );
  }

  return <SandboxAppCheckViewer live={live} />;
}

function SandboxAppCheckViewer({ live }: { readonly live: WorkerLivePlane }) {
  const state = useAppCheckData(live);

  const appOptions = useMemo<ReadonlyArray<SegmentedOption<string>>>(
    () => [
      { value: ALL_APPS_VALUE, label: 'All apps' },
      ...state.appIds.map((appId) => ({
        value: appId,
        label: (
          <span className="app-check__app-name" title={appId}>
            {formatAppShortLabel(appId)}
          </span>
        ),
      })),
    ],
    [state.appIds],
  );

  const consumedCount = state.consumed?.count ?? 0;

  return (
    <section
      className="studio-surface app-check-surface"
      aria-labelledby="app-check-title"
      data-pyric-ui="app-check-sandbox"
    >
      <header className="app-check__header">
        <SurfaceIntro copy="Metadata-only minted tokens, consumed limited-use IDs, and local enforcement state." />
        <div className="app-check__header-actions">
          <button
            type="button"
            className="studio-button"
            disabled={state.refreshing}
            onClick={() => void state.refresh()}
          >
            {state.refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
          {consumedCount > 0 ? (
            <button
              type="button"
              className="studio-button"
              disabled={state.clearing}
              onClick={() => state.setClearTarget({ kind: 'all' })}
            >
              Clear consumed...
            </button>
          ) : null}
        </div>
      </header>

      {state.error ? (
        <div className="app-check__alert" role="alert" data-pyric-ui="app-check-error">
          <div className="app-check__alert-copy">
            <p className="app-check__alert-title">Could not load App Check state</p>
            <p className="app-check__alert-msg">{state.error}</p>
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
        <div className="app-check__state-card" role="status" data-pyric-ui="app-check-loading">
          <EmptyState
            className="app-check__empty-state"
            title="Loading App Check state..."
            body="Querying metadata-only minted token records and consumed limited-use IDs from the local sandbox."
          />
        </div>
      ) : state.error !== null && state.status === null ? null : state.unknownRoutedApp ? (
        <div
          className="app-check__state-card"
          role="status"
          data-pyric-ui="app-check-unknown-app"
        >
          <EmptyState
            className="app-check__empty-state"
            title="No App Check tokens for this app"
            body={
              <>
                App <code className="mono">{state.routedApp}</code> has no recorded App Check token
                mints in this sandbox session.
              </>
            }
          />
          <button
            type="button"
            className="studio-button"
            onClick={() => state.setRoutedApp(undefined)}
          >
            {state.appIds.length > 0 ? 'View all apps' : 'Clear app filter'}
          </button>
        </div>
      ) : !state.hasAnyData ? (
        <>
          <div className="app-check__state-card" data-pyric-ui="app-check-empty">
            <EmptyState
              className="app-check__empty-state"
              title="No App Check tokens or activity recorded yet"
              body={
                <>
                  Call <code className="mono">initializeAppCheck()</code> and{' '}
                  <code className="mono">getToken()</code> or{' '}
                  <code className="mono">getLimitedUseToken()</code> from{' '}
                  <code className="mono">firebase/app-check</code>, or verify tokens with{' '}
                  <code className="mono">firebase-admin/app-check</code>, to inspect metadata locally
                  without exposing raw JWT strings.
                </>
              }
            />
          </div>
          <AppCheckEnforcementFold
            status={state.status}
            enforcement={state.enforcementSummary}
          />
        </>
      ) : (
        <>
          <div className="app-check__nav">
            {state.appIds.length > 1 ? (
              <SegmentedControl
                options={appOptions}
                value={state.routedApp ?? ALL_APPS_VALUE}
                onChange={(val) =>
                  state.setRoutedApp(val === ALL_APPS_VALUE ? undefined : val)
                }
                ariaLabel="App Check apps"
                className="app-check__apps"
              />
            ) : null}

            <SegmentedControl
              options={SUB_VIEW_OPTIONS}
              value={state.subView}
              onChange={state.setSubView}
              ariaLabel="App Check view"
              className="app-check__tabs"
            />
          </div>

          <AppCheckExceptionNotice
            status={state.status}
            consumed={state.consumed}
            enforcement={state.enforcementSummary}
          />

          {state.showFilters ? (
            <div className="app-check__filters" data-pyric-ui="app-check-filters">
              {state.subView === 'tokens' ? (
                <SegmentedControl
                  options={TOKEN_FILTER_OPTIONS}
                  value={state.tokenFilter}
                  onChange={state.setTokenFilter}
                  ariaLabel="Token filter"
                  className="app-check__pills"
                />
              ) : null}

              <input
                type="search"
                className="app-check__search"
                aria-label={
                  state.subView === 'tokens'
                    ? 'Search tokens'
                    : state.subView === 'consumed'
                      ? 'Search consumed token IDs'
                      : 'Search App Check activity'
                }
                placeholder={
                  state.subView === 'tokens'
                    ? 'Filter by jti, app, project, issuer...'
                    : state.subView === 'consumed'
                      ? 'Filter consumed token IDs...'
                      : 'Filter by event, app, reason...'
                }
                value={state.searchQuery}
                onChange={(e) => state.setSearchQuery(e.target.value)}
              />
            </div>
          ) : null}

          <div className="app-check__stream">
            {state.subView === 'tokens' ? (
              state.filteredTokens.length === 0 ? (
                <AppCheckEmptyTab
                  subView="tokens"
                  totalCount={state.tokens.length}
                  tokenFilter={state.tokenFilter}
                  searchQuery={state.searchQuery}
                  hasActiveFilters={state.hasActiveFilters}
                  onResetFilters={state.resetFilters}
                />
              ) : state.filteredTokens.length > VIRTUALIZE_THRESHOLD ? (
                <VirtualList
                  items={state.filteredTokens}
                  estimateSize={42}
                  height="min(68vh, 680px)"
                  getItemKey={(item) => item.key}
                  renderItem={({ key, token }) => (
                    <AppCheckTokenRow
                      key={key}
                      token={token}
                      consumed={state.consumedSet.has(token.jti)}
                      open={state.expandedIds.has(key)}
                      onOpenChange={(next) => state.setRowOpen(key, next)}
                    />
                  )}
                />
              ) : (
                <div className="app-check__list">
                  {state.filteredTokens.map(({ key, token }) => (
                    <AppCheckTokenRow
                      key={key}
                      token={token}
                      consumed={state.consumedSet.has(token.jti)}
                      open={state.expandedIds.has(key)}
                      onOpenChange={(next) => state.setRowOpen(key, next)}
                    />
                  ))}
                </div>
              )
            ) : state.subView === 'consumed' ? (
              state.filteredConsumed.length === 0 ? (
                <AppCheckEmptyTab
                  subView="consumed"
                  totalCount={consumedCount}
                  tokenFilter={state.tokenFilter}
                  searchQuery={state.searchQuery}
                  hasActiveFilters={state.hasActiveFilters}
                  onResetFilters={state.resetFilters}
                />
              ) : state.filteredConsumed.length > VIRTUALIZE_THRESHOLD ? (
                <VirtualList
                  items={state.filteredConsumed}
                  estimateSize={40}
                  height="min(68vh, 680px)"
                  getItemKey={(tokenId) => tokenId}
                  renderItem={(tokenId) => (
                    <AppCheckConsumedRow
                      tokenId={tokenId}
                      clearing={state.clearing}
                      onRequestClear={(id) => state.setClearTarget({ kind: 'single', tokenId: id })}
                    />
                  )}
                />
              ) : (
                <div className="app-check__consumed-list" role="list">
                  {state.filteredConsumed.map((tokenId) => (
                    <div key={tokenId} role="listitem">
                      <AppCheckConsumedRow
                        tokenId={tokenId}
                        clearing={state.clearing}
                        onRequestClear={(id) =>
                          state.setClearTarget({ kind: 'single', tokenId: id })
                        }
                      />
                    </div>
                  ))}
                </div>
              )
            ) : state.filteredActivity.length === 0 ? (
              <AppCheckEmptyTab
                subView="activity"
                totalCount={state.activity.length}
                tokenFilter={state.tokenFilter}
                searchQuery={state.searchQuery}
                hasActiveFilters={state.hasActiveFilters}
                onResetFilters={state.resetFilters}
              />
            ) : state.filteredActivity.length > VIRTUALIZE_THRESHOLD ? (
              <VirtualList
                items={state.filteredActivity}
                estimateSize={40}
                height="min(68vh, 680px)"
                getItemKey={(entry) => entry.id}
                renderItem={(entry) => <AppCheckActivityRow entry={entry} />}
              />
            ) : (
              <div className="app-check__activity-list" role="list">
                {state.filteredActivity.map((entry) => (
                  <div key={entry.id} role="listitem">
                    <AppCheckActivityRow entry={entry} />
                  </div>
                ))}
              </div>
            )}
          </div>

          <AppCheckEnforcementFold
            status={state.status}
            enforcement={state.enforcementSummary}
          />

          <AppCheckClearDialog
            target={state.clearTarget}
            clearing={state.clearing}
            consumedCount={consumedCount}
            onClose={() => state.setClearTarget(null)}
            onConfirm={() => void state.handleConfirmClear()}
          />
        </>
      )}
    </section>
  );
}
