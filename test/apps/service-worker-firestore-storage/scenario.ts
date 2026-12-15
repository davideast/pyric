// Module Service Workers importing firebase/firestore and firebase/storage
// through the served aliases install without top-level await errors and read
// sandbox data cleanly in Chromium (#1070).
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

interface SwProbe {
  prepareSandbox(): Promise<{ firestoreSeeded: unknown }>;
  readFromFirestoreSw(): Promise<{ ok: boolean; exists?: boolean; data?: unknown; error?: string }>;
  readFromStorageSw(): Promise<{ ok: boolean; text?: string; contentType?: string; error?: string }>;
}
declare const swProbe: SwProbe;

export default scenario(async (app) => {
  const host = await app.step('start the Vite dev server with Firestore and Storage seed/rules', () => app.devServer());

  const page = await app.step('open the page and prepare sandbox data', async () => {
    const context = await app.browser();
    context.on('serviceworker', (worker) => {
      (app.browserLog as string[]).push(`[sw] ${worker.url()}`);
      worker.on('console', (msg) => (app.browserLog as string[]).push(`[sw console.${msg.type()}] ${msg.text()}`));
    });
    const page = await app.page(host.url);
    await page.waitForFunction(() => 'swProbe' in window, undefined, { timeout: 30_000 });
    const prepared = await page.evaluate(() => swProbe.prepareSandbox());
    assert.deepEqual(prepared.firestoreSeeded, { message: 'hello from firestore', count: 42 });
    return page;
  });

  await app.step('module Service Worker importing firebase/firestore installs and reads sandbox data', async () => {
    const result = await page.evaluate(() => swProbe.readFromFirestoreSw());
    assert.deepEqual(result, {
      ok: true,
      exists: true,
      data: { message: 'hello from firestore', count: 42 },
    });
  });

  await app.step('module Service Worker importing firebase/storage installs and reads sandbox data', async () => {
    const result = await page.evaluate(() => swProbe.readFromStorageSw());
    assert.deepEqual(result, {
      ok: true,
      text: 'hello from storage',
      contentType: 'text/plain',
    });
  });
});
