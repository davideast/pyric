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

test('Studio Messaging inspects registered tokens, topic subscriptions, deliveries, clear cursor, and WCAG AA contrast', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const errors: string[] = [];

  try {
    const app = await context.newPage();
    await app.goto('/');
    await expect(app.locator('#status')).not.toHaveText('loading');

    const studio = await context.newPage();
    studio.on('pageerror', (err) => errors.push(String(err)));
    studio.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    // Empty state + collapsed Broker & topic summary fold.
    await studio.goto('/__pyric/ui/messaging/');
    await expect(studio.locator('[data-pyric-ui="messaging-empty"]')).toBeVisible();
    await expect(
      studio.locator('[data-pyric-ui="messaging-broker-details"] details'),
    ).not.toHaveAttribute('open', '');

    // Register two tokens, subscribe the active one to two topics, and revoke the second token.
    const activeTokenRes = await seedOp<{ token: string }>(app, {
      t: 'op',
      id: 'msg-tok-1',
      method: 'messaging.getToken',
      registrationId: 'sw-reg-active',
      recipientId: 'recipient-web-1',
    });
    const deadTokenRes = await seedOp<{ token: string }>(app, {
      t: 'op',
      id: 'msg-tok-2',
      method: 'messaging.getToken',
      registrationId: 'sw-reg-revoked',
      recipientId: 'recipient-web-2',
    });
    await seedOp(app, {
      t: 'op',
      id: 'msg-sub-news',
      method: 'messaging.subscribeToTopic',
      tokens: [activeTokenRes.token],
      topic: 'news',
    });
    await seedOp(app, {
      t: 'op',
      id: 'msg-sub-alerts',
      method: 'messaging.subscribeToTopic',
      tokens: [activeTokenRes.token],
      topic: 'alerts',
    });
    await seedOp(app, {
      t: 'op',
      id: 'msg-del-tok-2',
      method: 'messaging.deleteToken',
      registrationId: 'sw-reg-revoked',
      recipientId: 'recipient-web-2',
    });

    // Deliver one foreground notification and one background data-only message.
    await seedOp(app, {
      t: 'op',
      id: 'msg-deliv-1',
      method: 'messaging.deliver',
      recipientId: 'recipient-web-1',
      spec: {
        visibilityState: 'visible',
        messageId: 'msg-fg-001',
        notification: { title: 'Order shipped', body: 'Package arrives tomorrow' },
        data: { orderId: 'ord-1001', tier: 'priority' },
      },
    });
    await seedOp(app, {
      t: 'op',
      id: 'msg-deliv-2',
      method: 'messaging.deliver',
      recipientId: 'recipient-web-bg',
      spec: {
        visibilityState: 'hidden',
        messageId: 'msg-bg-002',
        data: { event: 'sync-inbox', badge: '4' },
      },
    });

    const fgRow = studio.locator('[data-messaging-delivery="msg-fg-001"]');
    await expect(fgRow).toBeVisible();
    await expect(studio.locator('[data-messaging-delivery="msg-bg-002"]')).toBeVisible();

    // Content hierarchy invariants on a sparse list:
    await expect(studio.locator('.messaging-surface .studio-chip')).toHaveCount(0);
    await expect(studio.locator('.messaging__header .studio-button--danger')).toHaveCount(0);
    await expect(studio.locator('[data-pyric-ui="messaging-filters"]')).toHaveCount(0);
    await expect(
      studio.locator('[data-pyric-ui="messaging-broker-details"] details'),
    ).not.toHaveAttribute('open', '');

    // Chrome alignment matches Studio shell bar strictly.
    const alignment = await studio.evaluate(() => {
      const chrome = document.querySelector('.studio__chrome-inner')?.getBoundingClientRect();
      const surface = document.querySelector('.studio-surface')?.getBoundingClientRect();
      const h1 = document.querySelector('.studio-surface h1')?.getBoundingClientRect();
      const tabs = document.querySelector('.messaging__tabs');
      return {
        dxL: chrome && surface ? Math.round(surface.left - chrome.left) : null,
        dxR: chrome && surface ? Math.round(surface.right - chrome.right) : null,
        h1L: chrome && h1 ? Math.round(h1.left - chrome.left) : null,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        tabsUnclipped: tabs ? tabs.scrollHeight <= tabs.clientHeight : false,
      };
    });
    expect(alignment).toEqual({ dxL: 0, dxR: 0, h1L: 0, overflow: false, tabsUnclipped: true });

    // UNHANDLED badge meets WCAG AA contrast in dark and light themes.
    for (const theme of ['dark', 'light'] as const) {
      await studio.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const contrast = await measureContrast(studio, '[data-pyric-badge-kind="unhandled"]');
      expect(contrast, `UNHANDLED badge contrast in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
    await studio.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

    // Expand foreground delivery row: verify notification, data JSON, and Copy ID.
    await fgRow.locator('summary').click();
    await expect(fgRow).toContainText('Order shipped');
    await expect(fgRow).toContainText('Package arrives tomorrow');
    await expect(fgRow).toContainText('ord-1001');
    await fgRow.locator('.messaging__meta-footer').hover();
    const copyId = fgRow.locator('.messaging__footer-actions .messaging__copy-btn').last();
    await copyId.click();
    await expect(copyId).toHaveAttribute('data-copied', '');
    await expect(copyId).toHaveText('Copied');

    // Switch to Tokens tab: verify active token with topic chips + unregistered token badge.
    await studio
      .locator('.messaging__tabs [data-pyric-segment]')
      .filter({ hasText: 'Tokens' })
      .click();
    const activeTokenRow = studio.locator(`[data-messaging-token="${activeTokenRes.token}"]`);
    const deadTokenRow = studio.locator(`[data-messaging-token="${deadTokenRes.token}"]`);
    await expect(activeTokenRow).toBeVisible();
    await expect(activeTokenRow).toContainText('#news');
    await expect(activeTokenRow).toContainText('#alerts');
    await expect(deadTokenRow).toBeVisible();
    await expect(deadTokenRow).toContainText('UNREGISTERED');

    // Open Broker & topic summary fold to inspect topic counts.
    await studio.locator('[data-pyric-ui="messaging-broker-details"] summary').click();
    await expect(studio.locator('[data-pyric-ui="messaging-broker-details"]')).toContainText(
      '#news (1)',
    );
    await expect(studio.locator('[data-pyric-ui="messaging-broker-details"]')).toContainText(
      '1 active - 1 unregistered',
    );

    // Return to Deliveries tab and clear visible deliveries via ConfirmDialog.
    await studio
      .locator('.messaging__tabs [data-pyric-segment]')
      .filter({ hasText: 'Deliveries' })
      .click();
    await studio.getByRole('button', { name: /Clear deliveries/i }).click();
    const confirmBtn = studio.locator('[data-pyric-confirm-confirm]');
    await expect(confirmBtn).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-confirm-confirm]')).toBeGreaterThanOrEqual(
      4.5,
    );
    await confirmBtn.click();
    await expect(studio.locator('[data-pyric-toast]')).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-toast-body]')).toBeGreaterThanOrEqual(4.5);
    await expect(studio.getByText('No new deliveries since clear')).toBeVisible();

    // A new delivery arriving after clear appears immediately while earlier rows stay hidden.
    await seedOp(app, {
      t: 'op',
      id: 'msg-deliv-after-clear',
      method: 'messaging.deliver',
      recipientId: 'recipient-web-1',
      spec: {
        visibilityState: 'visible',
        messageId: 'msg-after-clear-003',
        notification: { title: 'Fresh push', body: 'Arrived after clear' },
      },
    });
    await expect(studio.locator('[data-messaging-delivery="msg-after-clear-003"]')).toBeVisible();
    await expect(studio.locator('[data-messaging-delivery="msg-fg-001"]')).toHaveCount(0);

    // Restoring earlier deliveries brings the cleared rows back.
    await studio.getByRole('button', { name: 'Show earlier' }).click();
    await expect(studio.locator('[data-messaging-delivery="msg-fg-001"]')).toBeVisible();

    // Deliver enough messages (> 8 total) to reveal filter bar and test route filtering.
    for (let i = 0; i < 7; i++) {
      await seedOp(app, {
        t: 'op',
        id: `msg-extra-${i}`,
        method: 'messaging.deliver',
        recipientId: 'recipient-web-1',
        spec: {
          visibilityState: 'visible',
          messageId: `msg-extra-${i}`,
          data: { seq: String(i) },
        },
      });
    }
    await expect(studio.locator('[data-pyric-ui="messaging-filters"]')).toBeVisible();
    await studio
      .locator('.messaging__pills [data-pyric-segment]')
      .filter({ hasText: /^Background$/i })
      .click();
    await expect(studio.locator('[data-messaging-delivery="msg-bg-002"]')).toBeVisible();
    await expect(studio.locator('[data-messaging-delivery="msg-fg-001"]')).toHaveCount(0);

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
