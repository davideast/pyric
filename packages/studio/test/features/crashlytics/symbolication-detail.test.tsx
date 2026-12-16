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
g.File = dom.window.File;
g.IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { encodeVlqSegment } from 'pyric/crashlytics/internal';
import { ToastProvider } from '@pyric/ui/primitives';
import type { CrashlyticsReport } from '../../../src/features/crashlytics/crashlytics-client.js';
import { CrashlyticsReportRow } from '../../../src/features/crashlytics/CrashlyticsReportRow.js';

afterEach(() => {
  cleanup();
});

function makeReport(overrides: Partial<CrashlyticsReport> = {}): CrashlyticsReport {
  return {
    reportId: 'crash-sym-1',
    appId: '1:100:web:studio-sym',
    name: 'TypeError',
    message: 'Cannot read property of undefined',
    stack: 'TypeError: Cannot read property of undefined\n    at t (dist/main.js:1:11)',
    code: null,
    cause: null,
    fatal: true,
    attributes: {},
    customKeys: {},
    userId: null,
    breadcrumbs: [],
    timestampMs: 1_700_000_000_000,
    appVersion: '1.0.0',
    region: 'us-central1',
    sdkPlatform: 'web',
    flushed: true,
    ...overrides,
  };
}

describe('Studio CrashlyticsReportRow symbolication UI', () => {
  it('renders pre-symbolicated stack by default and toggles between Symbolicated and Raw', () => {
    const report = makeReport({
      symbolicatedStack: {
        symbolicated: true,
        formattedStack:
          'TypeError: Cannot read property of undefined\n    at renderCart (src/Cart.tsx:42:5)',
        resolvedCount: 1,
        totalFrames: 1,
        frames: [
          {
            raw: '    at t (dist/main.js:1:11)',
            symbolicated: true,
            kind: 'sourcemap',
            formatted: '    at renderCart (src/Cart.tsx:42:5)',
            generatedFile: 'dist/main.js',
            generatedLine: 1,
            generatedColumn: 11,
            originalFile: 'src/Cart.tsx',
            originalLine: 42,
            originalColumn: 5,
            originalSymbol: 'renderCart',
            obfuscatedClass: null,
            obfuscatedMethod: null,
            address: null,
          },
        ],
        warnings: [],
      },
    });

    const view = render(
      <ToastProvider regionLabel="Test toasts">
        <CrashlyticsReportRow
          report={report}
          occurrences={[report]}
          open={true}
          onOpenChange={() => {}}
        />
      </ToastProvider>,
    );

    const pre = view.container.querySelector('.crashlytics__stack')!;
    expect(pre.textContent).toContain('renderCart (src/Cart.tsx:42:5)');
    expect(view.container.querySelector('[data-crashlytics-symbolicated]')?.textContent).toBe(
      'Symbolicated (1/1)',
    );

    const toggle = view.container.querySelector(
      '[data-crashlytics-control="toggle-stack-view"]',
    ) as HTMLButtonElement;
    expect(toggle.textContent).toBe('Raw');
    fireEvent.click(toggle);

    expect(pre.textContent).toContain('at t (dist/main.js:1:11)');
    expect(toggle.textContent).toBe('Symbolicated');
  });

  it('symbolicates client-side from a local .map file upload and warns gracefully on malformed maps', async () => {
    const report = makeReport();
    const view = render(
      <ToastProvider regionLabel="Test toasts">
        <CrashlyticsReportRow
          report={report}
          occurrences={[report]}
          open={true}
          onOpenChange={() => {}}
        />
      </ToastProvider>,
    );

    const input = view.container.querySelector(
      '[data-crashlytics-control="symbol-map-input"]',
    ) as HTMLInputElement;

    const validMap = JSON.stringify({
      version: 3,
      sources: ['src/App.tsx'],
      names: ['handleSubmit'],
      mappings: encodeVlqSegment([10, 0, 19, 4, 0]),
    });
    const validFile = new File([validMap], 'main.js.map', { type: 'application/json' });
    Object.defineProperty(validFile, 'text', { value: async () => validMap });
    Object.defineProperty(input, 'files', { value: [validFile], configurable: true });
    fireEvent.change(input);

    await waitFor(() =>
      expect(view.container.querySelector('.crashlytics__stack')?.textContent).toContain(
        'at handleSubmit (src/App.tsx:20:5)',
      ),
    );

    // Loading a malformed map file surfaces a non-fatal warning and keeps the raw stack visible.
    const badFile = new File(['{not-json'], 'broken.map', { type: 'application/json' });
    Object.defineProperty(badFile, 'text', { value: async () => '{not-json' });
    Object.defineProperty(input, 'files', { value: [badFile], configurable: true });
    fireEvent.change(input);

    await waitFor(() =>
      expect(
        view.container.querySelector('[data-crashlytics-symbolication-warning]')?.textContent,
      ).toContain('malformed'),
    );
    expect(view.container.querySelector('.crashlytics__stack')?.textContent).toContain(
      'at t (dist/main.js:1:11)',
    );
  });
});
