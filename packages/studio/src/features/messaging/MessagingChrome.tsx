/**
 * Supporting presentational blocks for the Pyric Studio Cloud Messaging
 * surface: worker connection card, conditional notices, registered token row,
 * collapsed Broker & topic summary fold, filtered empty view, and clear modal.
 */
import { useEffect, useState } from 'react';
import { EmptyState, Fold } from '@pyric/ui/agents';
import { Badge, ConfirmDialog, CopyButton, useToast } from '@pyric/ui/primitives';
import { useEnvironment } from '../../shell/environment.js';
import type { RegisteredToken } from './messaging-client.js';
import {
  pluralCount,
  type MessagingDeliveryFilter,
  type MessagingSubView,
  type MessagingTokenFilter,
  type MessagingTopicSummary,
} from './messaging-model.js';

const PENDING_STALL_MS = 10_000;

export function MessagingPendingCard({
  runtimeError,
}: {
  readonly runtimeError?: string | null;
} = {}) {
  const env = useEnvironment();
  const [stalled, setStalled] = useState(false);

  const isClosed = Boolean(runtimeError && /closed/i.test(runtimeError));

  useEffect(() => {
    if (env.status === 'error' || isClosed) return;
    const timer = setTimeout(() => setStalled(true), PENDING_STALL_MS);
    return () => clearTimeout(timer);
  }, [env.status, isClosed]);

  if (env.status === 'error' || isClosed) {
    return (
      <div
        className="messaging__state-card messaging__state-card--error"
        role="alert"
        data-pyric-ui="messaging-env-error"
      >
        <EmptyState
          className="messaging__empty-state"
          title="Could not connect to the sandbox environment"
          body={
            (env.status === 'error' ? env.error.message : runtimeError) ||
            'Check that the Pyric dev server or hosted sandbox is running, then reload Studio.'
          }
        />
        <button
          type="button"
          className="studio-button"
          onClick={() => window.location.reload()}
        >
          Reload Studio
        </button>
      </div>
    );
  }

  return (
    <div className="messaging__state-card" role="status" data-pyric-ui="messaging-pending">
      <EmptyState
        className="messaging__empty-state"
        title={
          stalled
            ? 'Still waiting for the sandbox connection'
            : runtimeError ?? 'Connecting to sandbox worker...'
        }
        body={
          stalled ? (
            <>
              The Messaging viewer has not received a ready sandbox connection after 10 seconds.
              Start your local host with <code className="mono">pyric sandbox --hosted</code> or
              reload this tab.
            </>
          ) : (
            'Registered tokens and local deliveries appear automatically once Studio connects to the local sandbox.'
          )
        }
      />
      {stalled ? (
        <button
          type="button"
          className="studio-button"
          onClick={() => window.location.reload()}
        >
          Reload Studio
        </button>
      ) : null}
    </div>
  );
}

/**
 * Conditional inline notices rendered ONLY when an exceptional state holds
 * (unhandled deliveries, unregistered tokens, or an active delivery clear cursor).
 */
