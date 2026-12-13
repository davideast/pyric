/**
 * Supporting presentational blocks for the Pyric Studio AI Logic surface:
 * worker pending card, conditional exception notices, expandable scripted queue
 * rows, collapsed Engine and backend status fold, filtered empty views, and the
 * scripted-queue clear confirmation dialog.
 */
import { useEffect, useState } from 'react';
import { EmptyState, Fold } from '@pyric/ui/agents';
import {
  Badge,
  ConfirmDialog,
  CopyButton,
  JsonView,
  useToast,
} from '@pyric/ui/primitives';
import { useEnvironment } from '../../shell/environment.js';
import type {
  AiLogicStatus,
  AiScriptEntry,
  AiScriptsSnapshot,
} from './ai-logic-client.js';
import {
  formatBackendLabel,
  formatEngineLabel,
  formatMatchSummary,
  formatScriptResponsePreview,
  pluralCount,
  type AiRequestOutcomeFilter,
  type AiScriptStatusFilter,
} from './ai-logic-model.js';
import type { AiLogicSubView } from './use-ai-logic-data.js';

const PENDING_STALL_MS = 10_000;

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
        className="ai-logic__state-card ai-logic__state-card--error"
        role="alert"
        data-pyric-ui="ai-logic-env-error"
      >
        <EmptyState
          className="ai-logic__empty-state"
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
    <div className="ai-logic__state-card" role="status" data-pyric-ui="ai-logic-pending">
      <EmptyState
        className="ai-logic__empty-state"
        title={
          stalled
            ? 'Still waiting for the sandbox connection'
            : runtimeError ?? 'Connecting to sandbox worker...'
        }
        body={
          stalled ? (
            <>
              The AI Logic inspector has not received a ready sandbox connection after 10 seconds.
              Start your local host with <code className="mono">pyric sandbox --hosted</code> or
              reload this tab.
            </>
          ) : (
            'Engine status, scripted responses, and model requests appear once Studio connects to the local sandbox.'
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
 * (non-scripted engine active or Gemini engine missing a server API key).
 * Absent during normal default scripted-engine usage.
 */
export function AiLogicExceptionNotice({
  status,
  scriptsSnap,
  subView,
}: {
  readonly status: AiLogicStatus | null;
  readonly scriptsSnap: AiScriptsSnapshot | null;
  readonly subView: AiLogicSubView;
}) {
  if (!status) return null;
  const nonScripted = status.engine !== 'scripted';
  const missingGeminiKey = status.engine === 'gemini' && !status.keyPresent;
  const showScriptsUnavailable = subView === 'scripts' && scriptsSnap?.available === false;

  if (!nonScripted && !missingGeminiKey && !showScriptsUnavailable) return null;

  return (
    <div className="ai-logic__notices">
      {missingGeminiKey ? (
        <p
          className="ai-logic__notice ai-logic__notice--warn"
          role="status"
          data-ai-notice="missing-key"
        >
          Gemini API engine is active without a detected API key. Set{' '}
          <code className="mono">GEMINI_API_KEY</code> or{' '}
          <code className="mono">GOOGLE_GENAI_API_KEY</code> on the dev server so upstream requests
          can authenticate.
        </p>
      ) : null}
      {nonScripted && !showScriptsUnavailable ? (
        <p className="ai-logic__notice" role="status" data-ai-notice="non-scripted">
          Requests are routed through the {formatEngineLabel(status.engine)} engine
          {status.model ? ` (model ${status.model})` : ''}
          {status.upstream ? ` at ${status.upstream}` : ''}. The local scripted queue applies only
          when running the scripted engine.
        </p>
      ) : null}
    </div>
  );
}

export function AiScriptRow({
  index,
  entry,
  open,
  onOpenChange,
}: {
  readonly index: number;
  readonly entry: AiScriptEntry;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { toast } = useToast();
  const matchSummary = formatMatchSummary(entry.match);
  const preview = formatScriptResponsePreview(entry.response);

  const handleCopyError = () => {
    toast({
      title: 'Could not copy to clipboard',
      body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
      kind: 'error',
    });
  };

  const copyText =
    entry.response.type === 'text'
      ? entry.response.payload
      : JSON.stringify(entry.response.payload, null, 2);

  const matchRows: Array<{ readonly label: string; readonly value: string }> = [];
  if (entry.match === null) {
    matchRows.push({ label: 'Mode', value: 'Unconditional (answers next unmatched call)' });
  } else if ('pattern' in entry.match && typeof entry.match.pattern === 'string') {
    matchRows.push({ label: 'Pattern', value: `/${entry.match.pattern}/` });
  } else {
    if ('model' in entry.match && typeof entry.match.model === 'string') {
      matchRows.push({ label: 'Model', value: entry.match.model });
    }
    if ('substring' in entry.match && typeof entry.match.substring === 'string') {
      matchRows.push({ label: 'Substring', value: entry.match.substring });
    }
    if (matchRows.length === 0) {
      matchRows.push({ label: 'Mode', value: 'Custom predicate function' });
    }
  }

  const header = (
    <span className="ai-logic__row-header">
      <span className="ai-logic__time ai-logic__row-index">#{index + 1}</span>
      <span className="ai-logic__row-main">
        <span className="ai-logic__method">{entry.response.type}</span>
        <span className="ai-logic__model">{matchSummary}</span>
        <span className="ai-logic__preview" title={open ? undefined : preview}>
          {preview}
        </span>
      </span>
      <span className="ai-logic__row-signals">
        {entry.response.type === 'error' ? (
          <Badge kind="error" className="ai-logic__badge">
            error
          </Badge>
        ) : null}
        <Badge
          kind={entry.consumed ? 'consumed' : 'queued'}
          className="ai-logic__badge"
        >
          {entry.consumed ? 'consumed' : 'queued'}
        </Badge>
      </span>
    </span>
  );

  return (
    <article
      className="ai-logic__row"
      data-ai-script-index={index}
      data-ai-script-consumed={entry.consumed ? 'true' : 'false'}
    >
      <Fold
        header={header}
        open={open}
        onOpenChange={onOpenChange}
        tone={entry.response.type === 'error' ? 'error' : 'normal'}
        className="ai-logic__fold"
        summaryClassName="ai-logic__row-toggle"
        bodyClassName="ai-logic__detail"
      >
        <div className="ai-logic__section" data-ai-primary-detail="">
          <h3>Scripted response ({entry.response.type})</h3>
          {entry.response.type === 'text' ? (
            <div className="ai-logic__code-wrap">
              <pre className="ai-logic__code">{entry.response.payload}</pre>
              <div className="ai-logic__code-actions">
                <CopyButton
                  text={copyText}
                  label="Copy payload"
                  ariaLabel="Copy scripted response payload"
                  className="studio-button ai-logic__copy-btn ai-logic__reveal-action"
                  onError={handleCopyError}
                />
              </div>
            </div>
          ) : entry.response.type === 'error' ? (
            <div className="ai-logic__error-box">
              <p className="ai-logic__error-summary">
                {entry.response.payload.code}: {entry.response.payload.message}
              </p>
            </div>
          ) : (
            <div className="ai-logic__json-wrap">
              <JsonView value={entry.response.payload} defaultCollapsedDepth={1} />
            </div>
          )}
        </div>

        <div className="ai-logic__section">
          <h3>Matcher</h3>
          <dl className="ai-logic__dl">
            {matchRows.map((row) => (
              <div key={row.label} className="ai-logic__dl-row">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
            <div className="ai-logic__dl-row">
              <dt>Status</dt>
              <dd>{entry.consumed ? 'Consumed by a prior call' : 'Queued (waiting for match)'}</dd>
            </div>
          </dl>
        </div>
      </Fold>
    </article>
  );
}

/**
 * Tertiary engine and backend metadata tucked into a collapsed Fold beneath the
 * primary stream so configuration details are always inspectable without
 * competing with recorded requests or queued scripts.
 */
export function AiEngineStatusFold({
  status,
  scriptsSnap,
  queuedCount,
  totalScripts,
  totalRequests,
  issueCount,
}: {
  readonly status: AiLogicStatus;
  readonly scriptsSnap: AiScriptsSnapshot | null;
  readonly queuedCount: number;
  readonly totalScripts: number;
  readonly totalRequests: number;
  readonly issueCount: number;
}) {
  const requestParts = [pluralCount(totalRequests, 'request', 'requests')];
  if (issueCount > 0) requestParts.push(`${issueCount} failed/blocked`);

  const scriptSummary =
    scriptsSnap?.available === false
      ? `Unavailable on ${status.engine} engine`
      : `${queuedCount} queued / ${totalScripts} total`;

  return (
    <div className="ai-logic__engine-details" data-pyric-ui="ai-engine-status">
      <Fold
        header={<span className="ai-logic__details-title">Engine and backend status</span>}
        defaultOpen={false}
        className="ai-logic__details-fold"
        summaryClassName="ai-logic__details-toggle"
        bodyClassName="ai-logic__details-body"
      >
        <dl className="ai-logic__dl">
          <div className="ai-logic__dl-row">
            <dt>Engine</dt>
            <dd>{formatEngineLabel(status.engine)}</dd>
          </div>
          <div className="ai-logic__dl-row">
            <dt>Backend</dt>
            <dd>{formatBackendLabel(status)}</dd>
          </div>
          <div className="ai-logic__dl-row">
            <dt>Configured model</dt>
            <dd>{status.model ?? 'Passthrough (uses requested model)'}</dd>
          </div>
          <div className="ai-logic__dl-row">
            <dt>Upstream</dt>
            <dd>{status.upstream ?? 'In-process (no network I/O)'}</dd>
          </div>
          <div className="ai-logic__dl-row">
            <dt>API key</dt>
            <dd>{status.keyPresent ? 'Configured (server-side; value never exposed)' : 'Not configured'}</dd>
          </div>
          <div className="ai-logic__dl-row">
            <dt>Scripted queue</dt>
            <dd className="ai-logic__num">{scriptSummary}</dd>
          </div>
          <div className="ai-logic__dl-row">
            <dt>Recorded requests</dt>
            <dd className="ai-logic__num">{requestParts.join(' · ')}</dd>
          </div>
        </dl>
      </Fold>
    </div>
  );
}

export function AiLogicEmptyTab({
  subView,
  status,
  scriptsSnap,
  totalRequests,
  totalScripts,
  requestFilter,
  scriptFilter,
  searchQuery,
  hasActiveFilters,
  onResetFilters,
}: {
  readonly subView: AiLogicSubView;
  readonly status: AiLogicStatus | null;
  readonly scriptsSnap: AiScriptsSnapshot | null;
  readonly totalRequests: number;
  readonly totalScripts: number;
  readonly requestFilter: AiRequestOutcomeFilter;
  readonly scriptFilter: AiScriptStatusFilter;
  readonly searchQuery: string;
  readonly hasActiveFilters: boolean;
  readonly onResetFilters: () => void;
}) {
  if (subView === 'scripts') {
    if (scriptsSnap?.available === false) {
      return (
        <div className="ai-logic__empty-inline" data-pyric-ui="ai-scripts-unavailable">
          <EmptyState
            className="ai-logic__empty-state"
            title="Scripted queue is inactive"
            body={
              <>
                {scriptsSnap.unavailableReason ??
                  `The active ${status?.engine ?? 'remote'} engine answers model calls directly.`}
                {' '}Switch back to the default scripted engine to queue deterministic responses.
              </>
            }
          />
        </div>
      );
    }

    const filteredOut = totalScripts > 0 && hasActiveFilters;
    const trimmed = searchQuery.trim();
    const title = filteredOut
      ? scriptFilter === 'queued'
        ? 'No queued scripts match'
        : scriptFilter === 'consumed'
          ? 'No consumed scripts match'
          : 'No scripts match your search'
      : 'No scripted responses queued';
    const body = filteredOut ? (
      `${pluralCount(totalScripts, 'scripted entry', 'scripted entries')} hidden by the active ${trimmed ? 'filters' : `${scriptFilter} filter`}.`
    ) : (
      <>
        Queue deterministic responses via <code className="mono">pyric ai_logic script</code> or{' '}
        <code className="mono">script(ai, [...])</code> from{' '}
        <code className="mono">pyric/ai/scripting</code>. Without a queued match, the scripted
        engine answers with a deterministic placeholder response.
      </>
    );

    return (
      <div className="ai-logic__empty-inline" data-pyric-ui="ai-scripts-empty">
        <EmptyState className="ai-logic__empty-state" title={title} body={body} />
        {filteredOut ? (
          <button type="button" className="studio-button" onClick={onResetFilters}>
            Reset filters
          </button>
        ) : null}
      </div>
    );
  }

  const filteredOut = totalRequests > 0 && hasActiveFilters;
  const trimmed = searchQuery.trim();
  const title = filteredOut
    ? requestFilter === 'issues'
      ? 'No failed or blocked requests match'
      : 'No AI requests match your search'
    : 'No AI Logic requests recorded yet';
  const body = filteredOut ? (
    `${pluralCount(totalRequests, 'recorded request', 'recorded requests')} hidden by the active ${trimmed ? 'filters' : 'issues filter'}.`
  ) : (
    <>
      Call <code className="mono">generateContent()</code>,{' '}
      <code className="mono">generateContentStream()</code>, or{' '}
      <code className="mono">countTokens()</code> through <code className="mono">firebase/ai</code>{' '}
      to inspect model routing, responses, token usage, and App Check rejections here.
    </>
  );

  return (
    <div className="ai-logic__empty-inline" data-pyric-ui="ai-requests-empty">
      <EmptyState className="ai-logic__empty-state" title={title} body={body} />
      {filteredOut ? (
        <button type="button" className="studio-button" onClick={onResetFilters}>
          {requestFilter === 'issues' && trimmed.length === 0
            ? 'Show all requests'
            : trimmed.length > 0 && requestFilter === 'all'
              ? 'Clear search'
              : 'Reset filters'}
        </button>
      ) : null}
    </div>
  );
}

export function AiClearScriptsDialog({
  open,
  clearing,
  scriptCount,
  onOpenChange,
  onConfirm,
}: {
  readonly open: boolean;
  readonly clearing: boolean;
  readonly scriptCount: number;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!clearing) onOpenChange(next);
      }}
      title="Clear scripted response queue?"
      destructive
      confirmLabel={clearing ? 'Clearing...' : 'Clear scripts'}
      cancelLabel="Cancel"
      onConfirm={onConfirm}
      body={
        <div className="ai-logic__confirm-body">
          <p>
            Remove all queued and consumed entries from the local scripted answer engine. Already
            recorded requests remain visible; later calls fall back to the scripted engine&apos;s
            default placeholder until new responses are queued.
          </p>
          <p className="ai-logic__confirm-impact">
            This will clear <strong>{pluralCount(scriptCount, 'scripted entry', 'scripted entries')}</strong>.
          </p>
        </div>
      }
    />
  );
}
