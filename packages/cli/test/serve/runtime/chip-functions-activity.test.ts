import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'bun:test';
import type { SandboxEvent } from 'pyric/sandbox';
import { createSdkActivityJournal, createSdkRateMonitor } from 'pyric/sandbox/internal';
import { mountPyricRuntimeChip } from '../../../src/serve/runtime/chip.js';
import {
  chipRequestFromEvent,
  createTrafficFeed,
} from '../../../src/serve/runtime/chip-traffic.js';
import type { PyricRuntimeManifest } from '../../../src/serve/runtime/manifest.js';
import { serviceLabel, sourceLabel } from '../../../src/serve/runtime/service-presentation.js';
import { createPyricRuntimeStatus } from '../../../src/serve/runtime/status.js';

const manifest: PyricRuntimeManifest = {
  studioUrl: '/__pyric/ui/studio',
  worker: {
    url: '/__pyric/sdk/worker.js',
    name: 'pyric-shared-worker',
    servedEpoch: 'cccccccccccccccc',
  },
};

function functionsEvent(
  op: 'trigger_discovered' | 'handler_fired' | 'execution_finished',
  overrides: {
    id?: string;
    at?: number;
    path?: string;
    detail?: Record<string, unknown>;
  } = {},
): SandboxEvent {
  return {
    kind: 'service_mutation',
    id: overrides.id ?? `fn-${op}-1`,
    at: overrides.at ?? 1_700_000_000_000,
    service: 'functions',
    op,
    path: overrides.path,
    auth: null,
    detail: overrides.detail,
  } as unknown as SandboxEvent;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('Cloud Functions runtime chip label and activity wiring', () => {
  it('labels functions as Cloud Functions in serviceLabel and sourceLabel', () => {
    expect(serviceLabel('functions')).toBe('Cloud Functions');
    expect(sourceLabel('functions', '/orders/1', false)).toBe('Cloud Functions');
  });

  it('projects fulfilled, rejected, and timed-out execution_finished events into Traffic rows', () => {
    const fulfilled = chipRequestFromEvent(
      functionsEvent('execution_finished', {
        id: 'fn-ok',
        at: 1000,
        path: '/orders/o1',
        detail: { trigger: 'onOrderCreated', status: 'fulfilled', durationMs: 12 },
      }),
    );
    expect(fulfilled).toEqual({
      id: 'fn-ok',
      at: 1000,
      service: 'functions',
      method: 'onOrderCreated',
      path: '/orders/o1',
      verdict: 'ok',
      identity: null,
      auth: null,
    });

    const rejected = chipRequestFromEvent(
      functionsEvent('execution_finished', {
        id: 'fn-err',
        at: 2000,
        path: '/api/charge',
        detail: {
          function: 'api',
          status: 'rejected',
          error: 'POST /api/charge responded 500',
        },
      }),
    );
    expect(rejected).toEqual({
      id: 'fn-err',
      at: 2000,
      service: 'functions',
      method: 'api',
      path: '/api/charge',
      label: 'POST /api/charge responded 500',
      verdict: 'error',
      identity: null,
      auth: null,
    });

    const timedOut = chipRequestFromEvent(
      functionsEvent('execution_finished', {
        id: 'fn-timeout',
        at: 3000,
        path: '/jobs/nightly',
        detail: { trigger: 'nightlySync', status: 'timeout' },
      }),
    );
    expect(timedOut).toEqual({
      id: 'fn-timeout',
      at: 3000,
      service: 'functions',
      method: 'nightlySync',
      path: '/jobs/nightly',
      label: 'Function execution timed out',
      verdict: 'error',
      identity: null,
      auth: null,
    });
  });

  it('ignores trigger_discovered and handler_fired events so runs do not duplicate in Traffic', () => {
    expect(
      chipRequestFromEvent(
        functionsEvent('trigger_discovered', {
          path: '/orders/{orderId}',
          detail: { trigger: 'onOrderCreated', instance: 'default' },
        }),
      ),
    ).toBeNull();
    expect(
      chipRequestFromEvent(
        functionsEvent('handler_fired', {
          path: '/orders/o1',
          detail: { trigger: 'onOrderCreated', params: { orderId: 'o1' } },
        }),
      ),
    ).toBeNull();
  });

  it('tracks recent failures in TrafficFeed and runtime status for failed Cloud Function runs', () => {
    let deliver: (events: readonly SandboxEvent[]) => void = () => {};
    const feed = createTrafficFeed({
      subscribeEvents(callback) {
        deliver = callback;
        return () => {};
      },
    });
    cleanups.push(() => feed.dispose());

    const status = createPyricRuntimeStatus(manifest);
    const now = Date.now();
    const okRun = functionsEvent('execution_finished', {
      id: 'fn-ok-feed',
      at: now - 500,
      path: '/items/1',
      detail: { trigger: 'onItemWrite', status: 'fulfilled' },
    });
    const failedRun = functionsEvent('execution_finished', {
      id: 'fn-fail-feed',
      at: now - 200,
      path: '/items/2',
      detail: { trigger: 'onItemWrite', status: 'rejected', error: 'handler threw' },
    });
    const timeoutRun = functionsEvent('execution_finished', {
      id: 'fn-timeout-feed',
      at: now - 100,
      path: '/items/3',
      detail: { trigger: 'slowJob', status: 'timeout' },
    });

    deliver([okRun]);
    status.recordSandboxEvents([okRun]);
    expect(feed.failedRecently(now)).toBe(false);
    expect(status.getSnapshot().errors).toEqual([]);

    deliver([failedRun, timeoutRun]);
    status.recordSandboxEvents([failedRun, timeoutRun]);
    expect(feed.failedRecently(now)).toBe(true);
    expect(feed.requests().map((row) => [row.id, row.verdict])).toEqual([
      ['fn-ok-feed', 'ok'],
      ['fn-fail-feed', 'error'],
      ['fn-timeout-feed', 'error'],
    ]);
    expect(status.getSnapshot().errors).toEqual([
      {
        id: 'fn-fail-feed',
        source: 'sandbox',
        at: now - 200,
        service: 'functions',
        method: 'onItemWrite',
        path: '/items/2',
        code: 'FUNCTIONS_ERROR',
        message: 'handler threw',
      },
      {
        id: 'fn-timeout-feed',
        source: 'sandbox',
        at: now - 100,
        service: 'functions',
        method: 'slowJob',
        path: '/items/3',
        code: 'FUNCTIONS_TIMEOUT',
        message: 'Cloud Function slowJob timed out',
      },
    ]);
  });

  it('filters Traffic by Cloud Functions and opens the Functions Studio tab from row detail', () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
    const runtime = createPyricRuntimeStatus(manifest);
    const journal = createSdkActivityJournal();
    const rates = createSdkRateMonitor(journal);
    let deliver: (events: readonly SandboxEvent[], batch?: { history: boolean; pageId?: string }) => void = () => {};

    const chip = mountPyricRuntimeChip({
      rates,
      runtime,
      document: dom.window.document,
      initiallyOpen: true,
      getLens: () => undefined,
      setLens: () => {},
      subscribeLens: () => () => {},
      identity: {
        subscribeAuth: () => () => {},
        getCurrentUser: () => null,
      },
      sandboxEvents: (callback) => {
        deliver = callback;
        return () => {};
      },
    });
    cleanups.push(() => {
      chip.dispose();
      rates.dispose();
      journal.dispose();
      dom.window.close();
    });

    const root = chip.element.shadowRoot!;
    root.querySelector<HTMLButtonElement>('[data-chip-tab="traffic"]')!.click();

    const serviceSelect = root.querySelector<HTMLSelectElement>('[data-request-service]')!;
    const optionTexts = [...serviceSelect.options].map((option) => [option.value, option.textContent]);
    expect(optionTexts).toContainEqual(['functions', 'Cloud Functions']);

    const now = Date.now();
    deliver([
      {
        kind: 'request',
        id: 'fs-1',
        at: now - 300,
        evalMs: 1,
        method: 'get',
        path: 'items/a',
        auth: null,
        result: 'allow',
        reasons: [],
      } as unknown as SandboxEvent,
      functionsEvent('execution_finished', {
        id: 'fn-detail-1',
        at: now - 100,
        path: '/orders/order-42',
        detail: { trigger: 'onOrderCreated', status: 'rejected', error: 'charge declined' },
      }),
    ]);

    serviceSelect.value = 'functions';
    serviceSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));

    const rows = [...root.querySelectorAll<HTMLButtonElement>('[data-request-row]')];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dataset.trafficRowCall).toBe('functions.onOrderCreated');

    rows[0]!.click();
    const detail = root.querySelector<HTMLElement>('[data-traffic-detail]')!;
    expect(detail.textContent).toContain('Cloud Functions');
    expect(detail.textContent).toContain('onOrderCreated');
    expect(detail.textContent).toContain('/orders/order-42');
    expect(detail.textContent).toContain('charge declined');

    const studioLink = root.querySelector<HTMLAnchorElement>('.bar a.btn')!;
    expect(studioLink.getAttribute('href')).toBe('/__pyric/ui/functions/');
  });
});
