import { expect, test } from '@playwright/test';

test('embedded docs archive serves HTML, clean Markdown twins, search index, redirects, and Studio Docs tab', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();

  // Direct archive access is blocked.
  expect((await context.request.get('/__pyric/ui/docs-archive.br')).status()).toBe(404);

  // HEAD /__pyric/ui/docs/index.json (Studio's useDocsAvailable probe) returns JSON.
  const headIdx = await context.request.head('/__pyric/ui/docs/index.json');
  expect(headIdx.status()).toBe(200);
  expect(headIdx.headers()['content-type']).toContain('application/json');

  // Directory 301 trailing-slash redirect works for archived docs pages.
  const redirect = await context.request.get('/__pyric/ui/docs/overview', { maxRedirects: 0 });
  expect(redirect.status()).toBe(301);
  expect(redirect.headers().location).toBe('/__pyric/ui/docs/overview/');

  // Archived HTML page renders cleanly in Chromium without 404 assets.
  const failedAssets: string[] = [];
  page.on('response', (res) => {
    if (res.url().includes('/__pyric/ui/') && res.status() >= 400) {
      failedAssets.push(`${res.status()} ${res.url()}`);
    }
  });
  const docRes = await page.goto('/__pyric/ui/docs/overview/');
  expect(docRes?.ok()).toBeTruthy();
  await expect(page.locator('h1').first()).toBeVisible();
  expect(failedAssets).toEqual([]);

  // Agent Markdown twin serves clean Markdown (including conformance compat pages).
  const overviewMd = await context.request.get('/__pyric/ui/docs/overview.md');
  expect(overviewMd.status()).toBe(200);
  expect(overviewMd.headers()['content-type']).toContain('text/markdown');
  expect(await overviewMd.text()).toContain('# ');

  const compatMd = await context.request.get('/__pyric/ui/docs/firestore-compat.md');
  expect(compatMd.status()).toBe(200);
  expect(compatMd.headers()['content-type']).toContain('text/markdown');
  const compatBody = await compatMd.text();
  expect(compatBody).toContain('| API | Category | Behavior | Status | Probe | # |');
  expect(compatBody).not.toContain('<details class="compat-row" data-status="conforms"');

  // Studio detects /docs/index.json and renders the Docs navigation link.
  await page.goto('/__pyric/ui/studio/');
  await expect(page.locator('a[href*="/__pyric/ui/docs"]').first()).toBeVisible({ timeout: 10_000 });

  await context.close();
});
