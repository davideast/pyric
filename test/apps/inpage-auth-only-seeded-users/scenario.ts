// In Chromium with SharedWorker removed, an app importing only firebase/app
// and firebase/auth runs the in-page runtime and sees the project's seeded
// users (#1070).
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

interface AuthProbe {
  runtimeMode(): string | null;
  initialUid(): Promise<string | null>;
  signInSeeded(email: string, password: string): Promise<{
    uid: string;
    email: string | null;
    displayName: string | null;
  }>;
}
declare const authProbe: AuthProbe;

export default scenario(async (app) => {
  const host = await app.step('start the Vite dev server with seeded auth users', () => app.devServer());

  const page = await app.step('open the auth-only page in Chromium with SharedWorker removed', async () => {
    const page = await (await app.browser()).newPage();
    const log = app.browserLog as string[];
    page.on('console', (message) => log.push(`[page console.${message.type()}] ${message.text()}`));
    page.on('pageerror', (error) => log.push(`[page error] ${error.stack ?? error.message}`));
    await page.addInitScript(() => {
      delete (globalThis as { SharedWorker?: unknown }).SharedWorker;
    });
    await page.goto(host.url);
    await page.waitForFunction(() => 'authProbe' in window, undefined, { timeout: 30_000 });
    return page;
  });

  await app.step('in-page fallback runs and signs in the seeded user', async () => {
    assert.equal(await page.evaluate(() => authProbe.runtimeMode()), 'in-page');
    assert.equal(await page.evaluate(() => authProbe.initialUid()), null);
    const signedIn = await page.evaluate(() => authProbe.signInSeeded('alice@example.com', 'alice-password'));
    assert.deepEqual(signedIn, {
      uid: 'seeded-alice',
      email: 'alice@example.com',
      displayName: 'Alice Seeded',
    });
  });
});
