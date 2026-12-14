/**
 * Expandable App Check minted-token metadata row built on `@pyric/ui` Fold.
 * Displays strictly metadata-only claims (`jti`, `appId`, `projectId`, `iat`,
 * `exp`, `issuedBy`, `limitedUse`) and never exposes raw signed JWTs.
 */
import { Fold } from '@pyric/ui/agents';
import { Badge, CopyButton, useToast } from '@pyric/ui/primitives';
import type { AppCheckTokenMetadata } from './app-check-client.js';
import {
  formatAppShortLabel,
  formatEpochSecondsIso,
  formatEpochSecondsShort,
  formatTtlDuration,
} from './app-check-model.js';

export interface AppCheckTokenRowProps {
  readonly token: AppCheckTokenMetadata;
  readonly consumed: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function AppCheckTokenRow({
  token,
  consumed,
  open,
  onOpenChange,
}: AppCheckTokenRowProps) {
  const { toast } = useToast();
  const issuedIso = formatEpochSecondsIso(token.iat);
  const expiresIso = formatEpochSecondsIso(token.exp);
  const ttl = formatTtlDuration(token.iat, token.exp);

  const handleCopyError = () => {
    toast({
      title: 'Could not copy to clipboard',
      body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
      kind: 'error',
    });
  };

  const statusLabel = token.expired
    ? consumed
      ? 'Expired, consumed'
      : 'Expired'
    : consumed
      ? 'Active, consumed'
      : 'Active';

  const header = (
    <span className="app-check__row-header">
      <time
        className="app-check__time app-check__row-time"
        dateTime={issuedIso}
        title={`Issued ${issuedIso}`}
      >
        {formatEpochSecondsShort(token.iat)}
      </time>
      <span className="app-check__row-main">
        <span className="app-check__jti" title={open ? undefined : token.jti}>
          {token.jti}
        </span>
        <span className="app-check__app-label" title={token.appId}>
          {formatAppShortLabel(token.appId)}
        </span>
      </span>
      <span className="app-check__row-signals">
        {token.limitedUse ? (
          <Badge kind="limited" className="app-check__badge">
            limited-use
          </Badge>
        ) : null}
        {consumed ? (
          <Badge kind="consumed" className="app-check__badge">
            consumed
          </Badge>
        ) : null}
        {token.expired ? (
          <Badge kind="expired" className="app-check__badge">
            expired
          </Badge>
        ) : null}
      </span>
    </span>
  );

  return (
    <article className="app-check__row" data-app-check-token={token.jti}>
      <Fold
        header={header}
        open={open}
        onOpenChange={onOpenChange}
        tone={token.expired ? 'error' : 'normal'}
        className="app-check__fold"
        summaryClassName="app-check__row-toggle"
        bodyClassName="app-check__detail"
      >
        <div className="app-check__section" data-app-check-primary-detail="">
          <dl className="app-check__dl">
            <div className="app-check__dl-row">
              <dt>Token ID (jti)</dt>
              <dd>{token.jti}</dd>
            </div>
            <div className="app-check__dl-row">
              <dt>Status</dt>
              <dd>{statusLabel}</dd>
            </div>
            <div className="app-check__dl-row">
              <dt>App ID</dt>
              <dd>{token.appId || '(unset)'}</dd>
            </div>
            <div className="app-check__dl-row">
              <dt>Project ID</dt>
              <dd>{token.projectId || '(unset)'}</dd>
            </div>
            <div className="app-check__dl-row">
              <dt>Issued by</dt>
              <dd>{token.issuedBy}</dd>
            </div>
            <div className="app-check__dl-row">
              <dt>Token type</dt>
              <dd>{token.limitedUse ? 'Limited-use (single consumption)' : 'Standard'}</dd>
            </div>
            <div className="app-check__dl-row">
              <dt>Issued at</dt>
              <dd className="app-check__num">{issuedIso}</dd>
            </div>
            <div className="app-check__dl-row">
              <dt>Expires at</dt>
              <dd className="app-check__num">
                {expiresIso} ({ttl} TTL)
              </dd>
            </div>
          </dl>
        </div>

        <footer className="app-check__meta-footer" aria-label="Token metadata actions">
          <div className="app-check__meta-line">
            <span className="app-check__meta-token">metadata only - raw JWT never stored</span>
            <span className="app-check__meta-token">issuer {token.issuedBy}</span>
            <span className="app-check__meta-token">ttl {ttl}</span>
          </div>
          <CopyButton
            text={token.jti}
            label="Copy jti"
            ariaLabel={`Copy token ID ${token.jti}`}
            className="studio-button app-check__copy-btn app-check__reveal-action"
            onError={handleCopyError}
          />
        </footer>
      </Fold>
    </article>
  );
}
