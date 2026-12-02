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
  const ratio = await page.evaluate((sel) => {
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
      return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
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
  return ratio;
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

test('Studio Crashlytics aligns with shell chrome, meets WCAG AA contrast, handles sentinel stacks, groups bursts, and clears with confirmation toast', async ({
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
    "Failed to register a ServiceWorker for scope ('https://example-long-proxy-origin.proxy.googlers.com/') with script ('https://example-long-proxy-origin.proxy.googlers.com/sw.js'): The origin of the provided scriptURL does not match the current origin.";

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

    // Seed duplicate sentinel-stack SecurityErrors, a rich TypeError, a null-stack error, an unsent error, and a log.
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
      id: 'cr-unsent-1',
      method: 'crashlytics.recordError',
      appId,
      name: 'AbortError',
      message: 'Deferred while offline',
      stack: null,
      fatal: false,
      deferred: true,
      timestampMs: baseTs + 5000,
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

    // Container and heading align strictly with the Studio shell chrome bar.
    const alignment = await studio.evaluate(() => {
      const chrome = document.querySelector('.studio__chrome-inner')?.getBoundingClientRect();
      const surface = document.querySelector('.studio-surface')?.getBoundingClientRect();
      const h1 = document.querySelector('.studio-surface h1')?.getBoundingClientRect();
      return {
        dxL: chrome && surface ? Math.round(surface.left - chrome.left) : null,
        dxR: chrome && surface ? Math.round(surface.right - chrome.right) : null,
        h1L: chrome && h1 ? Math.round(h1.left - chrome.left) : null,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    expect(alignment).toEqual({ dxL: 0, dxR: 0, h1L: 0, overflow: false });

    // Fatal badge meets WCAG AA (>= 4.5:1) in both dark and light themes.
    for (const theme of ['dark', 'light'] as const) {
      await studio.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const fatalContrast = await measureContrast(studio, '[data-pyric-badge-kind="fatal"]');
      expect(fatalContrast, `fatal badge contrast in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
    await studio.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

    // Expand SecurityError: full unwrapped message, no fake <pre>, no Copy stack button.
    await secRow.locator('summary').click();
    await expect(secRow.locator('.crashlytics__full-msg')).toContainText(
      'does not match the current origin.',
    );
    await expect(secRow.locator('.crashlytics__stack')).toHaveCount(0);
    await expect(secRow.getByRole('button', { name: 'Copy stack trace' })).toHaveCount(0);

    // Fold stays open across a live event refresh (React 19 details regression).
    await seedOp(app, {
      t: 'op',
      id: 'cr-log-live',
      method: 'crashlytics.log',
      appId,
      message: 'heartbeat while expanded',
      timestampMs: baseTs + 6000,
    });
    await expect(studio.getByRole('radio', { name: 'Logs (2)' })).toBeVisible();
    await expect(secRow.locator('details')).toHaveAttribute('open', '');

    // Real stack shows Copy button that transitions to Copied with data-copied.
    const typeRow = studio.locator('[data-crashlytics-report]').filter({ hasText: 'TypeError' }).first();
    await typeRow.locator('summary').click();
    const copyStack = typeRow
      .locator('.crashlytics__section')
      .filter({ has: studio.locator('h3', { hasText: 'Stack trace' }) })
      .locator('.crashlytics__copy-btn');
    await copyStack.click();
    await expect(copyStack).toHaveAttribute('data-copied', '');
    await expect(copyStack).toHaveText('Copied');

    // Grouped duplicate burst keeps expansion open when a newer duplicate arrives.
    await studio.getByRole('radio', { name: 'Grouped' }).click();
    const groupedSec = studio.locator('[data-crashlytics-report]').filter({ hasText: 'SecurityError' }).first();
    await expect(groupedSec).toContainText('×2');
    await groupedSec.locator('summary').click();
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
    await expect(groupedSec).toContainText('×3');
    await expect(groupedSec.locator('details')).toHaveAttribute('open', '');

    // Fatal filter + Unsent filtered-empty state offers targeted reset.
    await studio.getByRole('radio', { name: 'Fatal' }).click();
    await studio.getByRole('radio', { name: /^Unsent/i }).click();
    await expect(studio.getByText('No fatal unsent reports match')).toBeVisible();
    await studio.getByRole('button', { name: 'Show all severities' }).click();
    await expect(studio.locator('[data-crashlytics-report]').filter({ hasText: 'AbortError' })).toBeVisible();

    // No horizontal overflow at tablet (768px) or mobile (390px).
    await studio.getByRole('radio', { name: /^Reports/i }).click();
    for (const width of [768, 390]) {
      await studio.setViewportSize({ width, height: 844 });
      const overflow = await studio.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, `overflow at ${width}px`).toBe(false);
    }

    // ConfirmDialog clear removes telemetry and shows readable toast without fatal errors.
    await studio.setViewportSize({ width: 1440, height: 900 });
    await studio.getByRole('button', { name: /^Clear app/i }).click();
    const confirmBtn = studio.locator('[data-pyric-confirm-confirm]');
    await expect(confirmBtn).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-confirm-confirm]')).toBeGreaterThanOrEqual(4.5);
    await confirmBtn.click();
    await expect(studio.locator('[data-pyric-toast]')).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-toast-body]')).toBeGreaterThanOrEqual(4.5);
    await expect(studio.getByText('No reports recorded')).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
