/**
 * Supporting presentational blocks for the Pyric Studio Crashlytics surface:
 * worker connection card, summary chip strip, inline attributes, log row,
 * filtered empty view, and destructive clear confirmation dialog.
 */
import { useEffect, useState } from 'react';
import { EmptyState } from '@pyric/ui/agents';
import {
  ConfirmDialog,
  JsonView,
  SegmentedControl,
  type SegmentedOption,
} from '@pyric/ui/primitives';
import { useEnvironment } from '../../shell/environment.js';
import type {
  CrashlyticsClearScope,
  CrashlyticsInspectData,
  CrashlyticsLogEntry,
} from './crashlytics-client.js';
import {
  formatIsoTimestamp,
  formatShortTime,
  hasNestedAttribute,
  pluralCount,
} from './crashlytics-model.js';

export type CrashlyticsSubView = 'reports' | 'unsent' | 'logs';
export type CrashlyticsSeverityFilter = 'all' | 'fatal';

const PENDING_STALL_MS = 10_000;

const CLEAR_SCOPE_OPTIONS: ReadonlyArray<SegmentedOption<CrashlyticsClearScope>> = [
  { value: 'all', label: 'All telemetry' },
  { value: 'reports', label: 'Reports only' },
  { value: 'logs', label: 'Logs only' },
];

export function InlineAttributes({
  attributes,
}: {
  readonly attributes: Readonly<Record<string, unknown>> | undefined;
}) {
  if (!attributes) return null;
  const entries = Object.entries(attributes);
  if (entries.length === 0) return null;
  if (hasNestedAttribute(attributes)) {
    return (
      <div className="crashlytics__json-inline">
        <JsonView value={attributes} defaultCollapsedDepth={0} />
      </div>
    );
  }
  return (
    <span className="crashlytics__inline-attrs">
      {entries.map(([key, value]) => (
        <code key={key} className="crashlytics__attr-token">
          {key}={String(value)}
        </code>
      ))}
    </span>
  );
}

