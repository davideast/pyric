// A page on the in-page sandbox, with persisted state, holds two sessions of
// one account in two Firebase apps, standing in for a laptop and a phone. The
// phone changes the password, which in production revokes the laptop's
// refresh token: the account's revocation time (`validSince`) moves past the
// laptop's sign-in, and a reload does not undo it. After the page reloads, the
// laptop's forced refresh fails with auth/user-token-expired and signs it
// out, while the phone, which made the change, keeps refreshing (#2018).
//
// The in-page sandbox used to persist the accounts but not their revocation
// times or the sessions' sign-in times, so the reloaded laptop refreshed again.
import assert from 'node:assert/strict';
import type { Response } from '@playwright/test';
import { scenario } from '../driver.ts';

interface Refreshed { code: string | null; currentUid: string | null }
interface Devices {
  restored(): Promise<{ laptop: string | null; phone: string | null }>;
  signInBoth(email: string, password: string): Promise<string>;
  changePasswordOnPhone(newPassword: string): Promise<void>;
  refreshLaptop(): Promise<Refreshed>;
  refreshPhone(): Promise<Refreshed>;
}
declare const devices: Devices;

const EMAIL = 'two-devices@example.com';
const INITIAL_PASSWORD = 'initial-secret-pw';
const CHANGED_PASSWORD = 'changed-secret-pw';
const SAVE_TIMEOUT_MS = 30_000;

/**
 * Matches a `/__pyric/state` save whose body contains `needle`, so a delayed
 * auto-flush from startup or sign-in cannot satisfy the password-change wait.
 */
function isStateSaveWith(section: 'firestore' | 'auth', needle: string): (response: Response) => boolean {
  return (response) =>
    response.url().includes(`/__pyric/state?section=${section}`)
    && response.request().method() === 'POST'
    && (response.request().postData()?.includes(needle) ?? false);
}

export default scenario(async (app) => {
  const host = await app.step('start the dev server with persisted state', () => app.devServer());

  const page = await app.step('open the page on the in-page sandbox', async () => {
    const page = await (await app.browser()).newPage();
    const log = app.browserLog as string[];
    page.on('console', (message) => log.push(`[page console.${message.type()}] ${message.text()}`));
    page.on('pageerror', (error) => log.push(`[page error] ${error.stack ?? error.message}`));
    await page.addInitScript(() => { (globalThis as { __PYRIC_FORCE_INPAGE__?: boolean }).__PYRIC_FORCE_INPAGE__ = true; });
    await page.goto(host.url);
    await page.waitForFunction(() => 'devices' in window, undefined, { timeout: 30_000 });
    return page;
  });

  const { uid, signedInSecond } = await app.step('the laptop and the phone sign in to one account', async () => {
    const stateSaved = page.waitForResponse(isStateSaveWith('firestore', INITIAL_PASSWORD), { timeout: SAVE_TIMEOUT_MS });
    const accountsSaved = page.waitForResponse(isStateSaveWith('auth', INITIAL_PASSWORD), { timeout: SAVE_TIMEOUT_MS });
    const result = await page.evaluate(
      async ([email, password]) => ({
        uid: await devices.signInBoth(email, password),
        signedInSecond: Math.floor(Date.now() / 1000),
      }),
      [EMAIL, INITIAL_PASSWORD] as const,
    );
    assert.ok((await stateSaved).ok(), 'the sign-in state save failed');
    assert.ok((await accountsSaved).ok(), 'the sign-in accounts save failed');
    return result;
  });

  await app.step('the phone changes the password, and the state is saved', async () => {
    // Production stores a revocation on a whole second, so a session signed in during that second stays valid.
    await page.waitForFunction((second) => Math.floor(Date.now() / 1000) > second, signedInSecond, { polling: 50, timeout: 10_000 });
    // The sandbox's saved state (revocation history and session times included)
    // is the `firestore` section; also drain the serialized `auth` flush so
    // reload cannot race an in-flight write.
    const stateSaved = page.waitForResponse(isStateSaveWith('firestore', CHANGED_PASSWORD), { timeout: SAVE_TIMEOUT_MS });
    const accountsSaved = page.waitForResponse(isStateSaveWith('auth', CHANGED_PASSWORD), { timeout: SAVE_TIMEOUT_MS });
    await page.evaluate((password) => devices.changePasswordOnPhone(password), CHANGED_PASSWORD);
    assert.ok((await stateSaved).ok(), 'the state save failed');
    assert.ok((await accountsSaved).ok(), 'the accounts save failed');
  });

  await app.step('after a reload, both apps restore their sessions', async () => {
    await page.reload();
    await page.waitForFunction(() => 'devices' in window, undefined, { timeout: 30_000 });
    assert.deepEqual(await page.evaluate(() => devices.restored()), { laptop: uid, phone: uid });
  });

  await app.step("the laptop's forced refresh fails with auth/user-token-expired and signs it out", async () => {
    assert.deepEqual(await page.evaluate(() => devices.refreshLaptop()), { code: 'auth/user-token-expired', currentUid: null });
  });

  await app.step('the phone, which changed the password, keeps refreshing', async () => {
    assert.deepEqual(await page.evaluate(() => devices.refreshPhone()), { code: null, currentUid: uid });
  });
});
