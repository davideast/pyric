/**
 * Supporting presentational blocks for the Pyric Studio Crashlytics surface:
 * worker connection card, conditional exception notices, collapsed App details
 * fold, inline attributes, log row, filtered empty view, and clear modal.
 */
import { useEffect, useState } from 'react';
import { EmptyState, Fold } from '@pyric/ui/agents';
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
            'Crash reports appear automatically once Studio connects to the local sandbox.'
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
 * Secondary inline notice rendered ONLY when an exceptional condition is true
 * (collection disabled or ring buffer at capacity). Absent during normal use.
 */
export function CrashlyticsExceptionNotice({
  detail,
  togglingCollection = false,
  onToggleCollection,
}: {
  readonly detail: CrashlyticsInspectData;
  readonly togglingCollection?: boolean;
  readonly onToggleCollection?: () => void;
}) {
  const reportsAtCap = detail.totalReportCount >= detail.reportsCap;
  const logsAtCap = detail.totalLogCount >= detail.logsCap;
  const collectionDisabled = detail.collectionEnabled === false;

  if (!collectionDisabled && !reportsAtCap && !logsAtCap) return null;

  return (
    <div className="crashlytics__notices">
      {collectionDisabled ? (
        <div
          className="crashlytics__notice-row"
          role="status"
          data-crashlytics-notice="collection-disabled"
        >
          <p className="crashlytics__notice">
            Collection is disabled for this app. New reports are held in Unsent until it is
            enabled.
          </p>
          {onToggleCollection ? (
            <button
              type="button"
              className="studio-button"
              data-crashlytics-control="enable-collection"
              disabled={togglingCollection}
              onClick={onToggleCollection}
            >
              {togglingCollection ? 'Updating...' : 'Enable collection'}
            </button>
          ) : null}
        </div>
      ) : null}
      {reportsAtCap || logsAtCap ? (
        <p
          className="crashlytics__notice crashlytics__notice--cap"
          role="status"
          data-crashlytics-notice="buffer-cap"
        >
          Ring buffer at capacity (
          {[
            reportsAtCap ? `reports ${detail.totalReportCount}/${detail.reportsCap}` : null,
            logsAtCap ? `logs ${detail.totalLogCount}/${detail.logsCap}` : null,
          ]
            .filter(Boolean)
            .join(', ')}
          ). Oldest entries are evicted automatically as new telemetry arrives
          {detail.maxRetentionCap && detail.reportsCap < detail.maxRetentionCap
            ? ` (raise retention up to ${detail.maxRetentionCap} in App details)`
            : ''}
          .
        </p>
      ) : null}
    </div>
  );
}

/**
 * Tertiary app-level metadata tucked into a collapsed Fold beneath the list so
 * version, region, user, custom keys, buffer usage, and previous-run state do
 * not compete with the crash reports.
 */
const RETENTION_PRESETS = [256, 512, 1024, 2048] as const;

