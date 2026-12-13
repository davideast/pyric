/**
 * Supporting presentational blocks for the Pyric Studio App Check surface:
 * worker connection card, conditional exception notices, consumed limited-use
 * rows, verification/enforcement activity rows, collapsed Enforcement & debug
 * state fold, filtered empty view, and clear confirmation dialog.
 */
import { useEffect, useState } from 'react';
import { EmptyState, Fold } from '@pyric/ui/agents';
import { Badge, ConfirmDialog, CopyButton, useToast } from '@pyric/ui/primitives';
import { useEnvironment } from '../../shell/environment.js';
import type { AppCheckConsumedData, AppCheckStatusData } from './app-check-client.js';
import {
  formatActivityOpLabel,
  formatIsoTimestamp,
  formatShortTime,
  isRedactedTokenId,
  pluralCount,
  type AppCheckActivityEntry,
  type AppCheckEnforcementSummary,
  type AppCheckSubView,
  type AppCheckTokenFilter,
} from './app-check-model.js';
import type { AppCheckClearTarget } from './use-app-check-data.js';

const PENDING_STALL_MS = 10_000;

export function AppCheckPendingCard({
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
        className="app-check__state-card app-check__state-card--error"
        role="alert"
        data-pyric-ui="app-check-env-error"
      >
        <EmptyState
          className="app-check__empty-state"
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
    <div className="app-check__state-card" role="status" data-pyric-ui="app-check-pending">
      <EmptyState
        className="app-check__empty-state"
        title={
          stalled
            ? 'Still waiting for the sandbox connection'
            : runtimeError ?? 'Connecting to sandbox worker...'
        }
        body={
          stalled ? (
            <>
              The App Check viewer has not received a ready sandbox connection after 10 seconds.
              Start your local host with <code className="mono">pyric sandbox --hosted</code> or
              reload this tab.
            </>
          ) : (
            'Minted token metadata and consumed IDs appear automatically once Studio connects to the local sandbox.'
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
 * Conditional exception notices rendered ONLY when an exceptional condition is
 * active (ring buffer at capacity, raw JWTs redacted in consumed IDs, or recent
 * verification/replay rejections). Quiet at rest.
 */
export function AppCheckExceptionNotice({
  status,
  consumed,
  enforcement,
}: {
  readonly status: AppCheckStatusData | null;
  readonly consumed: AppCheckConsumedData | null;
  readonly enforcement: AppCheckEnforcementSummary;
}) {
  const atCap = status?.atCap === true;
  const redactedCount = consumed?.redactedCount ?? 0;
  const totalRejections = enforcement.rejectedCount + enforcement.replayRejectedCount;

  if (!atCap && redactedCount === 0 && totalRejections === 0) return null;

  return (
    <div className="app-check__notices">
      {totalRejections > 0 ? (
        <p
          className="app-check__notice app-check__notice--reject"
          role="status"
          data-app-check-notice="rejections"
        >
          {pluralCount(totalRejections, 'App Check rejection', 'App Check rejections')} observed in
          this session
          {enforcement.replayRejectedCount > 0
            ? ` (${enforcement.replayRejectedCount} replay)`
            : ''}
          . Review the Activity tab for rejection details.
        </p>
      ) : null}
      {redactedCount > 0 ? (
        <p className="app-check__notice" role="status" data-app-check-notice="redacted">
          {pluralCount(redactedCount, 'consumed entry', 'consumed entries')} carried a raw JWT and{' '}
          {redactedCount === 1 ? 'was' : 'were'} replaced with a truncated SHA-256 marker.
        </p>
      ) : null}
      {atCap && status ? (
        <p
          className="app-check__notice app-check__notice--cap"
          role="status"
          data-app-check-notice="buffer-cap"
        >
          Token metadata ring buffer at capacity ({status.recordedTokens}/{status.ringCap}). Oldest
          records are evicted automatically as new tokens are minted.
        </p>
      ) : null}
    </div>
  );
}

export function AppCheckConsumedRow({
  tokenId,
  clearing,
  onRequestClear,
}: {
  readonly tokenId: string;
  readonly clearing: boolean;
  readonly onRequestClear: (tokenId: string) => void;
}) {
  const { toast } = useToast();
  const redacted = isRedactedTokenId(tokenId);

  return (
    <div className="app-check__consumed-row" data-app-check-consumed={tokenId}>
      <div className="app-check__consumed-main">
        <code className="mono app-check__consumed-id">{tokenId}</code>
        {redacted ? (
          <Badge kind="consumed" className="app-check__badge">
            redacted
          </Badge>
        ) : null}
      </div>
      <div className="app-check__consumed-actions">
        <CopyButton
          text={tokenId}
          label="Copy"
          ariaLabel={`Copy consumed token ID ${tokenId}`}
          className="studio-button app-check__copy-btn"
          onError={() =>
            toast({
              title: 'Could not copy to clipboard',
              body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
              kind: 'error',
            })
          }
        />
        {!redacted ? (
          <button
            type="button"
            className="studio-button app-check__copy-btn"
            disabled={clearing}
            onClick={() => onRequestClear(tokenId)}
          >
            Clear
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function AppCheckActivityRow({ entry }: { readonly entry: AppCheckActivityEntry }) {
  const iso = formatIsoTimestamp(entry.at);
  const metaTokens: string[] = [];
  if (entry.path) metaTokens.push(entry.path);
  if (entry.jti && entry.jti !== entry.path) metaTokens.push(`jti=${entry.jti}`);
  if (entry.issuedBy) metaTokens.push(`by=${entry.issuedBy}`);
  if (entry.source) metaTokens.push(`source=${entry.source}`);
  if (entry.clearedCount !== undefined) metaTokens.push(`cleared=${entry.clearedCount}`);

  return (
    <div className="app-check__activity-row" data-app-check-activity={entry.id}>
      <time className="app-check__time app-check__row-time" dateTime={iso} title={iso}>
        {formatShortTime(entry.at)}
      </time>
      <div className="app-check__activity-main">
        <span className="app-check__activity-op">{formatActivityOpLabel(entry.op)}</span>
        {entry.reason ? <span className="app-check__activity-reason">({entry.reason})</span> : null}
        {metaTokens.length > 0 ? (
          <span className="app-check__inline-attrs">
            {metaTokens.map((token) => (
              <code key={token} className="app-check__attr-token">
                {token}
              </code>
            ))}
          </span>
        ) : null}
      </div>
      {entry.denied ? (
        <span className="app-check__row-signals">
          <Badge kind="rejected" className="app-check__badge">
            {entry.op === 'token_replay_rejected' ? 'REPLAY' : 'REJECTED'}
          </Badge>
        </span>
      ) : null}
    </div>
  );
}

/**
 * Tertiary enforcement & debug posture fold closed by default beneath the
 * stream so tokens and consumed IDs lead, while local enforcement behavior,
 * signing guarantees, and debug-token setup stay one click away.
 */
export function AppCheckEnforcementFold({
  status,
  enforcement,
}: {
  readonly status: AppCheckStatusData | null;
  readonly enforcement: AppCheckEnforcementSummary;
}) {
  const tokenSummaryParts = status
    ? [
        `${status.activeTokens} active`,
        `${status.expiredTokens} expired`,
        `${status.limitedUseTokens} limited-use`,
        `${status.recordedTokens} / ${status.ringCap} buffer`,
      ]
    : ['0 recorded'];

  const verificationParts: string[] = [
    `${enforcement.verifiedCount} verified`,
    `${enforcement.rejectedCount} rejected`,
  ];
  if (enforcement.replayRejectedCount > 0) {
    verificationParts.push(`${enforcement.replayRejectedCount} replay rejected`);
  }

  return (
    <div className="app-check__details" data-pyric-ui="app-check-enforcement-details">
      <Fold
        header={<span className="app-check__details-title">Enforcement &amp; debug state</span>}
        defaultOpen={false}
        className="app-check__details-fold"
        summaryClassName="app-check__details-toggle"
        bodyClassName="app-check__details-body"
      >
        <dl className="app-check__dl">
          <div className="app-check__dl-row">
            <dt>AI Logic gate</dt>
            <dd>Enforced locally (HTTP 401 UNAUTHENTICATED without a valid sandbox token)</dd>
          </div>
          <div className="app-check__dl-row">
            <dt>Token signing</dt>
            <dd>Shared local sandbox key (RS256 shape) - metadata-only observability; raw JWTs are never exposed</dd>
          </div>
          <div className="app-check__dl-row">
            <dt>Debug mode</dt>
            <dd>
              Set <code className="mono">self.FIREBASE_APPCHECK_DEBUG_TOKEN = true</code> (browser)
              or <code className="mono">globalThis.FIREBASE_APPCHECK_DEBUG_TOKEN = true</code>{' '}
              (Node) before <code className="mono">initializeAppCheck()</code> to bypass custom
              providers and mint local sandbox tokens.
            </dd>
          </div>
          <div className="app-check__dl-row">
            <dt>Token buffer</dt>
            <dd className="app-check__num">{tokenSummaryParts.join(' - ')}</dd>
          </div>
          <div className="app-check__dl-row">
            <dt>Replay store</dt>
            <dd className="app-check__num">
              {pluralCount(status?.consumedTokens ?? 0, 'consumed ID', 'consumed IDs')} tracked
              persistently
            </dd>
          </div>
          <div className="app-check__dl-row">
            <dt>Session checks</dt>
            <dd className="app-check__num">{verificationParts.join(' - ')}</dd>
          </div>
          {enforcement.issuers.length > 0 ? (
            <div className="app-check__dl-row">
              <dt>Observed issuers</dt>
              <dd>{enforcement.issuers.join(', ')}</dd>
            </div>
          ) : null}
          {enforcement.mintSources.length > 0 ? (
            <div className="app-check__dl-row">
              <dt>Mint sources</dt>
              <dd>{enforcement.mintSources.join(', ')}</dd>
            </div>
          ) : null}
        </dl>
      </Fold>
    </div>
  );
}

export function AppCheckEmptyTab({
  subView,
  totalCount,
  tokenFilter,
  searchQuery,
  hasActiveFilters,
  onResetFilters,
}: {
  readonly subView: AppCheckSubView;
  readonly totalCount: number;
  readonly tokenFilter: AppCheckTokenFilter;
  readonly searchQuery: string;
  readonly hasActiveFilters: boolean;
  readonly onResetFilters: () => void;
}) {
  const filteredOut = totalCount > 0 && hasActiveFilters;
  const trimmedQuery = searchQuery.trim();

  if (subView === 'consumed') {
    return (
      <div className="app-check__empty-inline">
        <EmptyState
          className="app-check__empty-state"
          title={filteredOut ? 'No consumed IDs match your search' : 'No consumed limited-use tokens'}
          body={
            filteredOut ? (
              `${pluralCount(totalCount, 'consumed token ID', 'consumed token IDs')} hidden by "${trimmedQuery}".`
            ) : (
              <>
                Call <code className="mono">verifyToken(token, {'{ consume: true }'})</code> from{' '}
                <code className="mono">firebase-admin/app-check</code> to record single-use
                consumption and replay checks here.
              </>
            )
          }
        />
        {filteredOut ? (
          <button type="button" className="studio-button" onClick={onResetFilters}>
            Clear search
          </button>
        ) : null}
      </div>
    );
  }

  if (subView === 'activity') {
    return (
      <div className="app-check__empty-inline">
        <EmptyState
          className="app-check__empty-state"
          title={filteredOut ? 'No App Check events match your search' : 'No App Check activity yet'}
          body={
            filteredOut
              ? `${pluralCount(totalCount, 'event', 'events')} hidden by "${trimmedQuery}".`
              : 'Token mints, verifications, rejections, and replay checks appear here live.'
          }
        />
        {filteredOut ? (
          <button type="button" className="studio-button" onClick={onResetFilters}>
            Clear search
          </button>
        ) : null}
      </div>
    );
  }

  const title = filteredOut
    ? tokenFilter !== 'all' && trimmedQuery.length === 0
      ? `No ${tokenFilter === 'limited' ? 'limited-use' : tokenFilter} tokens match`
      : 'No tokens match your filters'
    : 'No minted tokens recorded';

  const body = filteredOut ? (
    `${pluralCount(totalCount, 'token record', 'token records')} hidden by the active filters.`
  ) : (
    <>
      Call <code className="mono">getToken()</code> or{' '}
      <code className="mono">getLimitedUseToken()</code> to inspect minted token metadata here.
    </>
  );

  const resetLabel =
    tokenFilter !== 'all' && trimmedQuery.length === 0
      ? 'Show all tokens'
      : trimmedQuery.length > 0 && tokenFilter === 'all'
        ? 'Clear search'
        : 'Reset filters';

  return (
    <div className="app-check__empty-inline">
      <EmptyState className="app-check__empty-state" title={title} body={body} />
      {filteredOut ? (
        <button type="button" className="studio-button" onClick={onResetFilters}>
          {resetLabel}
        </button>
      ) : null}
    </div>
  );
}

export function AppCheckClearDialog({
  target,
  clearing,
  consumedCount,
  onClose,
  onConfirm,
}: {
  readonly target: AppCheckClearTarget | null;
  readonly clearing: boolean;
  readonly consumedCount: number;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const isAll = target?.kind === 'all';
  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !clearing) onClose();
      }}
      title={isAll ? 'Clear all consumed App Check token IDs?' : 'Clear consumed token ID?'}
      destructive
      confirmLabel={clearing ? 'Clearing...' : isAll ? 'Clear all consumed' : 'Clear token ID'}
      cancelLabel="Cancel"
      onConfirm={onConfirm}
      body={
        <div className="app-check__confirm-body">
          {target?.kind === 'single' ? (
            <p>
              Remove consumed limited-use token ID <code className="mono">{target.tokenId}</code>{' '}
              from the replay store? Re-verifying that token with{' '}
              <code className="mono">consume: true</code> will succeed once again.
            </p>
          ) : (
            <p>
              Remove all{' '}
              <strong>
                {pluralCount(consumedCount, 'consumed token ID', 'consumed token IDs')}
              </strong>{' '}
              from the local replay store? Minted token metadata history is preserved.
            </p>
          )}
        </div>
      }
    />
  );
}
