/**
 * Expandable recorded AI Logic request row following Crashlytics content hierarchy:
 *   Row (collapsed) : time -> method + model + preview -> issue/routing signals
 *   Opened detail   : response/error/block primary content -> routing & usage
 *                     tables -> quiet one-line metadata footer + Copy actions.
 */
import { Fold } from '@pyric/ui/agents';
import { Badge, CopyButton, useToast } from '@pyric/ui/primitives';
import {
  formatDuration,
  formatEngineLabel,
  formatIsoTimestamp,
  formatRequestPreview,
  formatShortTime,
  isModelSubstituted,
  type AiRecordedRequest,
} from './ai-logic-model.js';

export interface AiRequestRowProps {
  readonly request: AiRecordedRequest;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function AiRequestRow({ request, open, onOpenChange }: AiRequestRowProps) {
  const { toast } = useToast();
  const iso = formatIsoTimestamp(request.startedAt);
  const substituted = isModelSubstituted(request);
  const preview = formatRequestPreview(request);
  const durationLabel = formatDuration(request.durationMs);
  const firstChunkLabel = formatDuration(request.firstChunkMs);

  const handleCopyError = () => {
    toast({
      title: 'Could not copy to clipboard',
      body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
      kind: 'error',
    });
  };

  const routingRows: Array<{ readonly label: string; readonly value: string }> = [
    { label: 'Requested model', value: request.requestedModel },
  ];
  if (request.routedModel) {
    routingRows.push({
      label: 'Routed model',
      value: request.mappingReason
        ? `${request.routedModel} (${request.mappingReason})`
        : request.routedModel,
    });
  }
  if (request.reportedModel) {
    routingRows.push({ label: 'Reported model', value: request.reportedModel });
  }
  routingRows.push({ label: 'Engine', value: formatEngineLabel(request.engine) });
  if (request.endpoint) {
    routingRows.push({ label: 'Endpoint', value: request.endpoint });
  }
  if (request.finishReason) {
    routingRows.push({ label: 'Finish reason', value: request.finishReason });
  }
  if (request.contentCount !== undefined) {
    routingRows.push({ label: 'Content turns', value: String(request.contentCount) });
  }
  if (request.chunkCount !== undefined) {
    routingRows.push({ label: 'Stream chunks', value: String(request.chunkCount) });
  }

  const usageRows: Array<{ readonly label: string; readonly value: string }> = [];
  if (request.inputTokens !== undefined) {
    usageRows.push({ label: 'Input tokens', value: String(request.inputTokens) });
  }
  if (request.outputTokens !== undefined) {
    usageRows.push({ label: 'Output tokens', value: String(request.outputTokens) });
  }
  if (request.totalTokens !== undefined) {
    usageRows.push({ label: 'Total tokens', value: String(request.totalTokens) });
  }
  if (request.usageSource && request.usageSource !== 'unknown') {
    usageRows.push({ label: 'Usage source', value: request.usageSource });
  }
  if (durationLabel) {
    usageRows.push({ label: 'Duration', value: durationLabel });
  }
  if (firstChunkLabel) {
    usageRows.push({ label: 'First chunk', value: firstChunkLabel });
  }

  const footerItems: Array<{ readonly key: string; readonly text: string }> = [
    { key: 'id', text: request.id },
    { key: 'ts', text: iso },
  ];
  if (request.responseId) footerItems.push({ key: 'resp', text: `resp ${request.responseId}` });
  if (request.authUid) footerItems.push({ key: 'uid', text: `user ${request.authUid}` });

  const copyPayload =
    request.status === 'failed'
      ? `${request.method} ${request.requestedModel}: ${preview}`
      : request.responseText ?? `${request.method} ${request.requestedModel}: ${preview}`;

  const header = (
    <span className="ai-logic__row-header">
      <time className="ai-logic__time ai-logic__row-time" dateTime={iso} title={iso}>
        {formatShortTime(request.startedAt)}
      </time>
      <span className="ai-logic__row-main">
        <span className="ai-logic__method">{request.method}</span>
        <span className="ai-logic__model">
          {substituted ? `${request.requestedModel} -> ${request.routedModel}` : request.requestedModel}
        </span>
        <span className="ai-logic__preview" title={open ? undefined : preview}>
          {preview}
        </span>
      </span>
      <span className="ai-logic__row-signals">
        {substituted ? (
          <Badge kind="substituted" className="ai-logic__badge">
            substituted
          </Badge>
        ) : null}
        {request.status === 'pending' ? (
          <Badge kind="pending" className="ai-logic__badge">
            pending
          </Badge>
        ) : null}
        {request.status === 'cancelled' ? (
          <Badge kind="cancelled" className="ai-logic__badge">
            cancelled
          </Badge>
        ) : null}
        {request.status === 'blocked' ? (
          <Badge kind="blocked" className="ai-logic__badge">
            BLOCKED
          </Badge>
        ) : null}
        {request.status === 'failed' ? (
          <Badge kind="failed" className="ai-logic__badge">
            FAILED
          </Badge>
        ) : null}
      </span>
    </span>
  );

  return (
    <article className="ai-logic__row" data-ai-request={request.id}>
      <Fold
        header={header}
        open={open}
        onOpenChange={onOpenChange}
        tone={request.status === 'failed' ? 'error' : 'normal'}
        className="ai-logic__fold"
        summaryClassName="ai-logic__row-toggle"
        bodyClassName="ai-logic__detail"
      >
        <div className="ai-logic__section" data-ai-primary-detail="">
          {request.status === 'failed' ? (
            <div className="ai-logic__error-box">
              <p className="ai-logic__error-summary">{preview}</p>
              {request.errorHint ? (
                <p className="ai-logic__error-hint">{request.errorHint}</p>
              ) : null}
            </div>
          ) : request.status === 'blocked' ? (
            <div className="ai-logic__block-box">
              <p className="ai-logic__block-summary">{preview}</p>
            </div>
          ) : request.responseText ? (
            <div className="ai-logic__code-wrap">
              <pre className="ai-logic__code">
                {request.responseText}
                {request.responseTruncated ? '\n... (truncated at 16 KiB)' : ''}
              </pre>
              <div className="ai-logic__code-actions">
                <CopyButton
                  text={request.responseText}
                  label="Copy response"
                  ariaLabel="Copy response text"
                  className="studio-button ai-logic__copy-btn ai-logic__reveal-action"
                  onError={handleCopyError}
                />
              </div>
            </div>
          ) : (
            <p className="ai-logic__empty-note">
              {request.method === 'countTokens'
                ? `Counted ${request.totalTokens ?? 0} tokens.`
                : 'No response text captured for this call.'}
            </p>
          )}
        </div>

        <div className="ai-logic__section">
          <h3>Routing and model</h3>
          <dl className="ai-logic__dl">
            {routingRows.map((row) => (
              <div key={row.label} className="ai-logic__dl-row">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        </div>

        {usageRows.length > 0 ? (
          <div className="ai-logic__section">
            <h3>Usage and timing</h3>
            <dl className="ai-logic__dl">
              {usageRows.map((row) => (
                <div key={row.label} className="ai-logic__dl-row">
                  <dt>{row.label}</dt>
                  <dd className="ai-logic__num">{row.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : null}

        <footer className="ai-logic__meta-footer" aria-label="Request metadata">
          <div className="ai-logic__meta-line">
            {footerItems.map((item) => (
              <span key={item.key} className="ai-logic__meta-token">
                {item.text}
              </span>
            ))}
          </div>
          <CopyButton
            text={copyPayload}
            label="Copy summary"
            ariaLabel="Copy request summary"
            className="studio-button ai-logic__copy-btn ai-logic__reveal-action"
            onError={handleCopyError}
          />
        </footer>
      </Fold>
    </article>
  );
}
