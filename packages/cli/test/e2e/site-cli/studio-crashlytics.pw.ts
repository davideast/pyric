import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const WORKER_OP_HELPER = `
  function workerOp(worker, msg) {
    worker.port.start();
    return new Promise((resolve, reject) => {
      const handler = (event) => {
        if (event.data.t === 'res' && event.data.id === msg.id) {
          worker.port.removeEventListener('message', handler);
          if (event.data.ok === false) {
            reject(new Error(JSON.stringify(event.data)));
          } else {
            resolve(event.data);
          }
        }
      };
      worker.port.addEventListener('message', handler);
      worker.port.postMessage(msg);
    });
  }
`;

async function measureContrast(page: Page, selector: string): Promise<number> {
  return await page.evaluate((sel) => {
    function parseColor(str: string) {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(str);
      if (m) {
        return {
          r: Number(m[1]),
          g: Number(m[2]),
          b: Number(m[3]),
          a: m[4] === undefined ? 1 : Number(m[4]),
        };
      }
      const srgb = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(str);
      if (srgb) {
        return {
          r: Math.round(Number(srgb[1]) * 255),
          g: Math.round(Number(srgb[2]) * 255),
          b: Math.round(Number(srgb[3]) * 255),
          a: srgb[4] === undefined ? 1 : Number(srgb[4]),
        };
      }
      return null;
    }
    function relLum(c: { r: number; g: number; b: number }) {
      const ch = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.722 * ch(c.b);
    }
    const el = document.querySelector(sel);
    if (!el) return -1;
    const fg = parseColor(getComputedStyle(el).color);
    let cur: Element | null = el;
    let bg = null;
    while (cur) {
      const parsed = parseColor(getComputedStyle(cur).backgroundColor);
      if (parsed && parsed.a >= 0.99) {
        bg = parsed;
        break;
      }
      cur = cur.parentElement;
    }
    if (!fg || !bg) return -1;
    const l1 = relLum(fg);
    const l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }, selector);
}

async function seedOp(app: Page, msg: Record<string, unknown>): Promise<void> {
  await app.evaluate(
    async ({ helper, payload }) => {
      // eslint-disable-next-line no-new-func
      const op = new Function(`${helper}; return workerOp;`)();
      const generation = localStorage.getItem('pyric:worker-generation');
      const workerName = generation ? `pyric-shared-worker:${generation}` : 'pyric-shared-worker';
      const worker = new SharedWorker('/__pyric/sdk/worker.js', { name: workerName });
      await op(worker, payload);
    },
    { helper: WORKER_OP_HELPER, payload: msg },
  );
}

