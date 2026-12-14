import { describe, expect, it } from 'bun:test';
import type { SandboxEvent } from 'pyric/sandbox';
import { toActivityRow } from '../home/activity.js';
import type { DeliveryLogEntry, RegisteredToken } from './messaging-client.js';
import {
  deliveryHeadline,
  deliverySubline,
  formatClearDeliveriesSummary,
  keyDeliveriesNewest,
  matchesDeliveryFilter,
  matchesDeliveryQuery,
  matchesTokenFilter,
  matchesTokenQuery,
  summarizePayloadPreview,
  summarizeTopics,
} from './messaging-model.js';

function makeDelivery(overrides: Partial<DeliveryLogEntry> = {}): DeliveryLogEntry {
  return {
    recipientId: 'sandbox-default',
    receipt: 'unconfirmed',
    acknowledgments: [],
    messageId: 'msg-1',
    route: 'foreground',
    handled: true,
    at: 1_700_000_000_000,
    payload: {
      from: '999999999999',
      messageId: 'msg-1',
      notification: { title: 'Order ready', body: 'Pickup at counter 3' },
      data: { orderId: 'ord-42' },
    },
    ...overrides,
  };
}

describe('messaging-model', () => {
  it('computes headline, subline, and preview for notification and data-only payloads', () => {
    const notifEntry = makeDelivery();
    expect(deliveryHeadline(notifEntry.payload)).toBe('Order ready');
    expect(deliverySubline(notifEntry.payload)).toBe('Pickup at counter 3');
    expect(summarizePayloadPreview(notifEntry.payload)).toBe('Order ready: Pickup at counter 3');

    const dataOnly = makeDelivery({
      payload: { from: '999999999999', messageId: 'msg-data', data: { step: 'sync', ok: '1' } },
    });
    expect(deliveryHeadline(dataOnly.payload)).toBe('Data message');
    expect(deliverySubline(dataOnly.payload)).toBe('step=sync, ok=1');
    expect(summarizePayloadPreview(dataOnly.payload)).toBe('step=sync, ok=1');
  });

  it('orders deliveries newest-first with collision-free keys', () => {
    const first = makeDelivery({ messageId: 'msg-1', at: 1000 });
    const second = makeDelivery({ messageId: 'msg-2', at: 2000 });
    const keyed = keyDeliveriesNewest([first, second, second]);
    expect(keyed.map((item) => item.entry.messageId)).toEqual(['msg-2', 'msg-2', 'msg-1']);
    expect(new Set(keyed.map((item) => item.key)).size).toBe(3);
  });

  it('filters deliveries by route, handled state, and free-text query', () => {
    const fg = makeDelivery({ route: 'foreground', handled: true });
    const bgUnhandled = makeDelivery({
      messageId: 'msg-bg',
      route: 'background',
      handled: false,
      acknowledgments: [{ observerId: 'sw-1', stage: 'received', at: 1500 }],
      receipt: 'received',
    });

    expect(matchesDeliveryFilter(fg, 'foreground')).toBe(true);
    expect(matchesDeliveryFilter(fg, 'background')).toBe(false);
    expect(matchesDeliveryFilter(bgUnhandled, 'background')).toBe(true);
    expect(matchesDeliveryFilter(bgUnhandled, 'unhandled')).toBe(true);
    expect(matchesDeliveryFilter(fg, 'unhandled')).toBe(false);

    expect(matchesDeliveryQuery(fg, 'ord-42')).toBe(true);
    expect(matchesDeliveryQuery(bgUnhandled, 'sw-1')).toBe(true);
    expect(matchesDeliveryQuery(bgUnhandled, 'unhandled')).toBe(true);
    expect(matchesDeliveryQuery(fg, 'missing-term')).toBe(false);
  });

  it('filters registered tokens and aggregates topic subscriber counts', () => {
    const tokens: RegisteredToken[] = [
      { token: 'tok-active-1', state: 'active', topics: ['alerts', 'news'] },
      { token: 'tok-active-2', state: 'active', topics: ['news'] },
      { token: 'tok-dead-1', state: 'unregistered', topics: [] },
    ];
    expect(matchesTokenFilter(tokens[0]!, 'active')).toBe(true);
    expect(matchesTokenFilter(tokens[2]!, 'unregistered')).toBe(true);
    expect(matchesTokenQuery(tokens[0]!, 'alerts')).toBe(true);
    expect(matchesTokenQuery(tokens[2]!, 'unregistered')).toBe(true);
    expect(matchesTokenQuery(tokens[2]!, 'news')).toBe(false);

    expect(summarizeTopics(tokens)).toEqual([
      { topic: 'alerts', tokenCount: 1 },
      { topic: 'news', tokenCount: 2 },
    ]);
  });

  it('routes Home messaging activity rows to the dedicated messaging Studio tab', () => {
    const ev: SandboxEvent = {
      kind: 'service_mutation',
      id: 'ev-msg-1',
      at: 1000,
      service: 'messaging',
      op: 'message_delivered',
      auth: null,
    };
    const row = toActivityRow(ev);
    expect(row?.target).toEqual({ tab: 'messaging' });
  });

  it('formats clear-deliveries toast summaries', () => {
    expect(formatClearDeliveriesSummary(1)).toContain('Cleared 1 delivery');
    expect(formatClearDeliveriesSummary(4)).toContain('Cleared 4 deliveries');
    expect(formatClearDeliveriesSummary(0)).toContain('No deliveries');
  });
});
