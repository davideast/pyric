/**
 * Expandable Crashlytics report row structured recursively by content hierarchy:
 *   Row (collapsed) : time -> error name + message -> FATAL / ×N / queued
 *   Opened report   : Stack trace (primary) -> Breadcrumbs, Attributes,
 *                     Occurrences (secondary) -> quiet one-line metadata footer
 *                     and hover/focus/touch Copy actions (tertiary).
 */
import { useRef, useState, type ChangeEvent } from 'react';
import { Fold } from '@pyric/ui/agents';
import { Badge, CopyButton, JsonView, useToast } from '@pyric/ui/primitives';
import type { CrashlyticsReport } from './crashlytics-client.js';
import {
  customKeysEqual,
  formatIsoTimestamp,
  formatShortTime,
  hasNestedAttribute,
  hasRealStack,
} from './crashlytics-model.js';
import {
  detectSymbolMapInput,
  resolveReportSymbolication,
  type LoadedSymbolMap,
} from './crashlytics-symbolication.js';
import { InlineAttributes } from './CrashlyticsChrome.js';

export interface CrashlyticsReportRowProps {
  readonly report: CrashlyticsReport;
  readonly occurrences: readonly CrashlyticsReport[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Current active-app custom keys so matching crash snapshots stay off the detail view. */
  readonly currentAppCustomKeys?: Readonly<Record<string, string | number | boolean>>;
  /** Export a single report payload as JSON. */
  readonly onExportReport?: (reportId: string) => void;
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
  occurrences,
  open,
  onOpenChange,
  currentAppCustomKeys,
  onExportReport,
}: CrashlyticsReportRowProps) {
  const { toast } = useToast();
  const [loadedMap, setLoadedMap] = useState<LoadedSymbolMap | null>(null);
  const [showRawStack, setShowRawStack] = useState(false);
  const mapInputRef = useRef<HTMLInputElement | null>(null);
  const occurrenceCount = occurrences.length;
  const hasQueued = occurrences.some((item) => !item.flushed);
  const attrEntries = Object.entries(report.attributes);
  const keyEntries = Object.entries(report.customKeys);
  const realStack = hasRealStack(report.stack) ? report.stack : null;
  const symbolication = resolveReportSymbolication(report, realStack, loadedMap);
  const canShowSymbolicated = Boolean(symbolication?.symbolicated);
  const showingSymbolicated = canShowSymbolicated && !showRawStack;
  const displayedStack =
    realStack === null
      ? null
      : showingSymbolicated && symbolication !== null
        ? symbolication.formattedStack
        : realStack;
  const iso = formatIsoTimestamp(report.timestampMs);
  const showCustomKeyDiff =
    keyEntries.length > 0 &&
    (currentAppCustomKeys === undefined || !customKeysEqual(report.customKeys, currentAppCustomKeys));

  const handleLoadSymbolMap = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const content = await file.text();
      setLoadedMap({
        fileName: file.name,
        maps: detectSymbolMapInput(file.name, content),
      });
      setShowRawStack(false);
    } catch (err) {
      toast({
        title: 'Could not read symbol map',
        body: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    }
  };

  const handleCopyError = () => {
    toast({
      title: 'Could not copy to clipboard',
      body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
      kind: 'error',
    });
  };

  const footerItems: Array<{ readonly key: string; readonly text: string; readonly title?: string }> =
    [
      { key: 'id', text: report.reportId },
      { key: 'ts', text: iso },
      { key: 'platform', text: report.sdkPlatform },
    ];
  if (report.code) footerItems.push({ key: 'code', text: `code ${report.code}` });
  if (report.cause) footerItems.push({ key: 'cause', text: `cause: ${report.cause}` });
  if (report.userId) footerItems.push({ key: 'user', text: `user ${report.userId}` });
  if (report.appVersion) footerItems.push({ key: 'ver', text: `v${report.appVersion}` });
  if (report.region) footerItems.push({ key: 'region', text: report.region });

  const crumbCounts = new Map<string, number>();

  const header = (
    <span className="crashlytics__row-header">
      <time className="crashlytics__time crashlytics__row-time" dateTime={iso} title={iso}>
        {formatShortTime(report.timestampMs)}
      </time>
      <span className="crashlytics__row-main">
        <span className="crashlytics__error-name">{report.name}</span>
        <span className="crashlytics__error-msg" title={open ? undefined : report.message}>
          {report.message}
        </span>
      </span>
      <span className="crashlytics__row-signals">
        {occurrenceCount > 1 ? (
          <Badge
            kind="repeat"
            className="crashlytics__badge"
            ariaLabel={`${occurrenceCount} identical occurrences`}
          >
            ×{occurrenceCount}
          </Badge>
        ) : null}
        {hasQueued ? (
          <Badge kind="queued" className="crashlytics__badge">
            queued
          </Badge>
        ) : null}
        {report.fatal ? (
          <Badge kind="fatal" className="crashlytics__badge">
            FATAL
          </Badge>
        ) : null}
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
        <div className="crashlytics__section crashlytics__stack-section" data-crashlytics-primary-detail="">
          {displayedStack !== null ? (
            <>
              <div className="crashlytics__stack-wrap">
                <pre className="crashlytics__stack">{displayedStack}</pre>
                <div className="crashlytics__stack-actions">
                  {symbolication !== null && symbolication.symbolicated ? (
                    <span className="crashlytics__stack-status" data-crashlytics-symbolicated="">
                      {showingSymbolicated
                        ? `Symbolicated (${symbolication.resolvedCount}/${symbolication.totalFrames})`
                        : 'Raw stack'}
                    </span>
                  ) : null}
                  <input
                    ref={mapInputRef}
                    type="file"
                    accept=".map,.json,.txt,.sym"
                    hidden
                    aria-label="Load local symbol map"
                    data-crashlytics-control="symbol-map-input"
                    onChange={(e) => void handleLoadSymbolMap(e)}
                  />
                  {canShowSymbolicated ? (
                    <button
                      type="button"
                      className="studio-button crashlytics__stack-btn crashlytics__reveal-action"
                      data-crashlytics-control="toggle-stack-view"
                      onClick={() => setShowRawStack((prev) => !prev)}
                    >
                      {showRawStack ? 'Symbolicated' : 'Raw'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="studio-button crashlytics__stack-btn crashlytics__reveal-action"
                    data-crashlytics-control="load-symbol-map"
                    onClick={() => mapInputRef.current?.click()}
                  >
                    {loadedMap ? 'Change map…' : 'Load map…'}
                  </button>
                  <CopyButton
                    text={displayedStack}
                    label="Copy stack"
                    ariaLabel="Copy stack trace"
                    className="studio-button crashlytics__copy-btn crashlytics__reveal-action"
                    onError={handleCopyError}
                  />
                </div>
              </div>
              {symbolication !== null && symbolication.warnings.length > 0 ? (
                <p className="crashlytics__stack-warning" role="status" data-crashlytics-symbolication-warning="">
                  {symbolication.warnings[0]}
                </p>
              ) : null}
            </>
          ) : (
            <p className="crashlytics__empty-note">No stack trace available.</p>
          )}
        </div>

        {report.breadcrumbs.length > 0 ? (
          <div className="crashlytics__section">
            <h3>Breadcrumbs</h3>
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
          </div>
        ) : null}

        {attrEntries.length > 0 ? (
          <div className="crashlytics__section">
            <h3>Attributes</h3>
            <AttributeList entries={attrEntries} record={report.attributes} label="Report attributes" />
          </div>
        ) : null}

        {showCustomKeyDiff ? (
          <div className="crashlytics__section">
            <h3>Custom keys at crash</h3>
            <AttributeList
              entries={keyEntries}
              record={report.customKeys}
              label="Custom keys snapshot at crash"
            />
          </div>
        ) : null}

        {occurrenceCount > 1 ? (
          <div className="crashlytics__section">
            <h3>Occurrences ({occurrenceCount})</h3>
            <ol className="crashlytics__occurrences">
              {occurrences.map((occ) => {
                const occIso = formatIsoTimestamp(occ.timestampMs);
                return (
                  <li key={occ.reportId} className="crashlytics__occurrence-item">
                    <time className="crashlytics__time" dateTime={occIso} title={occIso}>
                      {formatShortTime(occ.timestampMs)}
                    </time>
                    <code className="mono crashlytics__occurrence-id">{occ.reportId}</code>
                    {!occ.flushed ? (
                      <Badge kind="queued" className="crashlytics__badge">
                        queued
                      </Badge>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </div>
        ) : null}

        <footer className="crashlytics__meta-footer" aria-label="Report metadata">
          <div className="crashlytics__meta-line">
            {footerItems.map((item) => (
              <span key={item.key} className="crashlytics__meta-token">
                {item.text}
              </span>
            ))}
          </div>
          <div className="crashlytics__meta-actions">
            {onExportReport ? (
              <button
                type="button"
                className="studio-button crashlytics__copy-btn crashlytics__reveal-action"
                data-crashlytics-control="export-report"
                onClick={() => onExportReport(report.reportId)}
              >
                Export JSON
              </button>
            ) : null}
            <CopyButton
              text={`${report.name}: ${report.message}`}
              label="Copy error"
              ariaLabel="Copy error message"
              className="studio-button crashlytics__copy-btn crashlytics__reveal-action"
              onError={handleCopyError}
            />
          </div>
        </footer>
      </Fold>
    </article>
  );
}
