import { expect, test, type Page } from '@playwright/test';

const WORKER_MSG_HELPER = `
  function workerMsg(worker, msg, expectOk) {
    worker.port.start();
    return new Promise((resolve, reject) => {
      const handler = (event) => {
        if (event.data.t === 'res' && event.data.id === msg.id) {
          worker.port.removeEventListener('message', handler);
          if (expectOk && event.data.ok === false) {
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

async function sendWorkerMessage(
  app: Page,
  msg: Record<string, unknown>,
  expectOk = true,
): Promise<Record<string, unknown>> {
  return await app.evaluate(
    async ({ helper, payload, requireOk }) => {
      // eslint-disable-next-line no-new-func
      const send = new Function(`${helper}; return workerMsg;`)();
      const generation = localStorage.getItem('pyric:worker-generation');
      const workerName = generation ? `pyric-shared-worker:${generation}` : 'pyric-shared-worker';
      const worker = new SharedWorker('/__pyric/sdk/worker.js', { name: workerName });
      return await send(worker, payload, requireOk);
    },
    { helper: WORKER_MSG_HELPER, payload: msg, requireOk: expectOk },
  );
}

test('Studio AI Logic inspects engine status, scripted queue with clear, recorded requests, filters, and WCAG AA contrast', async ({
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

    await studio.goto('/__pyric/ui/ai/');
    await expect(studio.locator('[data-pyric-ui="ai-logic-sandbox"]')).toBeVisible();
    await expect(studio.locator('[data-pyric-ui="ai-requests-empty"]')).toBeVisible();

    // Content hierarchy invariants at rest:
    // - No summary chip strip above the stream
    // - No danger button in header; Clear scripts... hidden when queue empty
    // - Filter bar hidden on sparse/empty list
    // - Engine and backend status fold collapsed by default beneath stream
    await expect(studio.locator('.ai-logic-surface .studio-chip')).toHaveCount(0);
    await expect(studio.locator('.ai-logic__header .studio-button--danger')).toHaveCount(0);
    await expect(studio.getByRole('button', { name: /Clear scripts/i })).toHaveCount(0);
    await expect(studio.locator('[data-pyric-ui="ai-logic-filters"]')).toHaveCount(0);
    await expect(studio.locator('[data-pyric-ui="ai-engine-status"] details')).not.toHaveAttribute(
      'open',
      '',
    );

    // Expanding Engine and backend status reveals scripted engine without exposing any key.
    await studio.locator('[data-pyric-ui="ai-engine-status"] summary').click();
    const statusFold = studio.locator('[data-pyric-ui="ai-engine-status"]');
    await expect(statusFold).toContainText('Scripted (local)');
    await expect(statusFold).toContainText('Passthrough (uses requested model)');
    await expect(statusFold).toContainText('Not configured');
    await expect(statusFold).toContainText('0 queued / 0 total');

    // Queue three scripted responses via the worker tool seam.
    await sendWorkerMessage(app, {
      t: 'tool',
      id: 'ai-script-1',
      name: 'ai_logic.script',
      args: {
        match: { substring: 'release status', model: 'gemini-2.5-flash' },
        response: { type: 'text', payload: 'All checks passed for demo-app.' },
      },
    });
    await sendWorkerMessage(app, {
      t: 'tool',
      id: 'ai-script-2',
      name: 'ai_logic.script',
      args: {
        match: { substring: 'inventory json' },
        response: { type: 'json', payload: { ready: true, count: 3 } },
      },
    });
    await sendWorkerMessage(app, {
      t: 'tool',
      id: 'ai-script-3',
      name: 'ai_logic.script',
      args: {
        match: { substring: 'trigger error' },
        response: { type: 'error', payload: { code: 429, message: 'Rate limit exceeded for demo-app' } },
      },
    });

    // Switch to Scripts tab and verify all 3 queued entries + JsonView detail.
    await studio.locator('.ai-logic__tabs [data-pyric-segment]').filter({ hasText: 'Scripts' }).click();
    const scriptRows = studio.locator('[data-ai-script-index]');
    await expect(scriptRows).toHaveCount(3);
    await expect(scriptRows.nth(0)).toContainText('queued');
    await expect(scriptRows.nth(0)).toContainText('All checks passed for demo-app.');
    await expect(scriptRows.nth(2)).toContainText('error');
    await expect(studio.getByRole('button', { name: /Clear scripts/i })).toBeVisible();

    await scriptRows.nth(1).locator('summary').click();
    await expect(scriptRows.nth(1).locator('.ai-logic__json-wrap')).toContainText('ready');

    // Execute real AI calls through the worker host:
    // 1. Scripted text match (#1)
    // 2. Scripted error match (#3)
    // 3. App Check missing token rejection (401 UNAUTHENTICATED with hint)
    // 4. Token count
    await sendWorkerMessage(app, {
      t: 'op',
      id: 'ai-gen-1',
      method: 'ai.generateContent',
      model: 'gemini-2.5-flash',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'Check release status now' }] }],
      },
    });
    await sendWorkerMessage(
      app,
      {
        t: 'op',
        id: 'ai-gen-err',
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Please trigger error path' }] }],
        },
      },
      false,
    );
    await sendWorkerMessage(
      app,
      {
        t: 'op',
        id: 'ai-gen-appcheck',
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        appCheck: { token: null, runtime: 'browser' },
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Missing app check token' }] }],
        },
      },
      false,
    );
    await sendWorkerMessage(app, {
      t: 'op',
      id: 'ai-count-1',
      method: 'ai.countTokens',
      model: 'gemini-2.5-flash',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'Count these demo words' }] }],
      },
    });

    // Scripts tab reflects live consumption: entries 1 and 3 are consumed; entry 2 stays queued.
    await expect(scriptRows.nth(0)).toHaveAttribute('data-ai-script-consumed', 'true');
    await expect(scriptRows.nth(1)).toHaveAttribute('data-ai-script-consumed', 'false');
    await expect(scriptRows.nth(2)).toHaveAttribute('data-ai-script-consumed', 'true');

    // Switch back to Requests tab: 4 deduplicated rows, no filter bar yet (<= 8).
    await studio.locator('.ai-logic__tabs [data-pyric-segment]').filter({ hasText: 'Requests' }).click();
    const requestRows = studio.locator('[data-ai-request]');
    await expect(requestRows).toHaveCount(4);
    await expect(studio.locator('[data-pyric-ui="ai-logic-filters"]')).toHaveCount(0);

    // Container and heading align strictly with Studio shell chrome bar.
    const alignment = await studio.evaluate(() => {
      const chrome = document.querySelector('.studio__chrome-inner')?.getBoundingClientRect();
      const surface = document.querySelector('.studio-surface')?.getBoundingClientRect();
      const h1 = document.querySelector('.studio-surface h1')?.getBoundingClientRect();
      const tabs = document.querySelector('.ai-logic__tabs');
      return {
        dxL: chrome && surface ? Math.round(surface.left - chrome.left) : null,
        dxR: chrome && surface ? Math.round(surface.right - chrome.right) : null,
        h1L: chrome && h1 ? Math.round(h1.left - chrome.left) : null,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        tabsUnclipped: tabs ? tabs.scrollHeight <= tabs.clientHeight : false,
      };
    });
    expect(alignment).toEqual({ dxL: 0, dxR: 0, h1L: 0, overflow: false, tabsUnclipped: true });

    // FAILED badge meets WCAG AA (>= 4.5:1) in both dark and light themes.
    for (const theme of ['dark', 'light'] as const) {
      await studio.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const failedContrast = await measureContrast(studio, '[data-pyric-badge-kind="failed"]');
      expect(failedContrast, `FAILED badge contrast in ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
    await studio.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

    // Expand completed scripted response row: response text is primary, Copy button sits below <pre> without overlap.
    const okRow = requestRows.filter({ hasText: 'All checks passed for demo-app.' }).first();
    await okRow.locator('summary').click();
    const codeWrap = okRow.locator('.ai-logic__code-wrap');
    await codeWrap.hover();
    const copyBtn = codeWrap.locator('.ai-logic__copy-btn');
    await copyBtn.click();
    await expect(copyBtn).toHaveAttribute('data-copied', '');
    await expect(copyBtn).toHaveText('Copied');
    const noOverlap = await okRow.evaluate(() => {
      const pre = document.querySelector('[data-ai-request] .ai-logic__code')?.getBoundingClientRect();
      const btn = document.querySelector('[data-ai-request] .ai-logic__code-actions .ai-logic__copy-btn')?.getBoundingClientRect();
      return Boolean(pre && btn && pre.bottom <= btn.top + 1);
    });
    expect(noOverlap).toBe(true);

    // Expand App Check rejection row: surfaces 401 UNAUTHENTICATED and actionable initializeAppCheck hint.
    const appCheckRow = requestRows.filter({ hasText: '401 UNAUTHENTICATED' }).first();
    await appCheckRow.locator('summary').click();
    await expect(appCheckRow.locator('.ai-logic__error-hint')).toContainText('initializeAppCheck');

    // Record 6 more countTokens calls (> 8 total) to reveal filter bar.
    for (let i = 0; i < 6; i++) {
      await sendWorkerMessage(app, {
        t: 'op',
        id: `ai-count-extra-${i}`,
        method: 'ai.countTokens',
        model: `gemini-2.5-flash`,
        request: {
          contents: [{ role: 'user', parts: [{ text: `Batch prompt #${i}` }] }],
        },
      });
    }
    await expect(studio.locator('[data-pyric-ui="ai-logic-filters"]')).toBeVisible();

    // Outcome pill filters down to the 2 failed requests; search miss offers Reset filters.
    await studio
      .locator('.ai-logic__pills [data-pyric-segment]')
      .filter({ hasText: /Failed \/ blocked/i })
      .click();
    await expect(requestRows).toHaveCount(2);
    await studio.locator('.ai-logic__search').fill('no-such-model-xyz');
    await expect(studio.getByText('No failed or blocked requests match')).toBeVisible();
    await studio.getByRole('button', { name: 'Reset filters' }).click();
    await expect(requestRows).toHaveCount(10);

    // No horizontal overflow at tablet (768px) or mobile (390px).
    for (const width of [768, 390]) {
      await studio.setViewportSize({ width, height: 844 });
      const overflow = await studio.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, `overflow at ${width}px`).toBe(false);
    }

    // ConfirmDialog clears scripted queue with readable WCAG AA button and toast.
    await studio.setViewportSize({ width: 1440, height: 900 });
    await studio.locator('.ai-logic__tabs [data-pyric-segment]').filter({ hasText: 'Scripts' }).click();
    await studio.getByRole('button', { name: /Clear scripts/i }).click();
    const confirmBtn = studio.locator('[data-pyric-confirm-confirm]');
    await expect(confirmBtn).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-confirm-confirm]')).toBeGreaterThanOrEqual(4.5);
    await confirmBtn.click();
    await expect(studio.locator('[data-pyric-toast]')).toBeVisible();
    expect(await measureContrast(studio, '[data-pyric-toast-body]')).toBeGreaterThanOrEqual(4.5);
    await expect(studio.locator('[data-pyric-ui="ai-scripts-empty"]')).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