export function MessagingExceptionNotice({
  unhandledCount,
  unregisteredTokenCount,
  clearedSinceMs,
  clearedCount,
  onRestoreEarlier,
}: {
  readonly unhandledCount: number;
  readonly unregisteredTokenCount: number;
  readonly clearedSinceMs: number | null;
  readonly clearedCount: number;
  readonly onRestoreEarlier: () => void;
}) {
  if (unhandledCount === 0 && unregisteredTokenCount === 0 && clearedSinceMs === null) {
    return null;
  }

  return (
    <div className="messaging__notices">
      {unhandledCount > 0 ? (
        <p
          className="messaging__notice messaging__notice--warn"
          role="status"
          data-messaging-notice="unhandled"
        >
          {pluralCount(unhandledCount, 'delivery had', 'deliveries had')} no registered handler on
          the chosen route (foreground <code className="mono">onMessage</code> or background{' '}
          <code className="mono">onBackgroundMessage</code>).
        </p>
      ) : null}
      {unregisteredTokenCount > 0 ? (
        <p className="messaging__notice" role="status" data-messaging-notice="unregistered">
          {pluralCount(unregisteredTokenCount, 'token is', 'tokens are')} unregistered after{' '}
          <code className="mono">deleteToken()</code>; sends targeting them return UNREGISTERED.
        </p>
      ) : null}
      {clearedSinceMs !== null ? (
        <div
          className="messaging__notice messaging__notice--cursor"
          role="status"
          data-messaging-notice="cleared-cursor"
        >
          <span>
            Showing deliveries after clear cursor ({pluralCount(clearedCount, 'earlier delivery', 'earlier deliveries')}{' '}
            hidden).
          </span>
          <button
            type="button"
            className="studio-button messaging__copy-btn"
            onClick={onRestoreEarlier}
          >
            Show earlier
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function MessagingTokenRow({ token }: { readonly token: RegisteredToken }) {
  const { toast } = useToast();

  return (
    <div className="messaging__token-row" data-messaging-token={token.token}>
      <div className="messaging__token-main">
        <code className="mono messaging__token-value">{token.token}</code>
        {token.topics.length > 0 ? (
          <span className="messaging__inline-attrs" aria-label="Subscribed topics">
            {token.topics.map((topic) => (
              <code key={topic} className="messaging__attr-token">
                #{topic}
              </code>
            ))}
          </span>
        ) : (
          <span className="messaging__token-none">No topic subscriptions</span>
        )}
      </div>
      <div className="messaging__token-actions">
        {token.state === 'unregistered' ? (
          <Badge kind="unregistered" className="messaging__badge">
            UNREGISTERED
          </Badge>
        ) : token.state === 'unknown' ? (
          <Badge kind="route" className="messaging__badge">
            unknown
          </Badge>
        ) : null}
        <CopyButton
          text={token.token}
          label="Copy token"
          ariaLabel={`Copy device token ${token.token}`}
          className="studio-button messaging__copy-btn"
          onError={() =>
            toast({
              title: 'Could not copy to clipboard',
              body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
              kind: 'error',
            })
          }
        />
      </div>
    </div>
  );
}

export function MessagingDetailsFold({
  activeTokenCount,
  unregisteredTokenCount,
  unknownTokenCount,
  foregroundCount,
  backgroundCount,
  unhandledCount,
  receivedCount,
  topics,
}: {
  readonly activeTokenCount: number;
  readonly unregisteredTokenCount: number;
  readonly unknownTokenCount: number;
  readonly foregroundCount: number;
  readonly backgroundCount: number;
  readonly unhandledCount: number;
  readonly receivedCount: number;
  readonly topics: readonly MessagingTopicSummary[];
}) {
  const tokenSummary = [
    `${activeTokenCount} active`,
    ...(unregisteredTokenCount > 0 ? [`${unregisteredTokenCount} unregistered`] : []),
    ...(unknownTokenCount > 0 ? [`${unknownTokenCount} unknown`] : []),
  ];
  const deliverySummary = [
    `${foregroundCount} foreground`,
    `${backgroundCount} background`,
    ...(receivedCount > 0 ? [`${receivedCount} received`] : []),
    ...(unhandledCount > 0 ? [`${unhandledCount} unhandled`] : []),
  ];

  return (
    <div className="messaging__details" data-pyric-ui="messaging-broker-details">
      <Fold
        header={<span className="messaging__details-title">Broker &amp; topic summary</span>}
        defaultOpen={false}
        className="messaging__details-fold"
        summaryClassName="messaging__details-toggle"
        bodyClassName="messaging__details-body"
      >
        <dl className="messaging__dl">
          <div className="messaging__dl-row">
            <dt>Registered tokens</dt>
            <dd className="messaging__num">{tokenSummary.join(' - ')}</dd>
          </div>
          <div className="messaging__dl-row">
            <dt>Visible deliveries</dt>
            <dd className="messaging__num">{deliverySummary.join(' - ')}</dd>
          </div>
          <div className="messaging__dl-row">
            <dt>Topics</dt>
            <dd>
              {topics.length > 0 ? (
                <span className="messaging__inline-attrs">
                  {topics.map((item) => (
                    <code key={item.topic} className="messaging__attr-token">
                      #{item.topic} ({item.tokenCount})
                    </code>
                  ))}
                </span>
              ) : (
                'None subscribed'
              )}
            </dd>
          </div>
          <div className="messaging__dl-row">
            <dt>Routing rule</dt>
            <dd>
              Foreground (<code className="mono">onMessage</code>) when any window client for the
              recipient is visible; background (<code className="mono">onBackgroundMessage</code>)
              otherwise.
            </dd>
          </div>
        </dl>
      </Fold>
    </div>
  );
}

export function MessagingEmptyTab({
  subView,
  totalCount,
  deliveryFilter,
  tokenFilter,
  searchQuery,
  hasActiveFilters,
  clearedSinceMs,
  onResetFilters,
  onRestoreEarlier,
}: {
  readonly subView: MessagingSubView;
  readonly totalCount: number;
  readonly deliveryFilter: MessagingDeliveryFilter;
  readonly tokenFilter: MessagingTokenFilter;
  readonly searchQuery: string;
  readonly hasActiveFilters: boolean;
  readonly clearedSinceMs: number | null;
  readonly onResetFilters: () => void;
  readonly onRestoreEarlier: () => void;
}) {
  const filteredOut = totalCount > 0 && hasActiveFilters;
  const trimmedQuery = searchQuery.trim();

  if (subView === 'tokens') {
    const title = filteredOut
      ? tokenFilter !== 'all' && trimmedQuery.length === 0
        ? `No ${tokenFilter} tokens match`
        : 'No tokens match your filters'
      : 'No registered tokens yet';
    const body = filteredOut ? (
      `${pluralCount(totalCount, 'token', 'tokens')} hidden by the active filters.`
    ) : (
      <>
        Call <code className="mono">getToken()</code> from{' '}
        <code className="mono">firebase/messaging</code> or subscribe a token to a topic via{' '}
        <code className="mono">firebase-admin/messaging</code> to inspect registrations here.
      </>
    );
    const resetLabel =
      tokenFilter !== 'all' && trimmedQuery.length === 0
        ? 'Show all tokens'
        : trimmedQuery.length > 0 && tokenFilter === 'all'
          ? 'Clear search'
          : 'Reset filters';

    return (
      <div className="messaging__empty-inline">
        <EmptyState className="messaging__empty-state" title={title} body={body} />
        {filteredOut ? (
          <button type="button" className="studio-button" onClick={onResetFilters}>
            {resetLabel}
          </button>
        ) : null}
      </div>
    );
  }

  const title = filteredOut
    ? deliveryFilter !== 'all' && trimmedQuery.length === 0
      ? `No ${deliveryFilter} deliveries match`
      : 'No deliveries match your filters'
    : clearedSinceMs !== null
      ? 'No new deliveries since clear'
      : 'No message deliveries recorded';

  const body = filteredOut ? (
    `${pluralCount(totalCount, 'delivery', 'deliveries')} hidden by the active filters.`
  ) : clearedSinceMs !== null ? (
    'New foreground or background deliveries will appear here automatically as messages arrive.'
  ) : (
    <>
      Send a message via <code className="mono">firebase-admin/messaging</code> or{' '}
      <code className="mono">pyric messaging send</code> to inspect routed deliveries and payloads
      here.
    </>
  );

  const resetLabel =
    deliveryFilter !== 'all' && trimmedQuery.length === 0
      ? 'Show all deliveries'
      : trimmedQuery.length > 0 && deliveryFilter === 'all'
        ? 'Clear search'
        : 'Reset filters';

  return (
    <div className="messaging__empty-inline">
      <EmptyState className="messaging__empty-state" title={title} body={body} />
      {filteredOut ? (
        <button type="button" className="studio-button" onClick={onResetFilters}>
          {resetLabel}
        </button>
      ) : clearedSinceMs !== null ? (
        <button type="button" className="studio-button" onClick={onRestoreEarlier}>
          Show earlier deliveries
        </button>
      ) : null}
    </div>
  );
}

export function MessagingClearDialog({
  open,
  deliveryCount,
  onOpenChange,
  onConfirm,
}: {
  readonly open: boolean;
  readonly deliveryCount: number;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Clear visible message deliveries?"
      destructive
      confirmLabel="Clear deliveries"
      cancelLabel="Cancel"
      onConfirm={onConfirm}
      body={
        <div className="messaging__confirm-body">
          <p>
            Hide the current{' '}
            <strong>{pluralCount(deliveryCount, 'delivery', 'deliveries')}</strong> from this view
            by advancing the <code className="mono">messaging.deliveries</code> timestamp cursor.
            New deliveries appear automatically, registered tokens are preserved, and you can
            restore earlier deliveries at any time.
          </p>
        </div>
      }
    />
  );
}
