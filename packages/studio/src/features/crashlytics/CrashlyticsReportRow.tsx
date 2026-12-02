import { useState } from 'react';
import type { CrashlyticsReport } from './crashlytics-client.js';

export function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return String(ms);
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to textarea copy for restricted frames.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function CrashlyticsReportRow({ report }: { report: CrashlyticsReport }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const attrEntries = Object.entries(report.attributes);
  const keyEntries = Object.entries(report.customKeys);

  const handleCopyStack = async () => {
    if (!report.stack) return;
    const ok = await copyText(report.stack);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <article className="crashlytics__row" data-crashlytics-report={report.reportId}>
      <button
        type="button"
        className="crashlytics__row-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="crashlytics__row-main">
          <span className="crashlytics__caret" aria-hidden="true">
            {expanded ? '▾' : '▸'}
          </span>
          <span className="crashlytics__error-name">{report.name}</span>
          <span className="crashlytics__error-msg">{report.message}</span>
        </span>
        <span className="crashlytics__row-badges">
          {report.fatal ? (
            <span className="crashlytics__badge crashlytics__badge--fatal">fatal</span>
          ) : (
            <span className="crashlytics__badge">non-fatal</span>
          )}
          <span className="crashlytics__badge">{report.sdkPlatform}</span>
          <span
            className={
              report.flushed
                ? 'crashlytics__badge crashlytics__badge--flushed'
                : 'crashlytics__badge'
            }
          >
            {report.flushed ? 'flushed' : 'queued'}
          </span>
          <span className="crashlytics__time">{formatTimestamp(report.timestampMs)}</span>
        </span>
      </button>

      {expanded ? (
        <div className="crashlytics__detail">
          <div className="crashlytics__detail-meta">
            <span>id: <code>{report.reportId}</code></span>
            {report.code ? <span>code: <code>{report.code}</code></span> : null}
            {report.cause ? <span>cause: <code>{report.cause}</code></span> : null}
            {report.userId ? <span>userId: <code>{report.userId}</code></span> : null}
            {report.appVersion ? <span>version: <code>{report.appVersion}</code></span> : null}
            {report.region ? <span>region: <code>{report.region}</code></span> : null}
          </div>

          <div className="crashlytics__section">
            <div className="crashlytics__section-head">
              <h3>Stack trace</h3>
              {report.stack ? (
                <button
                  type="button"
                  className="crashlytics__btn crashlytics__btn--sm"
                  onClick={() => void handleCopyStack()}
                >
                  {copied ? 'Copied' : 'Copy stack'}
                </button>
              ) : null}
            </div>
            {report.stack ? (
              <pre className="crashlytics__stack">{report.stack}</pre>
            ) : (
              <p className="crashlytics__muted">No stack trace attached.</p>
            )}
          </div>

          {attrEntries.length > 0 ? (
            <div className="crashlytics__section">
              <h3>Attributes</h3>
              <table className="crashlytics__kv">
                <tbody>
                  {attrEntries.map(([key, value]) => (
                    <tr key={key}>
                      <th>{key}</th>
                      <td>{String(value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {keyEntries.length > 0 ? (
            <div className="crashlytics__section">
              <h3>Custom keys (snapshot)</h3>
              <table className="crashlytics__kv">
                <tbody>
                  {keyEntries.map(([key, value]) => (
                    <tr key={key}>
                      <th>{key}</th>
                      <td>{String(value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <div className="crashlytics__section">
            <h3>Breadcrumbs ({report.breadcrumbs.length})</h3>
            {report.breadcrumbs.length === 0 ? (
              <p className="crashlytics__muted">No breadcrumbs attached to this report.</p>
            ) : (
              <ol className="crashlytics__crumbs">
                {report.breadcrumbs.map((crumb, index) => (
                  <li key={`${crumb.timestampMs}-${index}`}>
                    <span className="crashlytics__time">
                      {formatTimestamp(crumb.timestampMs)}
                    </span>
                    <span className="crashlytics__crumb-msg">{crumb.message}</span>
                    {crumb.attributes && Object.keys(crumb.attributes).length > 0 ? (
                      <code className="crashlytics__crumb-attrs">
                        {JSON.stringify(crumb.attributes)}
                      </code>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      ) : null}
    </article>
  );
}
