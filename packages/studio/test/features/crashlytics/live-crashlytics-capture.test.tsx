/**
 * Studio tests for opt-in live-mode local Crashlytics capture (`CrashlyticsSurface`):
 * - Default live mode renders `LiveServiceUnavailable` (`Live mode · Zero egress`).
 * - Pass-through overrides capture and renders `LiveServiceUnavailable` (`Live mode · Pass-through`).
 * - Opt-in `telemetry: 'capture'` fetches `/__pyric/live/crashlytics` and renders
 *   live observed reports, logs, breadcrumbs, and attributes read-only (hiding sandbox
 *   mutating buttons while preserving JSON export).
 */
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost/__pyric/ui/crashlytics',
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.Event = dom.window.Event;
g.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;

import '../../reset-shell-singletons-preload.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, waitFor } from '@testing-library/react';
import { CrashlyticsSurface } from '../../../src/features/crashlytics/CrashlyticsSurface.js';
import { EnvironmentProvider } from '../../../src/shell/environment.js';
import { resetLiveStatusPollerForTesting } from '../../../src/shell/live-status.js';
import { resetServeInitForTests } from '../../../src/shell/serve-init.js';

const originalFetch = globalThis.fetch;

function requestPath(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.pathname + input.search;
  return input.url;
}

function installLiveMockFetch(options: {
  telemetry?: 'noop' | 'capture' | 'refuse';
  passThrough?: string[];
  detail?: Record<string, unknown> | null;
  apps?: Array<Record<string, unknown>>;
}) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = requestPath(input);
    if (path.startsWith('/__pyric/health')) {
      return new Response(
        JSON.stringify({
          ok: true,
          live: {
            projectId: 'live-proj',
            configProjectId: 'live-proj',
            configSource: '.firebaserc',
            appProjectIds: ['live-proj'],
            billed: { reads: 0, writes: 0, deliveries: 0 },
            ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}),
            ...(options.passThrough ? { passThrough: options.passThrough } : {}),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (path.startsWith('/__pyric/init.json')) {
      return new Response(
        JSON.stringify({ hosted: true, projectKey: '/tmp/live-proj' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (path.startsWith('/__pyric/live/crashlytics')) {
      return new Response(
        JSON.stringify({
          captured: options.telemetry === 'capture',
          apps: options.apps ?? [],
          detail: options.detail ?? null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('null', { status: 404 });
  }) as typeof fetch;
}

afterEach(() => {
  cleanup();
  resetLiveStatusPollerForTesting();
  resetServeInitForTests();
  globalThis.fetch = originalFetch;
});

describe('Studio CrashlyticsSurface live-mode capture', () => {
  it('renders LiveServiceUnavailable by default when telemetry is noop', async () => {
    installLiveMockFetch({ telemetry: 'noop' });
    const view = render(
      <EnvironmentProvider>
        <CrashlyticsSurface />
      </EnvironmentProvider>,
    );

    await waitFor(() =>
      expect(
        view.container.querySelector('[data-pyric-ui="live-service-unavailable"]')?.textContent,
      ).toContain('Live mode · Zero egress'),
    );
    expect(view.container.textContent).toContain('--telemetry=capture');
  });

  it('respects passThrough over telemetry: capture and renders LiveServiceUnavailable', async () => {
    installLiveMockFetch({
      telemetry: 'capture',
      passThrough: ['firebase/crashlytics'],
    });
    const view = render(
      <EnvironmentProvider>
        <CrashlyticsSurface />
      </EnvironmentProvider>,
    );

    await waitFor(() =>
      expect(
        view.container.querySelector('[data-pyric-ui="live-service-unavailable"]')?.textContent,
      ).toContain('Live mode · Pass-through'),
    );
  });

  it('renders captured reports and logs read-only when live telemetry capture is enabled', async () => {
    installLiveMockFetch({
      telemetry: 'capture',
      apps: [
        {
          appId: '1:900:web:app',
          totalReportCount: 1,
          fatalCount: 1,
          totalUnsentCount: 0,
          totalLogCount: 1,
          collectionEnabled: true,
          lastEventAtMs: 1_700_000_001_000,
        },
      ],
      detail: {
        appId: '1:900:web:app',
        collectionEnabled: true,
        userId: null,
        customKeys: { env: 'live-local' },
        appVersion: '3.1.0',
        region: 'us-central1',
        didCrashOnPreviousExecution: false,
        reports: [
          {
            reportId: 'r-live-1',
            appId: '1:900:web:app',
            name: 'TypeError',
            message: 'Cannot read live telemetry field',
            stack: 'TypeError: Cannot read live telemetry field\n  at render (/src/app.tsx:10:5)',
            code: null,
            cause: null,
            fatal: true,
            attributes: { env: 'live-local' },
            customKeys: { env: 'live-local' },
            userId: null,
            breadcrumbs: [{ timestampMs: 1_700_000_000_500, message: 'nav:/checkout' }],
            timestampMs: 1_700_000_001_000,
            appVersion: '3.1.0',
            region: 'us-central1',
            sdkPlatform: 'web',
            flushed: true,
          },
        ],
        unsentReports: [],
        logs: [
          {
            timestampMs: 1_700_000_000_500,
            message: 'nav:/checkout',
            attributes: { env: 'live-local' },
          },
        ],
        totalReportCount: 1,
        totalUnsentCount: 0,
        totalLogCount: 1,
        matchedReportCount: 1,
        matchedUnsentCount: 0,
        matchedLogCount: 1,
        reportsCap: 256,
        logsCap: 256,
        maxRetentionCap: 2048,
        evictedReports: 0,
        evictedUnsentReports: 0,
        evictedLogs: 0,
      },
    });

    const view = render(
      <EnvironmentProvider>
        <CrashlyticsSurface />
      </EnvironmentProvider>,
    );

    await waitFor(() =>
      expect(
        view.container.querySelector('[data-pyric-ui="crashlytics-live-capture"]'),
      ).not.toBeNull(),
    );

    expect(view.container.textContent).toContain('Cannot read live telemetry field');
    expect(view.container.textContent).toContain('zero Google egress');
    // Read-only live mode hides sandbox mutation buttons while preserving Export JSON.
    expect(view.container.querySelector('[data-crashlytics-control="export-json"]')).not.toBeNull();
    expect(view.container.querySelector('[data-crashlytics-control="retention-cap"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Clear…');
  });
});