test('Studio Crashlytics enforces content hierarchy, groups bursts, reveals filters only on long lists, and meets WCAG AA contrast', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const errors: string[] = [];
  const appId = '1:100000000000:web:e2e-crashlytics-a1b2';
  const baseTs = Date.UTC(2026, 11, 2, 7, 22, 11);
  const longMessage =
    "Failed to register a ServiceWorker for scope ('https://example-long-proxy-origin.proxy.example.test/') with script ('https://example-long-proxy-origin.proxy.example.test/sw.js'): The origin of the provided scriptURL does not match the current origin.";

  try {
    const app = await context.newPage();
    await app.goto('/');
    await expect(app.locator('#status')).not.toHaveText('loading');

    const studio = await context.newPage();
    studio.on('pageerror', (err) => errors.push(String(err)));
    studio.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await studio.goto('/__pyric/ui/crashlytics/');
    await expect(studio.locator('[data-pyric-ui="crashlytics-empty"]')).toBeVisible();

    // Seed sparse state first (0 unsent): 2x duplicate sentinel-stack SecurityError, 1 rich TypeError, 1 null-stack EvalError, 1 log.
    for (const [idx, offset] of [
      [1, 1000],
      [2, 2000],
    ] as const) {
      await seedOp(app, {
        t: 'op',
        id: `cr-sec-${idx}`,
        method: 'crashlytics.recordError',
        appId,
        name: 'SecurityError',
        message: longMessage,
        stack: 'No stack trace available',
        code: '18',
        fatal: true,
        timestampMs: baseTs + offset,
        appVersion: '2026.12.02',
        region: 'us-central1',
        sdkPlatform: 'web',
      });
    }
    await seedOp(app, {
      t: 'op',
      id: 'cr-type-1',
      method: 'crashlytics.recordError',
      appId,
      name: 'TypeError',
      message: "Cannot read properties of undefined (reading 'unreadCount')",
      stack: "TypeError: Cannot read properties of undefined\n    at renderBadge (src/App.tsx:42:9)",
      fatal: true,
      attributes: { route: '/spaces/design' },
      breadcrumbs: [{ message: 'navigate: /spaces/design', timestampMs: baseTs }],
      timestampMs: baseTs + 3000,
      appVersion: '2026.12.02',
      region: 'us-central1',
      sdkPlatform: 'web',
    });
    await seedOp(app, {
      t: 'op',
      id: 'cr-null-1',
      method: 'crashlytics.recordError',
      appId,
      name: 'EvalError',
      message: 'Blocked by CSP',
      stack: null,
      fatal: false,
      timestampMs: baseTs + 4000,
      sdkPlatform: 'web',
    });
    await seedOp(app, {
      t: 'op',
      id: 'cr-log-1',
      method: 'crashlytics.log',
      appId,
      message: 'boot complete',
      attributes: { phase: 'init' },
      timestampMs: baseTs + 500,
    });
    await seedOp(app, { t: 'op', id: 'cr-flush', method: 'crashlytics.flush', appId });

    const secRow = studio.locator('[data-crashlytics-report]').filter({ hasText: 'SecurityError' }).first();
    await expect(secRow).toBeVisible();

    // Content hierarchy invariants at rest on a sparse list:
    // - No summary chip strip above the list
    // - Neutral header Clear… button (no .studio-button--danger)
    // - No Unsent tab when totalUnsentCount === 0
    // - No Chronological/Grouped toggle; duplicates always collapse with ×2
    // - No filter bar when grouped rows <= 8
    // - App details fold closed by default beneath the list
    // - No platform, flushed, or non-fatal badges on rows
    await expect(studio.locator('.crashlytics-surface .studio-chip')).toHaveCount(0);
    await expect(studio.locator('.crashlytics__header .studio-button--danger')).toHaveCount(0);
    await expect(studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Unsent' })).toHaveCount(0);
    await expect(studio.getByRole('radio', { name: /Chronological|Grouped/i })).toHaveCount(0);
    await expect(studio.locator('[data-pyric-ui="crashlytics-filters"]')).toHaveCount(0);
    await expect(studio.locator('[data-pyric-ui="crashlytics-app-details"] details')).not.toHaveAttribute('open', '');
    await expect(secRow).toContainText('×2');

    const rowBadges = await studio.locator('[data-crashlytics-report] [data-pyric-badge]').allTextContents();
    for (const badge of rowBadges) {
      expect(['web', 'ios', 'flushed', 'non-fatal']).not.toContain(badge.trim());
    }

    // Container and heading align strictly with Studio shell chrome bar.
    const alignment = await studio.evaluate(() => {
      const chrome = document.querySelector('.studio__chrome-inner')?.getBoundingClientRect();
      const surface = document.querySelector('.studio-surface')?.getBoundingClientRect();
      const h1 = document.querySelector('.studio-surface h1')?.getBoundingClientRect();
      const tabs = document.querySelector('.crashlytics__tabs');
      return {
        dxL: chrome && surface ? Math.round(surface.left - chrome.left) : null,
        dxR: chrome && surface ? Math.round(surface.right - chrome.right) : null,
        h1L: chrome && h1 ? Math.round(h1.left - chrome.left) : null,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        tabsUnclipped: tabs ? tabs.scrollHeight <= tabs.clientHeight : false,
      };
    });
    expect(alignment).toEqual({ dxL: 0, dxR: 0, h1L: 0, overflow: false, tabsUnclipped: true });

    // FATAL badge meets WCAG AA (>= 4.5:1) in both dark and light themes.
    for (const theme of ['dark', 'light'] as const) {
      await studio.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const fatalContrast = await measureContrast(studio, '[data-pyric-badge-kind="fatal"]');
      expect(fatalContrast, `FATAL badge contrast in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
    await studio.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

    // Expand grouped sentinel-stack SecurityError: un-truncates in place, no duplicate MESSAGE block, no <pre>, no Copy stack, lists Occurrences (2).
    await secRow.locator('summary').click();
    await expect(secRow.locator('h3', { hasText: /^Message$/i })).toHaveCount(0);
    await expect(secRow.locator('.crashlytics__stack')).toHaveCount(0);
    await expect(secRow.getByRole('button', { name: 'Copy stack trace' })).toHaveCount(0);
    await expect(secRow).toContainText('Occurrences (2)');

    // A 3rd arriving duplicate increments ×2 -> ×3 and keeps the grouped Fold open.
    await seedOp(app, {
      t: 'op',
      id: 'cr-sec-3',
      method: 'crashlytics.recordError',
      appId,
      name: 'SecurityError',
      message: longMessage,
      stack: 'No stack trace available',
      code: '18',
      fatal: true,
      timestampMs: baseTs + 7000,
      appVersion: '2026.12.02',
      region: 'us-central1',
      sdkPlatform: 'web',
    });
    await expect(secRow).toContainText('×3');
    await expect(secRow.locator('details')).toHaveAttribute('open', '');

    // Expand rich TypeError: stack trace is FIRST detail block, Copy stack sits cleanly below <pre> without overlap and transitions to Copied.
    const typeRow = studio.locator('[data-crashlytics-report]').filter({ hasText: 'TypeError' }).first();
    await typeRow.locator('summary').click();
    const isStackFirst = await typeRow
      .locator('.crashlytics__detail > :first-child')
      .evaluate((el) => el.hasAttribute('data-crashlytics-primary-detail') && Boolean(el.querySelector('.crashlytics__stack')));
    expect(isStackFirst).toBe(true);
    const stackWrap = typeRow.locator('.crashlytics__stack-wrap');
    await stackWrap.hover();
    const copyStack = stackWrap.locator('.crashlytics__copy-btn');
    await copyStack.click();
    await expect(copyStack).toHaveAttribute('data-copied', '');
    await expect(copyStack).toHaveText('Copied');
    const noOverlap = await typeRow.evaluate(() => {
      const pre = document.querySelector('[data-crashlytics-report] .crashlytics__stack')?.getBoundingClientRect();
      const btn = document.querySelector('[data-crashlytics-report] .crashlytics__stack-actions .crashlytics__copy-btn')?.getBoundingClientRect();
      return Boolean(pre && btn && pre.bottom <= btn.top + 1);
    });
    expect(noOverlap).toBe(true);

    // Opening tertiary "App details" reveals version and region.
    await studio.locator('[data-pyric-ui="crashlytics-app-details"] summary').click();
    await expect(studio.locator('[data-pyric-ui="crashlytics-app-details"]')).toContainText('2026.12.02');
    await expect(studio.locator('[data-pyric-ui="crashlytics-app-details"]')).toContainText('us-central1');

    // Recording an unsent report reveals the Unsent tab; adding > 8 distinct grouped reports reveals pill filters + search.
    await seedOp(app, {
      t: 'op',
      id: 'cr-unsent-1',
      method: 'crashlytics.recordError',
      appId,
      name: 'AbortError',
      message: 'Deferred while offline',
      stack: null,
      fatal: false,
      deferred: true,
      timestampMs: baseTs + 8000,
      sdkPlatform: 'web',
    });
    await expect(studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Unsent' })).toBeVisible();

    for (let i = 0; i < 6; i++) {
      await seedOp(app, {
        t: 'op',
        id: `cr-extra-${i}`,
        method: 'crashlytics.recordError',
        appId,
        name: `CustomError${i}`,
        message: `Extra distinct error #${i}`,
        stack: null,
        fatal: false,
        timestampMs: baseTs + 9000 + i * 100,
        sdkPlatform: 'web',
      });
    }
    await expect(studio.locator('[data-pyric-ui="crashlytics-filters"]')).toBeVisible();

    // Fatal filter + Unsent filtered-empty state offers targeted reset.
    await studio.locator('.crashlytics__pills [data-pyric-segment]').filter({ hasText: /^Fatal$/i }).click();
    await studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Unsent' }).click();
    await expect(studio.getByText('No fatal unsent reports match')).toBeVisible();
    await studio.getByRole('button', { name: 'Show all severities' }).click();
    await expect(studio.locator('[data-crashlytics-report]').filter({ hasText: 'AbortError' })).toBeVisible();

    // Unsent controls: Send unsent promotes AbortError into Reports and hides the Unsent tab.
    await expect(studio.locator('[data-pyric-ui="crashlytics-unsent-controls"]')).toBeVisible();
    await studio.locator('[data-crashlytics-control="send-unsent"]').click();
    await expect(
      studio.locator('[data-pyric-toast]').filter({ hasText: 'Moved 1 unsent report into Reports.' }),
    ).toBeVisible();
    await expect(studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Unsent' })).toHaveCount(0);
    await expect(studio.locator('[data-crashlytics-report]').filter({ hasText: 'AbortError' })).toBeVisible();

    // Collection toggle: disabling in App details shows notice and gates new reports into Unsent.
    await studio.locator('[data-crashlytics-control="toggle-collection"]').click();
    await expect(studio.locator('[data-crashlytics-notice="collection-disabled"]')).toBeVisible();
    await seedOp(app, {
      t: 'op',
      id: 'cr-gated-1',
      method: 'crashlytics.recordError',
      appId,
      name: 'GatedError',
      message: 'Queued while collection disabled',
      stack: null,
      fatal: false,
      timestampMs: baseTs + 9900,
      sdkPlatform: 'web',
    });
    await expect(studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Unsent' })).toBeVisible();
    await studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Unsent' }).click();
    await expect(studio.locator('[data-crashlytics-report]').filter({ hasText: 'GatedError' })).toBeVisible();

    // Delete unsent drops queued reports via ConfirmDialog and re-enabling collection clears the disabled notice.
    await studio.locator('[data-crashlytics-control="delete-unsent"]').click();
    await studio.locator('[data-pyric-confirm-confirm]').click();
    await expect(
      studio.locator('[data-pyric-toast]').filter({ hasText: 'Dropped 1 unsent report.' }),
    ).toBeVisible();
    await expect(studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Unsent' })).toHaveCount(0);
    await studio.locator('[data-crashlytics-control="enable-collection"]').click();
    await expect(studio.locator('[data-crashlytics-notice="collection-disabled"]')).toHaveCount(0);

    // No horizontal overflow at tablet (768px) or mobile (390px).
    await studio.locator('.crashlytics__tabs [data-pyric-segment]').filter({ hasText: 'Reports' }).click();
    for (const width of [768, 390]) {
      await studio.setViewportSize({ width, height: 844 });
      const overflow = await studio.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, `overflow at ${width}px`).toBe(false);
    }

    // ConfirmDialog clear removes telemetry and shows readable toast without fatal errors.
    await studio.setViewportSize({ width: 1440, height: 900 });

    // Retention cap selector in App details updates per-app retention up to 512.
    const retentionSelect = studio.locator('[data-crashlytics-control="retention-cap"]');
    await expect(retentionSelect).toHaveValue('256');
    await retentionSelect.selectOption('512');
    await expect(
      studio.locator('[data-pyric-toast]').filter({ hasText: 'Retention cap updated' }),
    ).toBeVisible();
    await expect(studio.locator('[data-pyric-ui="crashlytics-app-details"]')).toContainText('/ 512');

    // Seeding > 50 reports surfaces cursor pagination and Load older loads the rest.
    await app.evaluate(
      async ({ helper, targetAppId, startTs }) => {
        // eslint-disable-next-line no-new-func
        const op = new Function(`${helper}; return workerOp;`)();
        const generation = localStorage.getItem('pyric:worker-generation');
        const workerName = generation ? `pyric-shared-worker:${generation}` : 'pyric-shared-worker';
        const worker = new SharedWorker('/__pyric/sdk/worker.js', { name: workerName });
        for (let i = 0; i < 48; i += 1) {
          await op(worker, {
            t: 'op',
            id: `cr-page-${i}`,
            method: 'crashlytics.recordError',
            appId: targetAppId,
            name: `PagedError${i}`,
            message: `Paged burst item #${i}`,
            stack: null,
            fatal: false,
            timestampMs: startTs + i * 10,
            sdkPlatform: 'web',
          });
        }
      },
      { helper: WORKER_OP_HELPER, targetAppId: appId, startTs: baseTs + 20_000 },
    );

    const pagination = studio.locator('[data-pyric-ui="crashlytics-pagination"]');
    await expect(pagination).toBeVisible();
    await expect(pagination).toContainText('Showing 50 of');
    await studio.locator('[data-crashlytics-control="load-older"]').click();
    await expect(pagination).toHaveCount(0);

    // Header Export JSON downloads a valid versioned pyric.crashlytics.export JSON payload.
    const [appDownload] = await Promise.all([
      studio.waitForEvent('download'),
      studio.locator('[data-crashlytics-control="export-json"]').click(),
    ]);
    const appDownloadPath = await appDownload.path();
    expect(appDownloadPath).toBeTruthy();
    const exportedApp = JSON.parse(readFileSync(appDownloadPath!, 'utf8')) as {
      schemaVersion: number;
      kind: string;
      scope: string;
      retention: { reportsCap: number };
      app: { appId: string; reports: unknown[] };
    };
    expect(exportedApp.schemaVersion).toBe(1);
    expect(exportedApp.kind).toBe('pyric.crashlytics.export');
    expect(exportedApp.scope).toBe('app');
    expect(exportedApp.retention.reportsCap).toBe(512);
    expect(exportedApp.app.appId).toBe(appId);
    expect(exportedApp.app.reports.length).toBeGreaterThan(50);

    // Per-report Export JSON in expanded row footer downloads a single-report payload.
    const topRow = studio.locator('[data-crashlytics-report]').first();
    await topRow.locator('summary').click();
    await topRow.locator('.crashlytics__meta-footer').hover();
    const exportReportBtn = topRow.locator('[data-crashlytics-control="export-report"]');
    const [reportDownload] = await Promise.all([
      studio.waitForEvent('download'),
      exportReportBtn.click(),
    ]);
    const reportDownloadPath = await reportDownload.path();
    expect(reportDownloadPath).toBeTruthy();
    const exportedReport = JSON.parse(readFileSync(reportDownloadPath!, 'utf8')) as {
      schemaVersion: number;
      scope: string;
      report: { appId: string; reportId: string };
    };
    expect(exportedReport.schemaVersion).toBe(1);
    expect(exportedReport.scope).toBe('report');
    expect(exportedReport.report.appId).toBe(appId);

    await studio.getByRole('button', { name: /^Clear/i }).click();
    const confirmBtn = studio.locator('[data-pyric-confirm-confirm]');
    await expect(confirmBtn).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-confirm-confirm]')).toBeGreaterThanOrEqual(4.5);
    await confirmBtn.click();
    await expect(
      studio.locator('[data-pyric-toast]').filter({ hasText: 'Crashlytics state cleared' }),
    ).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-toast-body]')).toBeGreaterThanOrEqual(4.5);
    await expect(studio.getByText('No reports recorded')).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
