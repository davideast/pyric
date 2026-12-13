/**
 * Pyric Studio Cloud Messaging surface structured around one user goal:
 * "See which device tokens are registered and what messages were delivered."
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
  type MessagingDeliveryFilter,
  type MessagingSubView,
  type MessagingTokenFilter,
} from './messaging-model.js';
import {
  MessagingClearDialog,
  MessagingDetailsFold,
  MessagingEmptyTab,
  MessagingExceptionNotice,
  MessagingPendingCard,
  MessagingTokenRow,
} from './MessagingChrome.js';
import { MessagingDeliveryRow } from './MessagingDeliveryRow.js';
import { useMessagingData, useWorkerRuntimeSnapshot } from './use-messaging-data.js';
import './messaging.css';
import './messaging-detail.css';

const SUB_VIEW_OPTIONS: ReadonlyArray<SegmentedOption<MessagingSubView>> = [
  { value: 'deliveries', label: 'Deliveries' },
  { value: 'tokens', label: 'Tokens' },
];

const DELIVERY_FILTER_OPTIONS: ReadonlyArray<SegmentedOption<MessagingDeliveryFilter>> = [
  { value: 'all', label: 'All' },
  { value: 'foreground', label: 'Foreground' },
  { value: 'background', label: 'Background' },
  { value: 'unhandled', label: 'Unhandled' },
];

const TOKEN_FILTER_OPTIONS: ReadonlyArray<SegmentedOption<MessagingTokenFilter>> = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'unregistered', label: 'Unregistered' },
  { value: 'unknown', label: 'Unknown' },
];

function SurfaceIntro({ copy }: { readonly copy: string }) {
  return (
    <div className="studio-surface__intro messaging__intro">
      <p className="studio-surface__eyebrow">Messaging</p>
      <h1 id="messaging-title" className="studio-surface__title">
        Cloud Messaging
      </h1>
      <p className="studio-surface__copy">{copy}</p>
    </div>
  );
}

export function MessagingSurface() {
  return (
    <ToastProvider regionLabel="Messaging notifications">
      <MessagingSurfaceInner />
    </ToastProvider>
  );
}

function MessagingSurfaceInner() {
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
      <section className="studio-surface messaging-surface" aria-labelledby="messaging-title">
        <header className="messaging__header">
          <SurfaceIntro copy="Cloud Messaging uses the real Firebase SDK in live mode so tokens and pushes go through Firebase." />
        </header>
        <LiveServiceUnavailable view="messaging" projectId={liveHost.projectId} />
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
      <section className="studio-surface messaging-surface" aria-labelledby="messaging-title">
        <header className="messaging__header">
          <SurfaceIntro copy="Registered device tokens, topic subscriptions, and local message deliveries." />
        </header>
        <MessagingPendingCard
          runtimeError={awaitingInitialHostedAttach ? runtimeSnap.error : null}
        />
      </section>
    );
  }

  return <SandboxMessagingViewer live={live} />;
}

function SandboxMessagingViewer({ live }: { readonly live: WorkerLivePlane }) {
  const state = useMessagingData(live);

  return (
    <section
      className="studio-surface messaging-surface"
      aria-labelledby="messaging-title"
      data-pyric-ui="messaging-sandbox"
    >
      <header className="messaging__header">
        <SurfaceIntro copy="Registered device tokens, topic subscriptions, and local message deliveries." />
        <div className="messaging__header-actions">
          <button
            type="button"
            className="studio-button"
            disabled={state.refreshing}
            onClick={() => void state.refresh()}
          >
            {state.refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
          {state.deliveries.length > 0 ? (
            <button
              type="button"
              className="studio-button"
              onClick={() => state.setClearOpen(true)}
            >
              Clear deliveries...
            </button>
          ) : null}
        </div>
      </header>

      {state.error ? (
        <div className="messaging__alert" role="alert" data-pyric-ui="messaging-error">
          <div className="messaging__alert-copy">
            <p className="messaging__alert-title">Could not load Cloud Messaging state</p>
            <p className="messaging__alert-msg">{state.error}</p>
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

      {state.loading && !state.hasAnyData ? (
        <div className="messaging__state-card" role="status" data-pyric-ui="messaging-loading">
          <EmptyState
            className="messaging__empty-state"
            title="Loading Cloud Messaging state..."
            body="Querying registered device tokens and local message deliveries from the sandbox broker."
          />
        </div>
      ) : state.error !== null && !state.hasAnyData ? null : !state.hasAnyData ? (
        <>
          <div className="messaging__state-card" data-pyric-ui="messaging-empty">
            <EmptyState
              className="messaging__empty-state"
              title="No Messaging tokens or deliveries yet"
              body={
                <>
                  Call <code className="mono">getToken()</code> from{' '}
                  <code className="mono">firebase/messaging</code> or send a push via{' '}
                  <code className="mono">firebase-admin/messaging</code> to inspect tokens, topic
                  subscriptions, and routed deliveries locally.
                </>
              }
            />
          </div>
          <MessagingDetailsFold
            activeTokenCount={state.activeTokenCount}
            unregisteredTokenCount={state.unregisteredTokenCount}
            unknownTokenCount={state.unknownTokenCount}
            foregroundCount={state.foregroundCount}
            backgroundCount={state.backgroundCount}
            unhandledCount={state.unhandledCount}
            receivedCount={state.receivedCount}
            topics={state.topics}
          />
        </>
      ) : (
        <>
          <div className="messaging__nav">
            <SegmentedControl
              options={SUB_VIEW_OPTIONS}
              value={state.subView}
              onChange={state.setSubView}
              ariaLabel="Messaging view"
              className="messaging__tabs"
            />
          </div>

          <MessagingExceptionNotice
            unhandledCount={state.unhandledCount}
            unregisteredTokenCount={state.unregisteredTokenCount}
            clearedSinceMs={state.clearedSinceMs}
            clearedCount={state.clearedCount}
            onRestoreEarlier={() => void state.handleRestoreEarlier()}
          />

          {state.showFilters ? (
            <div className="messaging__filters" data-pyric-ui="messaging-filters">
              {state.subView === 'deliveries' ? (
                <SegmentedControl
                  options={DELIVERY_FILTER_OPTIONS}
                  value={state.deliveryFilter}
                  onChange={state.setDeliveryFilter}
                  ariaLabel="Delivery filter"
                  className="messaging__pills"
                />
              ) : (
                <SegmentedControl
                  options={TOKEN_FILTER_OPTIONS}
                  value={state.tokenFilter}
                  onChange={state.setTokenFilter}
                  ariaLabel="Token state filter"
                  className="messaging__pills"
                />
              )}

              <input
                type="search"
                className="messaging__search"
                aria-label={
                  state.subView === 'deliveries' ? 'Search deliveries' : 'Search tokens'
                }
                placeholder={
                  state.subView === 'deliveries'
                    ? 'Filter by title, data, message ID, route...'
                    : 'Filter by token, topic, state...'
                }
                value={state.searchQuery}
                onChange={(e) => state.setSearchQuery(e.target.value)}
              />
            </div>
          ) : null}

          <div className="messaging__stream">
            {state.subView === 'deliveries' ? (
              state.filteredDeliveries.length === 0 ? (
                <MessagingEmptyTab
                  subView="deliveries"
                  totalCount={state.deliveries.length}
                  deliveryFilter={state.deliveryFilter}
                  tokenFilter={state.tokenFilter}
                  searchQuery={state.searchQuery}
                  hasActiveFilters={state.hasActiveFilters}
                  clearedSinceMs={state.clearedSinceMs}
                  onResetFilters={state.resetFilters}
                  onRestoreEarlier={() => void state.handleRestoreEarlier()}
                />
              ) : state.filteredDeliveries.length > VIRTUALIZE_THRESHOLD ? (
                <VirtualList
                  items={state.filteredDeliveries}
                  estimateSize={42}
                  height="min(68vh, 680px)"
                  getItemKey={(item) => item.key}
                  renderItem={({ key, entry }) => (
                    <MessagingDeliveryRow
                      key={key}
                      entry={entry}
                      open={state.expandedIds.has(key)}
                      onOpenChange={(next) => state.setRowOpen(key, next)}
                    />
                  )}
                />
              ) : (
                <div className="messaging__list">
                  {state.filteredDeliveries.map(({ key, entry }) => (
                    <MessagingDeliveryRow
                      key={key}
                      entry={entry}
                      open={state.expandedIds.has(key)}
                      onOpenChange={(next) => state.setRowOpen(key, next)}
                    />
                  ))}
                </div>
              )
            ) : state.filteredTokens.length === 0 ? (
              <MessagingEmptyTab
                subView="tokens"
                totalCount={state.tokens.length}
                deliveryFilter={state.deliveryFilter}
                tokenFilter={state.tokenFilter}
                searchQuery={state.searchQuery}
                hasActiveFilters={state.hasActiveFilters}
                clearedSinceMs={state.clearedSinceMs}
                onResetFilters={state.resetFilters}
                onRestoreEarlier={() => void state.handleRestoreEarlier()}
              />
            ) : state.filteredTokens.length > VIRTUALIZE_THRESHOLD ? (
              <VirtualList
                items={state.filteredTokens}
                estimateSize={42}
                height="min(68vh, 680px)"
                getItemKey={(token) => token.token}
                renderItem={(token) => <MessagingTokenRow token={token} />}
              />
            ) : (
              <div className="messaging__token-list" role="list">
                {state.filteredTokens.map((token) => (
                  <div key={token.token} role="listitem">
                    <MessagingTokenRow token={token} />
                  </div>
                ))}
              </div>
            )}
          </div>

          <MessagingDetailsFold
            activeTokenCount={state.activeTokenCount}
            unregisteredTokenCount={state.unregisteredTokenCount}
            unknownTokenCount={state.unknownTokenCount}
            foregroundCount={state.foregroundCount}
            backgroundCount={state.backgroundCount}
            unhandledCount={state.unhandledCount}
            receivedCount={state.receivedCount}
            topics={state.topics}
          />

          <MessagingClearDialog
            open={state.clearOpen}
            deliveryCount={state.deliveries.length}
            onOpenChange={state.setClearOpen}
            onConfirm={() => void state.handleConfirmClear()}
          />
        </>
      )}
    </section>
  );
}
