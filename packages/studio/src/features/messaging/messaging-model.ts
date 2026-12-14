/**
 * Pure formatting, filtering, keying, and topic/delivery summary helpers for
 * the Pyric Studio Cloud Messaging surface.
 */
import { defaultFormatTime } from '@pyric/ui/traffic';
import type {
  DeliveredPayload,
  DeliveryLogEntry,
  RegisteredToken,
} from './messaging-client.js';

export const VIRTUALIZE_THRESHOLD = 50;
/** Show filter pills and search only when the active list is long enough to need them. */
export const FILTER_BAR_THRESHOLD = 8;

export type MessagingSubView = 'deliveries' | 'tokens';
export type MessagingDeliveryFilter = 'all' | 'foreground' | 'background' | 'unhandled';
export type MessagingTokenFilter = 'all' | 'active' | 'unregistered' | 'unknown';

export interface MessagingTopicSummary {
  readonly topic: string;
  readonly tokenCount: number;
}

export function formatShortTime(ms: number): string {
  if (!Number.isFinite(ms)) return '--:--:--';
  return defaultFormatTime(ms);
}

export function formatIsoTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms);
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

export function pluralCount(count: number, singular: string, plural: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${plural}`;
}

/** Stable identifier for a delivery entry used for expansion and cursor clearing. */
export function deliverySignature(entry: DeliveryLogEntry): string {
  return `${entry.messageId}\0${entry.recipientId}\0${entry.at}\0${entry.route}`;
}

/** Order deliveries newest-first with collision-free React keys. */
export function keyDeliveriesNewest(
  entries: readonly DeliveryLogEntry[],
): Array<{ readonly key: string; readonly entry: DeliveryLogEntry }> {
  const reversed = [...entries].reverse();
  const seen = new Map<string, number>();
  return reversed.map((entry) => {
    const base = deliverySignature(entry);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: `${base}#${count}`, entry };
  });
}

/** Concise one-line preview shown in a collapsed delivery row. */
export function summarizePayloadPreview(payload: DeliveredPayload): string {
  const title = payload.notification?.title?.trim();
  const body = payload.notification?.body?.trim();
  if (title && body) return `${title}: ${body}`;
  if (title) return title;
  if (body) return body;
  const dataEntries = payload.data ? Object.entries(payload.data) : [];
  if (dataEntries.length > 0) {
    return dataEntries
      .slice(0, 3)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
  }
  return payload.messageId;
}

/** Primary title shown before the preview in a collapsed delivery row. */
export function deliveryHeadline(payload: DeliveredPayload): string {
  if (payload.notification?.title?.trim()) return payload.notification.title.trim();
  if (payload.notification?.body?.trim()) return 'Notification';
  if (payload.data && Object.keys(payload.data).length > 0) return 'Data message';
  return payload.messageId;
}

/** Secondary snippet shown beside the headline in a collapsed delivery row. */
export function deliverySubline(payload: DeliveredPayload): string {
  if (payload.notification?.title?.trim()) {
    if (payload.notification.body?.trim()) return payload.notification.body.trim();
    const dataEntries = payload.data ? Object.entries(payload.data) : [];
    if (dataEntries.length > 0) {
      return dataEntries
        .slice(0, 3)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
    }
    return payload.messageId;
  }
  if (payload.notification?.body?.trim()) return payload.notification.body.trim();
  const dataEntries = payload.data ? Object.entries(payload.data) : [];
  if (dataEntries.length > 0) {
    return dataEntries
      .slice(0, 3)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
  }
  return `from ${payload.from}`;
}

export function matchesDeliveryFilter(
  entry: DeliveryLogEntry,
  filter: MessagingDeliveryFilter,
): boolean {
  switch (filter) {
    case 'foreground':
      return entry.route === 'foreground';
    case 'background':
      return entry.route === 'background';
    case 'unhandled':
      return !entry.handled;
    case 'all':
      return true;
  }
}

export function matchesDeliveryQuery(entry: DeliveryLogEntry, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (entry.messageId.toLowerCase().includes(needle)) return true;
  if (entry.recipientId.toLowerCase().includes(needle)) return true;
  if (entry.route.toLowerCase().includes(needle)) return true;
  if (entry.receipt.toLowerCase().includes(needle)) return true;
  if (!entry.handled && 'unhandled'.includes(needle)) return true;
  if (entry.handled && 'handled'.includes(needle)) return true;
  if (entry.payload.from.toLowerCase().includes(needle)) return true;
  if (entry.payload.notification?.title?.toLowerCase().includes(needle)) return true;
  if (entry.payload.notification?.body?.toLowerCase().includes(needle)) return true;
  if (entry.payload.data) {
    for (const [k, v] of Object.entries(entry.payload.data)) {
      if (k.toLowerCase().includes(needle) || v.toLowerCase().includes(needle)) return true;
    }
  }
  for (const ack of entry.acknowledgments) {
    if (ack.stage.toLowerCase().includes(needle) || ack.observerId.toLowerCase().includes(needle)) {
      return true;
    }
  }
  return false;
}

export function matchesTokenFilter(
  token: RegisteredToken,
  filter: MessagingTokenFilter,
): boolean {
  if (filter === 'all') return true;
  return token.state === filter;
}

export function matchesTokenQuery(token: RegisteredToken, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (token.token.toLowerCase().includes(needle)) return true;
  if (token.state.toLowerCase().includes(needle)) return true;
  return token.topics.some((topic) => topic.toLowerCase().includes(needle));
}

export function summarizeTopics(tokens: readonly RegisteredToken[]): MessagingTopicSummary[] {
  const counts = new Map<string, number>();
  for (const entry of tokens) {
    for (const topic of entry.topics) {
      counts.set(topic, (counts.get(topic) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([topic, tokenCount]) => ({ topic, tokenCount }));
}

export function formatClearDeliveriesSummary(clearedCount: number): string {
  if (clearedCount === 0) {
    return 'No deliveries were present to clear.';
  }
  return `Cleared ${pluralCount(clearedCount, 'delivery', 'deliveries')} from the view. New deliveries will appear automatically.`;
}