export function WorkerPendingCard({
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
        className="crashlytics__state-card crashlytics__state-card--error"
        role="alert"
        data-pyric-ui="crashlytics-env-error"
      >
        <EmptyState
          className="crashlytics__empty-state"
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
    <div className="crashlytics__state-card" role="status" data-pyric-ui="crashlytics-pending">
      <span className="studio-chip">
        <span className="studio-chip__dot" aria-hidden="true" />
        {stalled ? 'Connection delayed' : 'Sandbox worker pending'}
      </span>
      <EmptyState
        className="crashlytics__empty-state"
        title={
          stalled
            ? 'Still waiting for the sandbox connection'
            : runtimeError ?? 'Connecting to sandbox worker…'
        }
        body={
          stalled ? (
            <>
              The Crashlytics viewer has not received a ready sandbox connection after 10 seconds.
              Start your local host with <code className="mono">pyric sandbox --hosted</code> or
              reload this tab.
            </>
          ) : (
            'The Crashlytics viewer goes live once Studio attaches to the shared sandbox worker or hosted runtime.'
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

export function CrashlyticsSummaryStrip({
  detail,
  fatalCount,
  customKeys,
}: {
  readonly detail: CrashlyticsInspectData;
  readonly fatalCount: number;
  readonly customKeys: ReadonlyArray<readonly [string, string | number | boolean]>;
}) {
  const reportsAtCap = detail.totalReportCount >= detail.reportsCap;
  const logsAtCap = detail.totalLogCount >= detail.logsCap;

  return (
    <>
      <div className="crashlytics__summary-bar" aria-label="Crashlytics app summary">
        <span
          className={
            reportsAtCap ? 'studio-chip studio-chip--warn crashlytics__chip--cap' : 'studio-chip'
          }
        >
          <span className="studio-chip__dot" aria-hidden="true" />
          Reports <strong className="crashlytics__num">{detail.totalReportCount}</strong> /{' '}
          {detail.reportsCap}
        </span>
        <span className={fatalCount > 0 ? 'studio-chip studio-chip--warn' : 'studio-chip'}>
          <span className="studio-chip__dot" aria-hidden="true" />
          Fatal <strong className="crashlytics__num">{fatalCount}</strong>
        </span>
        <span className="studio-chip">
          <span className="studio-chip__dot" aria-hidden="true" />
          Unsent <strong className="crashlytics__num">{detail.totalUnsentCount}</strong>
        </span>
        <span
          className={
            logsAtCap ? 'studio-chip studio-chip--warn crashlytics__chip--cap' : 'studio-chip'
          }
        >
          <span className="studio-chip__dot" aria-hidden="true" />
          Logs <strong className="crashlytics__num">{detail.totalLogCount}</strong> /{' '}
          {detail.logsCap}
        </span>
        {detail.collectionEnabled === false ? (
          <span className="studio-chip studio-chip--warn">
            <span className="studio-chip__dot" aria-hidden="true" />
            Collection disabled
          </span>
        ) : null}
        {detail.didCrashOnPreviousExecution ? (
          <span className="studio-chip studio-chip--warn">
            <span className="studio-chip__dot" aria-hidden="true" />
            Crashed previous run
          </span>
        ) : null}
        {detail.appVersion ? (
          <span className="studio-chip">
            Version <code className="mono">{detail.appVersion}</code>
          </span>
        ) : null}
        {detail.region ? (
          <span className="studio-chip">
            Region <code className="mono">{detail.region}</code>
          </span>
        ) : null}
        {detail.userId ? (
          <span className="studio-chip">
            User <code className="mono">{detail.userId}</code>
          </span>
        ) : null}
      </div>

      {reportsAtCap || logsAtCap ? (
        <p className="crashlytics__cap-banner" role="status">
          Ring buffer at capacity (
          {[
            reportsAtCap ? `reports ${detail.totalReportCount}/${detail.reportsCap}` : null,
            logsAtCap ? `logs ${detail.totalLogCount}/${detail.logsCap}` : null,
          ]
            .filter(Boolean)
            .join(', ')}
          ). Oldest entries are evicted automatically as new telemetry arrives.
        </p>
      ) : null}

      {customKeys.length > 0 ? (
        <div className="crashlytics__keys" aria-label="Current app custom keys">
          <span className="crashlytics__keys-label">Current app keys</span>
          {customKeys.map(([key, value]) => (
            <code key={key} className="crashlytics__attr-token">
              {key}={String(value)}
            </code>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function CrashlyticsLogRow({ entry }: { readonly entry: CrashlyticsLogEntry }) {
  const iso = formatIsoTimestamp(entry.timestampMs);
  return (
    <div className="crashlytics__log-row">
      <time className="crashlytics__time" dateTime={iso} title={iso}>
        {formatShortTime(entry.timestampMs)}
      </time>
      <span className="crashlytics__log-msg">{entry.message}</span>
      <InlineAttributes attributes={entry.attributes} />
    </div>
  );
}

export function CrashlyticsEmptyTab({
  subView,
  detail,
  severity,
  searchQuery,
  hasActiveFilters,
  onResetFilters,
}: {
  readonly subView: CrashlyticsSubView;
  readonly detail: CrashlyticsInspectData;
  readonly severity: CrashlyticsSeverityFilter;
  readonly searchQuery: string;
  readonly hasActiveFilters: boolean;
  readonly onResetFilters: () => void;
}) {
  if (subView === 'logs') {
    const total = detail.totalLogCount;
    return (
      <div className="crashlytics__empty-inline">
        <EmptyState
          className="crashlytics__empty-state"
          title={total > 0 ? 'No logs match your search' : 'No logs recorded'}
          body={
            total > 0 ? (
              `${pluralCount(total, 'log entry', 'log entries')} hidden by “${searchQuery.trim()}”.`
            ) : (
              <>
                Call <code className="mono">log()</code> from your Web, Android, iOS, or Flutter
                Crashlytics client to capture timestamped breadcrumbs here.
              </>
            )
          }
        />
        {total > 0 ? (
          <button type="button" className="studio-button" onClick={onResetFilters}>
            Clear search
          </button>
        ) : null}
      </div>
    );
  }

  const totalInBucket =
    subView === 'reports' ? detail.totalReportCount : detail.totalUnsentCount;
  const noun = subView === 'reports' ? 'report' : 'unsent report';
  const nounPlural = subView === 'reports' ? 'reports' : 'unsent reports';
  const filteredOut = totalInBucket > 0 && hasActiveFilters;
  const trimmedQuery = searchQuery.trim();

  const title = filteredOut
    ? severity === 'fatal'
      ? `No fatal ${nounPlural} match`
      : `No ${nounPlural} match your search`
    : subView === 'reports'
      ? 'No reports recorded'
      : 'No unsent reports queued';

  const body = filteredOut ? (
    severity === 'fatal' && trimmedQuery.length === 0 ? (
      `${pluralCount(totalInBucket, `non-fatal ${noun}`, `non-fatal ${nounPlural}`)} hidden by the Fatal filter.`
    ) : (
      `${pluralCount(totalInBucket, noun, nounPlural)} hidden by the active filters.`
    )
  ) : subView === 'unsent' ? (
    'Reports recorded while collection is disabled or marked deferred appear here until sent.'
  ) : (
    <>
      Errors recorded via <code className="mono">recordError()</code> or uncaught exceptions appear
      here.
    </>
  );

  const resetLabel =
    severity === 'fatal' && trimmedQuery.length === 0
      ? 'Show all severities'
      : trimmedQuery.length > 0 && severity === 'all'
        ? 'Clear search'
        : 'Reset filters';

  return (
    <div className="crashlytics__empty-inline">
      <EmptyState className="crashlytics__empty-state" title={title} body={body} />
      {filteredOut ? (
        <button type="button" className="studio-button" onClick={onResetFilters}>
          {resetLabel}
        </button>
      ) : null}
    </div>
  );
}

export function CrashlyticsClearDialog({
  open,
  clearing,
  appId,
  detail,
  scope,
  onScopeChange,
  onOpenChange,
  onConfirm,
}: {
  readonly open: boolean;
  readonly clearing: boolean;
  readonly appId: string;
  readonly detail: CrashlyticsInspectData;
  readonly scope: CrashlyticsClearScope;
  readonly onScopeChange: (scope: CrashlyticsClearScope) => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  const impact =
    scope === 'reports'
      ? `${pluralCount(detail.totalReportCount, 'report', 'reports')} and ${pluralCount(detail.totalUnsentCount, 'unsent report', 'unsent reports')}`
      : scope === 'logs'
        ? pluralCount(detail.totalLogCount, 'log', 'logs')
        : `${pluralCount(detail.totalReportCount, 'report', 'reports')}, ${pluralCount(detail.totalUnsentCount, 'unsent report', 'unsent reports')}, and ${pluralCount(detail.totalLogCount, 'log', 'logs')}`;

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!clearing) onOpenChange(next);
      }}
      title="Clear Crashlytics telemetry?"
      destructive
      confirmLabel={clearing ? 'Clearing…' : 'Clear telemetry'}
      cancelLabel="Cancel"
      onConfirm={onConfirm}
      body={
        <div className="crashlytics__confirm-body">
          <p>
            App <code className="mono">{appId}</code>: choose what to remove from the local sandbox.
            App version, region, user ID, custom keys, and collection settings are preserved
            {scope !== 'logs' ? '; clearing reports resets the previous-run crash flag.' : '.'}
          </p>
          <div className="crashlytics__confirm-scope">
            <span className="crashlytics__confirm-label">Clear scope</span>
            <SegmentedControl
              options={CLEAR_SCOPE_OPTIONS}
              value={scope}
              onChange={onScopeChange}
              ariaLabel="Clear scope"
              className="crashlytics__segmented"
            />
          </div>
          <p className="crashlytics__confirm-impact">
            This will remove <strong>{impact}</strong>.
          </p>
        </div>
      }
    />
  );
}
