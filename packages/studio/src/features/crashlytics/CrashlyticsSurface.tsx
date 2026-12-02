import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { WorkerLivePlane } from '../../clients/worker-live.js';
import { useLiveHost } from '../../shell/live-status.js';
import { currentPath, pushPath, subscribeToLocation } from '../../shell/router.js';
import { useSandboxWorkerLive } from '../../shell/use-sandbox-worker-gate.js';
import {
  clearCrashlyticsApp,
  inspectCrashlyticsApp,
  listCrashlyticsApps,
  type CrashlyticsAppSummary,
  type CrashlyticsClearScope,
  type CrashlyticsInspectData,
} from './crashlytics-client.js';
import { CrashlyticsReportRow, formatTimestamp } from './CrashlyticsReportRow.js';
import './crashlytics.css';

type SubView = 'reports' | 'unsent' | 'logs';

function routedAppFromLocation(): string | undefined {
  const loc = currentPath();
  if (loc.tab !== 'crashlytics') return undefined;
  const raw = loc.query?.app;
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

function useRoutedCrashlyticsApp(): readonly [
  string | undefined,
  (appId: string | undefined) => void,
] {
  const appId = useSyncExternalStore(
    subscribeToLocation,
    routedAppFromLocation,
    () => undefined,
  );
  const setAppId = useCallback((next: string | undefined) => {
    const normalized = next && next.length > 0 ? next : undefined;
    const loc = currentPath();
    if (loc.tab === 'crashlytics' && loc.query?.app === normalized) return;
    pushPath(
      normalized === undefined
        ? { tab: 'crashlytics' }
        : { tab: 'crashlytics', query: { app: normalized } },
    );
  }, []);
  return [appId, setAppId] as const;
}

export function CrashlyticsSurface() {
  const liveHost = useLiveHost();
  const live = useSandboxWorkerLive();
  const isLiveMode = liveHost !== null;

  return (
    <section className="studio-surface grid gap-4" aria-labelledby="crashlytics-title">
      <div className="studio-surface__intro">
        <p className="studio-surface__eyebrow">Crashlytics</p>
        <h1 id="crashlytics-title" className="studio-surface__title">
          Crashlytics
        </h1>
        <p className="studio-surface__copy">
          {isLiveMode
            ? 'Crashlytics telemetry is silenced locally under live mode with zero egress to Google.'
            : 'Inspect recorded crash reports, breadcrumbs, logs, and clear per-app sandbox state.'}
        </p>
      </div>
      {isLiveMode ? (
        <div className="crashlytics__notice" data-pyric-ui="crashlytics-live-notice">
          <h2>Zero-egress live mode</h2>
          <p>
            In live observation mode, <code>firebase/crashlytics</code> runs as a local no-op so
            development errors are never sent to Google unless you explicitly opt in via{' '}
            <code>passThrough</code>. Run in sandbox mode to capture and inspect reports here.
          </p>
        </div>
      ) : live ? (
        <SandboxCrashlyticsViewer live={live} />
      ) : (
        <div className="crashlytics__pending" data-pyric-ui="crashlytics-pending">
          Connecting to sandbox worker…
        </div>
      )}
    </section>
  );
}

function SandboxCrashlyticsViewer({ live }: { live: WorkerLivePlane }) {
  const [routedApp, setRoutedApp] = useRoutedCrashlyticsApp();
  const [apps, setApps] = useState<CrashlyticsAppSummary[]>([]);
  const [detail, setDetail] = useState<CrashlyticsInspectData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [subView, setSubView] = useState<SubView>('reports');
  const [fatalOnly, setFatalOnly] = useState(false);
  const [clearScope, setClearScope] = useState<CrashlyticsClearScope>('all');
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const routedAppRef = useRef(routedApp);
  routedAppRef.current = routedApp;
  const fatalOnlyRef = useRef(fatalOnly);
  fatalOnlyRef.current = fatalOnly;

  const refresh = useCallback(async () => {
    if (inFlightRef.current) {
      queuedRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      const nextApps = await listCrashlyticsApps(live.db);
      const selected =
        routedAppRef.current && nextApps.some((a) => a.appId === routedAppRef.current)
          ? routedAppRef.current
          : nextApps.length > 0
            ? nextApps[0]!.appId
            : routedAppRef.current;
      const nextDetail =
        selected !== undefined
          ? await inspectCrashlyticsApp(live.db, {
              appId: selected,
              fatalOnly: fatalOnlyRef.current,
              includeLogs: true,
            })
          : null;
      setApps(nextApps);
      setDetail(nextDetail);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      inFlightRef.current = false;
      if (queuedRef.current) {
        queuedRef.current = false;
        void refresh();
      }
    }
  }, [live.db]);

  useEffect(() => {
    setConfirmClear(false);
    void refresh();
  }, [refresh, routedApp, fatalOnly]);

  useEffect(() => {
    return live.feed.subscribe((event) => {
      if (
        (event.kind === 'service_mutation' && event.service === 'crashlytics') ||
        event.kind === 'session_boundary'
      ) {
        void refresh();
      }
    });
  }, [live.feed, refresh]);

  const activeAppId = detail?.appId ?? routedApp ?? apps[0]?.appId;
  const customKeys = useMemo(
    () => (detail ? Object.entries(detail.customKeys) : []),
    [detail],
  );
  const reportsAtCap = detail !== null && detail.totalReportCount >= detail.reportsCap;
  const logsAtCap = detail !== null && detail.totalLogCount >= detail.logsCap;

  const handleConfirmClear = async () => {
    if (!activeAppId || clearing) return;
    setClearing(true);
    try {
      await clearCrashlyticsApp(live.db, { appId: activeAppId, scope: clearScope });
      setConfirmClear(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  if (loading && apps.length === 0 && detail === null) {
    return (
      <div className="crashlytics__pending" data-pyric-ui="crashlytics-loading">
        Loading Crashlytics telemetry…
      </div>
    );
  }

  return (
    <div className="grid gap-3" data-pyric-ui="crashlytics-sandbox">
      {error ? (
        <p className="crashlytics__error" role="alert">
          {error}
        </p>
      ) : null}

      {apps.length > 1 || (routedApp && !apps.some((a) => a.appId === routedApp)) ? (
        <div
          className="crashlytics__apps"
          role="tablist"
          aria-label="Crashlytics apps"
        >
          {apps.map((entry) => {
            const active = entry.appId === activeAppId;
            return (
              <button
                key={entry.appId}
                type="button"
                role="tab"
                aria-selected={active}
                className={
                  active
                    ? 'crashlytics__app-pill crashlytics__app-pill--active'
                    : 'crashlytics__app-pill'
                }
                onClick={() => setRoutedApp(entry.appId)}
              >
                <span>{entry.appId}</span>
                <span className="crashlytics__pill-meta">
                  {entry.reportCount}r · {entry.logCount}l
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {detail === null || (apps.length === 0 && detail.totalReportCount === 0 && detail.totalLogCount === 0) ? (
        <div className="crashlytics__empty" data-pyric-ui="crashlytics-empty">
          <p>No Crashlytics reports or logs recorded yet.</p>
          <p className="crashlytics__muted">
            Call <code>recordError()</code> or <code>log()</code> from{' '}
            <code>firebase/crashlytics</code> to inspect captured errors, stacks, and breadcrumbs
            locally.
          </p>
        </div>
      ) : (
        <div className="crashlytics__panel">
          <div className="crashlytics__summary">
            <div className="crashlytics__stats">
              <span className={reportsAtCap ? 'crashlytics__stat crashlytics__stat--cap' : 'crashlytics__stat'}>
                Reports: <strong>{detail.totalReportCount}</strong> / {detail.reportsCap}
              </span>
              <span className="crashlytics__stat">
                Fatal:{' '}
                <strong>{detail.reports.filter((r) => r.fatal).length}</strong>
              </span>
              <span className="crashlytics__stat">
                Unsent: <strong>{detail.totalUnsentCount}</strong>
              </span>
              <span className={logsAtCap ? 'crashlytics__stat crashlytics__stat--cap' : 'crashlytics__stat'}>
                Logs: <strong>{detail.totalLogCount}</strong> / {detail.logsCap}
              </span>
              {detail.appVersion ? (
                <span className="crashlytics__stat">
                  Version: <code>{detail.appVersion}</code>
                </span>
              ) : null}
              {detail.region ? (
                <span className="crashlytics__stat">
                  Region: <code>{detail.region}</code>
                </span>
              ) : null}
              {detail.userId ? (
                <span className="crashlytics__stat">
                  User: <code>{detail.userId}</code>
                </span>
              ) : null}
            </div>

            <div className="crashlytics__actions">
              <label className="crashlytics__toggle">
                <input
                  type="checkbox"
                  checked={fatalOnly}
                  onChange={(e) => setFatalOnly(e.target.checked)}
                />
                Fatal only
              </label>

              <select
                className="crashlytics__select"
                aria-label="Clear scope"
                value={clearScope}
                onChange={(e) => setClearScope(e.target.value as CrashlyticsClearScope)}
              >
                <option value="all">all</option>
                <option value="reports">reports</option>
                <option value="logs">logs</option>
              </select>

              {confirmClear ? (
                <span className="crashlytics__confirm">
                  <button
                    type="button"
                    className="crashlytics__btn crashlytics__btn--danger"
                    disabled={clearing}
                    onClick={() => void handleConfirmClear()}
                  >
                    {clearing ? 'Clearing…' : 'Confirm clear'}
                  </button>
                  <button
                    type="button"
                    className="crashlytics__btn"
                    disabled={clearing}
                    onClick={() => setConfirmClear(false)}
                  >
                    Cancel
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="crashlytics__btn"
                  onClick={() => setConfirmClear(true)}
                >
                  Clear app
                </button>
              )}
            </div>
          </div>

          {customKeys.length > 0 ? (
            <div className="crashlytics__keys">
              <span className="crashlytics__muted">Custom keys:</span>
              {customKeys.map(([key, value]) => (
                <code key={key} className="crashlytics__key-chip">
                  {key}={String(value)}
                </code>
              ))}
            </div>
          ) : null}

          <div className="crashlytics__subtabs" role="tablist" aria-label="Crashlytics view">
            {(['reports', 'unsent', 'logs'] as const).map((view) => {
              const count =
                view === 'reports'
                  ? detail.reports.length
                  : view === 'unsent'
                    ? detail.unsentReports.length
                    : detail.logs.length;
              const label =
                view === 'reports' ? 'Reports' : view === 'unsent' ? 'Unsent' : 'Logs';
              return (
                <button
                  key={view}
                  type="button"
                  role="tab"
                  aria-selected={subView === view}
                  className={
                    subView === view
                      ? 'crashlytics__subtab crashlytics__subtab--active'
                      : 'crashlytics__subtab'
                  }
                  onClick={() => setSubView(view)}
                >
                  {label} ({count})
                </button>
              );
            })}
          </div>

          <div className="crashlytics__body">
            {subView === 'reports' ? (
              detail.reports.length === 0 ? (
                <p className="crashlytics__empty-inner">No matching reports.</p>
              ) : (
                [...detail.reports]
                  .reverse()
                  .map((report) => <CrashlyticsReportRow key={report.reportId} report={report} />)
              )
            ) : subView === 'unsent' ? (
              detail.unsentReports.length === 0 ? (
                <p className="crashlytics__empty-inner">No unsent reports queued.</p>
              ) : (
                [...detail.unsentReports]
                  .reverse()
                  .map((report) => <CrashlyticsReportRow key={report.reportId} report={report} />)
              )
            ) : detail.logs.length === 0 ? (
              <p className="crashlytics__empty-inner">No logs recorded.</p>
            ) : (
              <ul className="crashlytics__logs">
                {[...detail.logs].reverse().map((entry, idx) => (
                  <li key={`${entry.timestampMs}-${idx}`} className="crashlytics__log-row">
                    <span className="crashlytics__time">{formatTimestamp(entry.timestampMs)}</span>
                    <span className="crashlytics__log-msg">{entry.message}</span>
                    {entry.attributes && Object.keys(entry.attributes).length > 0 ? (
                      <code className="crashlytics__crumb-attrs">
                        {JSON.stringify(entry.attributes)}
                      </code>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
