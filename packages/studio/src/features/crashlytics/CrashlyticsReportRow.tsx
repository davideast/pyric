/**
 * Expandable Crashlytics report row built directly over shared `@pyric/ui`
 * primitives (`Fold`, `Badge`, `CopyButton`, `JsonView`) and `defaultFormatTime`.
 */
import { Fold } from '@pyric/ui/agents';
import { Badge, CopyButton, JsonView, useToast } from '@pyric/ui/primitives';
import type { CrashlyticsReport } from './crashlytics-client.js';
import {
  customKeysEqual,
  formatIsoTimestamp,
  formatShortTime,
  hasNestedAttribute,
  hasRealStack,
  pluralCount,
} from './crashlytics-model.js';
import { InlineAttributes } from './CrashlyticsChrome.js';

export interface CrashlyticsReportRowProps {
  readonly report: CrashlyticsReport;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Number of grouped occurrences represented by this row (1 when ungrouped). */
  readonly occurrenceCount?: number;
  /** Earliest timestamp in a duplicate group, when `occurrenceCount > 1`. */
  readonly firstTimestampMs?: number;
  /** Current active-app custom keys so identical crash snapshots stay quiet. */
  readonly currentAppCustomKeys?: Readonly<Record<string, string | number | boolean>>;
}

function AttributeList({
  entries,
  record,
  label,
}: {
  readonly entries: ReadonlyArray<readonly [string, unknown]>;
  readonly record: Readonly<Record<string, unknown>>;
  readonly label: string;
}) {
  if (hasNestedAttribute(record)) {
    return (
      <div className="crashlytics__json-wrap" aria-label={label}>
        <JsonView value={record} defaultCollapsedDepth={1} />
      </div>
    );
  }
  return (
    <dl className="crashlytics__dl">
      {entries.map(([key, value]) => (
        <div key={key} className="crashlytics__dl-row">
          <dt>{key}</dt>
          <dd>{String(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function CrashlyticsReportRow({
  report,
  open,
  onOpenChange,
  occurrenceCount = 1,
  firstTimestampMs,
  currentAppCustomKeys,
}: CrashlyticsReportRowProps) {
  const { toast } = useToast();
  const attrEntries = Object.entries(report.attributes);
  const keyEntries = Object.entries(report.customKeys);
  const realStack = hasRealStack(report.stack) ? report.stack : null;
  const iso = formatIsoTimestamp(report.timestampMs);
  const snapshotMatchesCurrent =
    keyEntries.length > 0 &&
    currentAppCustomKeys !== undefined &&
    customKeysEqual(report.customKeys, currentAppCustomKeys);

  const handleCopyError = () => {
    toast({
      title: 'Could not copy to clipboard',
      body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
      kind: 'error',
    });
  };

  const crumbCounts = new Map<string, number>();

  const header = (
    <span className="crashlytics__row-header">
      <span className="crashlytics__row-main">
        <span className="crashlytics__error-name">{report.name}</span>
        {occurrenceCount > 1 ? (
          <Badge
            kind="repeat"
            className="crashlytics__badge"
            ariaLabel={`${occurrenceCount} identical occurrences`}
          >
            ×{occurrenceCount}
          </Badge>
        ) : null}
        <span className="crashlytics__error-msg" title={report.message}>
          {report.message}
        </span>
      </span>
      <span className="crashlytics__row-badges">
        <Badge
          kind={report.fatal ? 'fatal' : 'non-fatal'}
          className="crashlytics__badge"
        >
          {report.fatal ? 'fatal' : 'non-fatal'}
        </Badge>
        <Badge kind="platform" className="crashlytics__badge">
          {report.sdkPlatform}
        </Badge>
        <Badge
          kind={report.flushed ? 'flushed' : 'queued'}
          className="crashlytics__badge"
        >
          {report.flushed ? 'flushed' : 'queued'}
        </Badge>
        <time className="crashlytics__time" dateTime={iso} title={iso}>
          {formatShortTime(report.timestampMs)}
        </time>
      </span>
    </span>
  );

  return (
    <article className="crashlytics__row" data-crashlytics-report={report.reportId}>
      <Fold
        header={header}
        open={open}
        onOpenChange={onOpenChange}
        tone={report.fatal ? 'error' : 'normal'}
        className="crashlytics__fold"
        summaryClassName="crashlytics__row-toggle"
        bodyClassName="crashlytics__detail"
      >
        <div className="crashlytics__section">
          <div className="crashlytics__section-head">
            <h3>Message</h3>
            <CopyButton
              text={`${report.name}: ${report.message}`}
              ariaLabel="Copy error message"
              className="studio-button crashlytics__copy-btn"
              onError={handleCopyError}
            />
          </div>
          <p className="crashlytics__full-msg">
            <span className="crashlytics__full-msg-name">{report.name}:</span> {report.message}
          </p>
        </div>

        <dl className="crashlytics__meta-grid" aria-label="Report metadata">
          <div className="crashlytics__meta-item">
            <dt>Report ID</dt>
            <dd className="mono">{report.reportId}</dd>
          </div>
          <div className="crashlytics__meta-item">
            <dt>Recorded</dt>
            <dd className="mono">
              <time dateTime={iso}>{iso}</time>
            </dd>
          </div>
          {occurrenceCount > 1 && firstTimestampMs !== undefined ? (
            <div className="crashlytics__meta-item">
              <dt>Occurrences</dt>
              <dd className="mono">
                {pluralCount(occurrenceCount, 'event', 'events')} (first{' '}
                {formatShortTime(firstTimestampMs)})
              </dd>
            </div>
          ) : null}
          {report.code ? (
            <div className="crashlytics__meta-item">
              <dt>Code</dt>
              <dd className="mono">{report.code}</dd>
            </div>
          ) : null}
          {report.cause ? (
            <div className="crashlytics__meta-item">
              <dt>Cause</dt>
              <dd className="mono">{report.cause}</dd>
            </div>
          ) : null}
          {report.userId ? (
            <div className="crashlytics__meta-item">
              <dt>User ID</dt>
              <dd className="mono">{report.userId}</dd>
            </div>
          ) : null}
          {report.appVersion ? (
            <div className="crashlytics__meta-item">
              <dt>Version</dt>
              <dd className="mono">{report.appVersion}</dd>
            </div>
          ) : null}
          {report.region ? (
            <div className="crashlytics__meta-item">
              <dt>Region</dt>
              <dd className="mono">{report.region}</dd>
            </div>
          ) : null}
        </dl>

        <div className="crashlytics__section">
          <div className="crashlytics__section-head">
            <h3>Stack trace</h3>
            {realStack !== null ? (
              <CopyButton
                text={realStack}
                ariaLabel="Copy stack trace"
                className="studio-button crashlytics__copy-btn"
                onError={handleCopyError}
              />
            ) : null}
          </div>
          {realStack !== null ? (
            <pre className="crashlytics__stack">{realStack}</pre>
          ) : (
            <p className="crashlytics__empty-note">No stack trace available.</p>
          )}
        </div>

        {attrEntries.length > 0 ? (
          <div className="crashlytics__section">
            <h3>Attributes</h3>
            <AttributeList entries={attrEntries} record={report.attributes} label="Report attributes" />
          </div>
        ) : null}

        {keyEntries.length > 0 ? (
          <div className="crashlytics__section">
            <h3>Custom keys at crash</h3>
            {snapshotMatchesCurrent ? (
              <p className="crashlytics__empty-note">
                Matches the active app’s current custom keys ({pluralCount(keyEntries.length, 'key', 'keys')}).
              </p>
            ) : (
              <AttributeList
                entries={keyEntries}
                record={report.customKeys}
                label="Custom keys snapshot at crash"
              />
            )}
          </div>
        ) : null}

        <div className="crashlytics__section">
          <h3>Breadcrumbs ({report.breadcrumbs.length})</h3>
          {report.breadcrumbs.length === 0 ? (
            <p className="crashlytics__empty-note">No breadcrumbs attached to this report.</p>
          ) : (
            <ol className="crashlytics__crumbs">
              {report.breadcrumbs.map((crumb) => {
                const crumbIso = formatIsoTimestamp(crumb.timestampMs);
                const base = `${crumb.timestampMs}:${crumb.message}`;
                const seen = (crumbCounts.get(base) ?? 0) + 1;
                crumbCounts.set(base, seen);
                return (
                  <li key={`${base}#${seen}`} className="crashlytics__crumb-item">
                    <time className="crashlytics__time" dateTime={crumbIso} title={crumbIso}>
                      {formatShortTime(crumb.timestampMs)}
                    </time>
                    <span className="crashlytics__crumb-msg">{crumb.message}</span>
                    <InlineAttributes attributes={crumb.attributes} />
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </Fold>
    </article>
  );
}
