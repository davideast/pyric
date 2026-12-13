/**
 * Expandable Cloud Messaging delivery row built on `@pyric/ui` Fold.
 * Shows routing timestamp, notification/data headline, route/handled/receipt
 * signals, and expands to reveal notification fields, data JSON, browser
 * acknowledgment timeline, and metadata copy actions.
 */
import { Fold } from '@pyric/ui/agents';
import { Badge, CopyButton, JsonView, useToast } from '@pyric/ui/primitives';
import type { DeliveryLogEntry } from './messaging-client.js';
import {
  deliveryHeadline,
  deliverySubline,
  formatIsoTimestamp,
  formatShortTime,
} from './messaging-model.js';

export interface MessagingDeliveryRowProps {
  readonly entry: DeliveryLogEntry;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function MessagingDeliveryRow({
  entry,
  open,
  onOpenChange,
}: MessagingDeliveryRowProps) {
  const { toast } = useToast();
  const iso = formatIsoTimestamp(entry.at);
  const headline = deliveryHeadline(entry.payload);
  const subline = deliverySubline(entry.payload);
  const notif = entry.payload.notification;
  const dataEntries = entry.payload.data ? Object.entries(entry.payload.data) : [];

  const handleCopyError = () => {
    toast({
      title: 'Could not copy to clipboard',
      body: 'Clipboard access was blocked by the browser. Select the text manually to copy.',
      kind: 'error',
    });
  };

  const footerItems: Array<{ readonly key: string; readonly text: string }> = [
    { key: 'id', text: entry.messageId },
    { key: 'recipient', text: entry.recipientId },
    { key: 'from', text: `from ${entry.payload.from}` },
    { key: 'route', text: entry.route },
    { key: 'receipt', text: entry.receipt },
    { key: 'ts', text: iso },
  ];

  const ackCounts = new Map<string, number>();

  const header = (
    <span className="messaging__row-header">
      <time className="messaging__time messaging__row-time" dateTime={iso} title={iso}>
        {formatShortTime(entry.at)}
      </time>
      <span className="messaging__row-main">
        <span className="messaging__headline">{headline}</span>
        <span className="messaging__subline" title={open ? undefined : subline}>
          {subline}
        </span>
      </span>
      <span className="messaging__row-signals">
        <Badge kind="route" className="messaging__badge">
          {entry.route}
        </Badge>
        {entry.receipt === 'received' ? (
          <Badge kind="received" className="messaging__badge">
            received
          </Badge>
        ) : null}
        {!entry.handled ? (
          <Badge kind="unhandled" className="messaging__badge">
            UNHANDLED
          </Badge>
        ) : null}
      </span>
    </span>
  );

  return (
    <article className="messaging__row" data-messaging-delivery={entry.messageId}>
      <Fold
        header={header}
        open={open}
        onOpenChange={onOpenChange}
        tone={entry.handled ? 'normal' : 'error'}
        className="messaging__fold"
        summaryClassName="messaging__row-toggle"
        bodyClassName="messaging__detail"
      >
        {notif ? (
          <div className="messaging__section" data-messaging-primary-detail="">
            <h3>Notification</h3>
            <dl className="messaging__dl">
              {notif.title !== undefined ? (
                <div className="messaging__dl-row">
                  <dt>Title</dt>
                  <dd>{notif.title}</dd>
                </div>
              ) : null}
              {notif.body !== undefined ? (
                <div className="messaging__dl-row">
                  <dt>Body</dt>
                  <dd>{notif.body}</dd>
                </div>
              ) : null}
              {notif.image !== undefined ? (
                <div className="messaging__dl-row">
                  <dt>Image</dt>
                  <dd>{notif.image}</dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}

        {dataEntries.length > 0 && entry.payload.data ? (
          <div className="messaging__section" data-messaging-primary-detail={notif ? undefined : ''}>
            <h3>Data payload</h3>
            <div className="messaging__json-wrap" aria-label="Message data payload">
              <JsonView value={entry.payload.data} defaultCollapsedDepth={1} />
            </div>
          </div>
        ) : null}

        {!notif && dataEntries.length === 0 ? (
          <div className="messaging__section" data-messaging-primary-detail="">
            <p className="messaging__empty-note">Empty payload (no notification or data fields).</p>
          </div>
        ) : null}

        {entry.acknowledgments.length > 0 ? (
          <div className="messaging__section">
            <h3>Acknowledgments ({entry.acknowledgments.length})</h3>
            <ol className="messaging__acks">
              {entry.acknowledgments.map((ack) => {
                const ackIso = formatIsoTimestamp(ack.at);
                const base = `${ack.at}:${ack.stage}:${ack.observerId}`;
                const seen = (ackCounts.get(base) ?? 0) + 1;
                ackCounts.set(base, seen);
                return (
                  <li key={`${base}#${seen}`} className="messaging__ack-item">
                    <time className="messaging__time" dateTime={ackIso} title={ackIso}>
                      {formatShortTime(ack.at)}
                    </time>
                    <code className="mono messaging__attr-token">{ack.stage}</code>
                    <span className="messaging__ack-observer">{ack.observerId}</span>
                  </li>
                );
              })}
            </ol>
          </div>
        ) : null}

        <footer className="messaging__meta-footer" aria-label="Delivery metadata">
          <div className="messaging__meta-line">
            {footerItems.map((item) => (
              <span key={item.key} className="messaging__meta-token">
                {item.text}
              </span>
            ))}
          </div>
          <div className="messaging__footer-actions">
            <CopyButton
              text={JSON.stringify(entry.payload, null, 2)}
              label="Copy payload"
              ariaLabel={`Copy payload for message ${entry.messageId}`}
              className="studio-button messaging__copy-btn messaging__reveal-action"
              onError={handleCopyError}
            />
            <CopyButton
              text={entry.messageId}
              label="Copy ID"
              ariaLabel={`Copy message ID ${entry.messageId}`}
              className="studio-button messaging__copy-btn messaging__reveal-action"
              onError={handleCopyError}
            />
          </div>
        </footer>
      </Fold>
    </article>
  );
}
