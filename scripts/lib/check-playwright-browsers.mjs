#!/usr/bin/env node
/**
 * Fast fail-early preflight verifying that Playwright's Chromium executable
 * required by `test/apps/run.ts` is installed before running expensive release
 * gates. Without this check, a missing `chromium` binary is only discovered
 * after `bun run test` and tarball packing have already run.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export async function checkPlaywrightBrowsers(
  loadPlaywright = async () => {
    const require = createRequire(import.meta.url);
    return require('@playwright/test');
  },
  pathExists = existsSync,
) {
  let pw;
  try {
    pw = await loadPlaywright();
  } catch (error) {
    return {
      ok: false,
      missing: [],
      error: `could not load @playwright/test: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const chromium = pw?.chromium;
  if (!chromium || typeof chromium.executablePath !== 'function') {
    return {
      ok: false,
      missing: [],
      error: '@playwright/test did not expose chromium.executablePath()',
    };
  }
  const fullPath = chromium.executablePath();
  const missing = [];
  if (!fullPath || !pathExists(fullPath)) {
    missing.push({ label: 'chromium', executablePath: fullPath || '(unresolved)' });
  }
  return { ok: missing.length === 0, missing };
}

async function main() {
  const result = await checkPlaywrightBrowsers();
  if (result.ok) {
    console.log('playwright browsers: chromium verified');
    return;
  }
  console.error('playwright browsers: missing required browser binary before app scenarios:');
  if (result.error) {
    console.error(`  - ${result.error}`);
  }
  for (const item of result.missing) {
    console.error(`  - ${item.label}: ${item.executablePath}`);
  }
  console.error('Install the matching browser before publishing: bunx playwright install chromium');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
