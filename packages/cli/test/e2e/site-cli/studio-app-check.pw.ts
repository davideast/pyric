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

async function seedOp<T = unknown>(app: Page, msg: Record<string, unknown>): Promise<T> {
  return await app.evaluate(
    async ({ helper, payload }) => {
      // eslint-disable-next-line no-new-func
      const op = new Function(`${helper}; return workerOp;`)();
      const generation = localStorage.getItem('pyric:worker-generation');
      const workerName = generation ? `pyric-shared-worker:${generation}` : 'pyric-shared-worker';
      const worker = new SharedWorker('/__pyric/sdk/worker.js', { name: workerName });
      const res = await op(worker, payload);
      return res.value;
    },
    { helper: WORKER_OP_HELPER, payload: msg },
  );
}

test('Studio App Check inspects metadata-only tokens, consumed IDs, replay rejections, enforcement posture, and WCAG AA contrast', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const errors: string[] = [];
  const primaryAppId = '1:100000000000:web:demo-app-a1b2';
  const secondaryAppId = '1:100000000000:ios:demo-ios-c3d4';
  const fakeRawJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxOjEwMDAwMDAwMDAwMDp3ZWI6ZGVtbyJ9.c2lnbmF0dXJl';

  try {
    const app = await context.newPage();
    await app.goto('/');
    await expect(app.locator('#status')).not.toHaveText('loading');

    const studio = await context.newPage();
    studio.on('pageerror', (err) => errors.push(String(err)));
    studio.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    // Empty state + Enforcement & debug fold accessible before first mint.
    await studio.goto('/__pyric/ui/app-check/');
    await expect(studio.locator('[data-pyric-ui="app-check-empty"]')).toBeVisible();
    await expect(
      studio.locator('[data-pyric-ui="app-check-enforcement-details"] details'),
    ).not.toHaveAttribute('open', '');
    await studio.locator('[data-pyric-ui="app-check-enforcement-details"] summary').click();
    await expect(studio.locator('[data-pyric-ui="app-check-enforcement-details"]')).toContainText(
      'FIREBASE_APPCHECK_DEBUG_TOKEN',
    );
    await expect(studio.locator('[data-pyric-ui="app-check-enforcement-details"]')).toContainText(
      'HTTP 401 UNAUTHENTICATED',
    );
    await studio.locator('[data-pyric-ui="app-check-enforcement-details"] summary').click();

    // Mint a standard token and a limited-use token across two apps.
    const standard = await seedOp<{ token: string }>(app, {
      t: 'op',
      id: 'ac-std-1',
      method: 'appCheck.getToken',
      appId: primaryAppId,
      projectId: 'demo-app',
      forceRefresh: true,
    });
    const limited = await seedOp<{ token: string }>(app, {
      t: 'op',
      id: 'ac-lu-1',
      method: 'appCheck.getLimitedUseToken',
      appId: secondaryAppId,
      projectId: 'demo-app',
    });

    await expect(studio.locator('[data-app-check-token]')).toHaveCount(2);

    // Raw signed JWT strings must never appear anywhere in Studio.
    const bodyText = await studio.locator('body').innerText();
    expect(bodyText).not.toContain(standard.token);
    expect(bodyText).not.toContain(limited.token);

    // Content hierarchy invariants on a sparse list:
    // - No summary chip strip above the stream
    // - No danger button in the header
    // - No filter bar when <= 8 rows
    // - Enforcement fold closed at rest
    await expect(studio.locator('.app-check-surface .studio-chip')).toHaveCount(0);
    await expect(studio.locator('.app-check__header .studio-button--danger')).toHaveCount(0);
    await expect(studio.locator('[data-pyric-ui="app-check-filters"]')).toHaveCount(0);
    await expect(
      studio.locator('[data-pyric-ui="app-check-enforcement-details"] details'),
    ).not.toHaveAttribute('open', '');

    // Container and heading align strictly with Studio shell chrome bar.
    const alignment = await studio.evaluate(() => {
      const chrome = document.querySelector('.studio__chrome-inner')?.getBoundingClientRect();
      const surface = document.querySelector('.studio-surface')?.getBoundingClientRect();
      const h1 = document.querySelector('.studio-surface h1')?.getBoundingClientRect();
      const tabs = document.querySelector('.app-check__tabs');
      return {
        dxL: chrome && surface ? Math.round(surface.left - chrome.left) : null,
        dxR: chrome && surface ? Math.round(surface.right - chrome.right) : null,
        h1L: chrome && h1 ? Math.round(h1.left - chrome.left) : null,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        tabsUnclipped: tabs ? tabs.scrollHeight <= tabs.clientHeight : false,
      };
    });
    expect(alignment).toEqual({ dxL: 0, dxR: 0, h1L: 0, overflow: false, tabsUnclipped: true });

    // Expand the limited-use token row: verify metadata-only detail and Copy jti.
    const limitedRow = studio
      .locator('[data-app-check-token]')
      .filter({ hasText: 'limited-use' })
      .first();
    await limitedRow.locator('summary').click();
    await expect(limitedRow).toContainText(secondaryAppId);
    await expect(limitedRow).toContainText('Limited-use (single consumption)');
    await expect(limitedRow).toContainText('metadata only - raw JWT never stored');
    const copyJti = limitedRow.locator('.app-check__copy-btn');
    await limitedRow.locator('.app-check__meta-footer').hover();
    await copyJti.click();
    await expect(copyJti).toHaveAttribute('data-copied', '');
    await expect(copyJti).toHaveText('Copied');

    // App switcher filters tokens to one app and updates URL query.
    await studio
      .locator('.app-check__apps [data-pyric-segment]')
      .filter({ hasText: 'web - demo-app-a1b2' })
      .click();
    await expect(studio).toHaveURL(/app=1%3A100000000000%3Aweb%3Ademo-app-a1b2/);
    await expect(studio.locator('[data-app-check-token]')).toHaveCount(1);
    await studio
      .locator('.app-check__apps [data-pyric-segment]')
      .filter({ hasText: 'All apps' })
      .click();
    await expect(studio.locator('[data-app-check-token]')).toHaveCount(2);

    // Consume a plain jti twice (triggers replay rejection) + consume a raw JWT-like string (redacted).
    await seedOp(app, {
      t: 'op',
      id: 'ac-consume-1',
      method: 'appCheck.consumeToken',
      tokenId: 'jti-consumed-demo',
    });
    await seedOp(app, {
      t: 'op',
      id: 'ac-consume-replay',
      method: 'appCheck.consumeToken',
      tokenId: 'jti-consumed-demo',
    });
    await seedOp(app, {
      t: 'op',
      id: 'ac-consume-jwt',
      method: 'appCheck.consumeToken',
      tokenId: fakeRawJwt,
    });

    await expect(studio.locator('[data-app-check-notice="rejections"]')).toBeVisible();
    await expect(studio.locator('[data-app-check-notice="redacted"]')).toBeVisible();

    // Check Activity tab shows REPLAY badge meeting WCAG AA contrast in both themes.
    await studio
      .locator('.app-check__tabs [data-pyric-segment]')
      .filter({ hasText: 'Activity' })
      .click();
    await expect(studio.locator('[data-pyric-badge-kind="rejected"]').first()).toBeVisible();
    for (const theme of ['dark', 'light'] as const) {
      await studio.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const contrast = await measureContrast(studio, '[data-pyric-badge-kind="rejected"]');
      expect(contrast, `REPLAY badge contrast in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
    await studio.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

    // Check Consumed tab shows plain ID + redacted hash marker, never the raw JWT.
    await studio
      .locator('.app-check__tabs [data-pyric-segment]')
      .filter({ hasText: 'Consumed' })
      .click();
    await expect(studio.locator('[data-app-check-consumed="jti-consumed-demo"]')).toBeVisible();
    await expect(studio.locator('[data-app-check-consumed^="redacted-jwt:sha256:"]')).toBeVisible();
    expect(await studio.locator('body').innerText()).not.toContain(fakeRawJwt);

    // Clear a single consumed token ID via ConfirmDialog and check toast contrast.
    await studio
      .locator('[data-app-check-consumed="jti-consumed-demo"]')
      .getByRole('button', { name: 'Clear' })
      .click();
    const confirmBtn = studio.locator('[data-pyric-confirm-confirm]');
    await expect(confirmBtn).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-confirm-confirm]')).toBeGreaterThanOrEqual(
      4.5,
    );
    await confirmBtn.click();
    await expect(studio.locator('[data-pyric-toast]')).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-toast-body]')).toBeGreaterThanOrEqual(4.5);
    await expect(studio.locator('[data-app-check-consumed="jti-consumed-demo"]')).toHaveCount(0);

    // Clear all remaining consumed token IDs from the header button.
    await studio.getByRole('button', { name: /Clear consumed/i }).click();
    await studio.locator('[data-pyric-confirm-confirm]').click();
    await expect(studio.getByText('No consumed limited-use tokens')).toBeVisible();

    // Mint > 8 tokens so filter bar reveals; verify Expired filtered-empty state + reset.
    await studio
      .locator('.app-check__tabs [data-pyric-segment]')
      .filter({ hasText: 'Tokens' })
      .click();
    for (let i = 0; i < 7; i++) {
      await seedOp(app, {
        t: 'op',
        id: `ac-extra-${i}`,
        method: 'appCheck.getLimitedUseToken',
        appId: primaryAppId,
        projectId: 'demo-app',
      });
    }
    await expect(studio.locator('[data-pyric-ui="app-check-filters"]')).toBeVisible();
    await studio
      .locator('.app-check__pills [data-pyric-segment]')
      .filter({ hasText: /^Expired$/i })
      .click();
    await expect(studio.getByText('No expired tokens match')).toBeVisible();
    await studio.getByRole('button', { name: 'Show all tokens' }).click();
    await expect(studio.locator('[data-app-check-token]').first()).toBeVisible();

    // No horizontal overflow at tablet (768px) or mobile (390px).
    for (const width of [768, 390]) {
      await studio.setViewportSize({ width, height: 844 });
      const overflow = await studio.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, `overflow at ${width}px`).toBe(false);
    }

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