export function CrashlyticsAppDetailsFold({
  appId,
  detail,
  fatalCount,
  customKeys,
  togglingCollection = false,
  onToggleCollection,
  updatingRetention = false,
  onSetRetention,
}: {
  readonly appId: string;
  readonly detail: CrashlyticsInspectData;
  readonly fatalCount: number;
  readonly customKeys: ReadonlyArray<readonly [string, string | number | boolean]>;
  readonly togglingCollection?: boolean;
  readonly onToggleCollection?: () => void;
  readonly updatingRetention?: boolean;
  readonly onSetRetention?: (cap: number) => void;
}) {
  const reportSummaryParts = [`${detail.totalReportCount} / ${detail.reportsCap}`];
  if (fatalCount > 0) reportSummaryParts.push(`${fatalCount} fatal`);
  if (detail.totalUnsentCount > 0) reportSummaryParts.push(`${detail.totalUnsentCount} unsent`);

  const retentionOptions = RETENTION_PRESETS.includes(
    detail.reportsCap as (typeof RETENTION_PRESETS)[number],
  )
    ? [...RETENTION_PRESETS]
    : [...RETENTION_PRESETS, detail.reportsCap].sort((a, b) => a - b);

  const evictedParts: string[] = [];
  if ((detail.evictedReports ?? 0) > 0) {
    evictedParts.push(pluralCount(detail.evictedReports ?? 0, 'report', 'reports'));
  }
  if ((detail.evictedUnsentReports ?? 0) > 0) {
    evictedParts.push(pluralCount(detail.evictedUnsentReports ?? 0, 'unsent', 'unsent'));
  }
  if ((detail.evictedLogs ?? 0) > 0) {
    evictedParts.push(pluralCount(detail.evictedLogs ?? 0, 'log', 'logs'));
  }

  return (
    <div className="crashlytics__app-details" data-pyric-ui="crashlytics-app-details">
      <Fold
        header={<span className="crashlytics__app-details-title">App details</span>}
        defaultOpen={false}
        className="crashlytics__details-fold"
        summaryClassName="crashlytics__details-toggle"
        bodyClassName="crashlytics__details-body"
      >
        <dl className="crashlytics__dl">
          <div className="crashlytics__dl-row">
            <dt>App ID</dt>
            <dd>{appId}</dd>
          </div>
          <div className="crashlytics__dl-row">
            <dt>Reports</dt>
            <dd className="crashlytics__num">{reportSummaryParts.join(' · ')}</dd>
          </div>
          <div className="crashlytics__dl-row">
            <dt>Logs</dt>
            <dd className="crashlytics__num">
              {detail.totalLogCount} / {detail.logsCap}
            </dd>
          </div>
          {onSetRetention ? (
            <div className="crashlytics__dl-row">
              <dt>Retention cap</dt>
              <dd className="crashlytics__collection-value">
                <select
                  className="crashlytics__select"
                  data-crashlytics-control="retention-cap"
                  aria-label="Per-app retention cap"
                  disabled={updatingRetention}
                  value={String(detail.reportsCap)}
                  onChange={(e) => {
                    const nextCap = Number(e.target.value);
                    if (Number.isInteger(nextCap) && nextCap > 0) {
                      onSetRetention(nextCap);
                    }
                  }}
                >
                  {retentionOptions.map((cap) => (
                    <option key={cap} value={String(cap)}>
                      {cap} per app{cap === 256 ? ' (default)' : ''}
                    </option>
                  ))}
                </select>
                {detail.logsCap !== detail.reportsCap ? (
                  <span className="crashlytics__num">(logs cap: {detail.logsCap})</span>
                ) : null}
              </dd>
            </div>
          ) : null}
          {evictedParts.length > 0 ? (
            <div className="crashlytics__dl-row">
              <dt>Evicted</dt>
              <dd className="crashlytics__num">{evictedParts.join(', ')}</dd>
            </div>
          ) : null}
          <div className="crashlytics__dl-row">
            <dt>Collection</dt>
            <dd className="crashlytics__collection-value">
              <span>{detail.collectionEnabled === false ? 'Disabled' : 'Enabled'}</span>
              {onToggleCollection ? (
                <button
                  type="button"
                  className="studio-button"
                  data-crashlytics-control="toggle-collection"
                  aria-pressed={detail.collectionEnabled !== false}
                  disabled={togglingCollection}
                  onClick={onToggleCollection}
                >
                  {togglingCollection
                    ? 'Updating...'
                    : detail.collectionEnabled === false
                      ? 'Enable collection'
                      : 'Disable collection'}
                </button>
              ) : null}
            </dd>
          </div>
          {detail.didCrashOnPreviousExecution ? (
            <div className="crashlytics__dl-row">
              <dt>Previous run</dt>
              <dd>Crashed on previous execution</dd>
            </div>
          ) : null}
          {detail.appVersion ? (
            <div className="crashlytics__dl-row">
              <dt>Version</dt>
              <dd>{detail.appVersion}</dd>
            </div>
          ) : null}
          {detail.region ? (
            <div className="crashlytics__dl-row">
              <dt>Region</dt>
              <dd>{detail.region}</dd>
            </div>
          ) : null}
          {detail.userId ? (
            <div className="crashlytics__dl-row">
              <dt>User</dt>
              <dd>{detail.userId}</dd>
            </div>
          ) : null}
          {customKeys.length > 0 ? (
            <div className="crashlytics__dl-row">
              <dt>Custom keys</dt>
              <dd>
                <span className="crashlytics__inline-attrs">
                  {customKeys.map(([key, value]) => (
                    <code key={key} className="crashlytics__attr-token">
                      {key}={String(value)}
                    </code>
                  ))}
                </span>
              </dd>
            </div>
          ) : null}
        </dl>
      </Fold>
    </div>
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
    const filteredOut = total > 0 && hasActiveFilters;
    return (
      <div className="crashlytics__empty-inline">
        <EmptyState
          className="crashlytics__empty-state"
          title={filteredOut ? 'No logs match your search' : 'No logs recorded'}
          body={
            filteredOut ? (
              `${pluralCount(total, 'log entry', 'log entries')} hidden by “${searchQuery.trim()}”.`
            ) : (
              <>
                Call <code className="mono">log()</code> from your app to capture timestamped
                breadcrumbs here.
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
              className="crashlytics__pills"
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
