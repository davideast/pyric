// Two-page Chromium integration scenario for #1369:
// Page 1 calls disableNetwork, stages a write, sees a pending local snapshot,
// rejects cold offline getDoc and getDocFromServer/getDocsFromServer with
// unavailable, and keeps offline getDocs scoped to local cache; Page 2 does not
// see the write while Page 1 is offline, then sees it after Page 1 calls
// enableNetwork. Also checks post-terminate doc() construction on Page 1
// without affecting Page 2.
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

interface OfflineAppApi {
  seed(id: string, data: Record<string, unknown>): Promise<boolean>;
  readDoc(id: string): Promise<{
    exists: boolean;
    data: Record<string, unknown> | null;
    fromCache: boolean;
    hasPendingWrites: boolean;
  }>;
  goOfflineAndStageWrite(id: string, data: Record<string, unknown>): Promise<{
    coldDocCode: string | null;
    coldServerDocCode: string | null;
    coldServerQueryCode: string | null;
    coldQuerySize: number;
    writeSettled: boolean;
    latestEvent: {
      exists: boolean;
      data: Record<string, unknown> | null;
      fromCache: boolean;
      hasPendingWrites: boolean;
    } | null;
    localRead: {
      exists: boolean;
      data: Record<string, unknown> | null;
      fromCache: boolean;
      hasPendingWrites: boolean;
    };
    warmServerDocCode: string | null;
    offlineQueryIds: string[];
  }>;
  goOnlineAndFlush(): Promise<{
    writeSettled: boolean;
    latestEvent: {
      exists: boolean;
      data: Record<string, unknown> | null;
      fromCache: boolean;
      hasPendingWrites: boolean;
    } | null;
  }>;
  terminateAndCheckRefs(): Promise<{
    postPath: string;
    postReadCode: string | null;
  }>;
}

declare const offlineApp: OfflineAppApi;

export default scenario(async (app) => {
  const host = await app.step('start the dev server', () => app.devServer());

  const page1 = await app.step('open page 1', async () => {
    const page = await app.page(host.url);
    await page.waitForFunction(() => 'offlineApp' in window);
    return page;
  });

  const page2 = await app.step('open page 2', async () => {
    const page = await app.page(host.url);
    await page.waitForFunction(() => 'offlineApp' in window);
    return page;
  });

  await app.step('page 2 seeds a server-only document', async () => {
    await page2.evaluate(() => offlineApp.seed('serverOnly', { origin: 'page2' }));
  });

  await app.step('page 1 disables network, stages a write, and enforces offline cache isolation', async () => {
    const res = await page1.evaluate(() =>
      offlineApp.goOfflineAndStageWrite('offline1', { text: 'pending-from-page1' }),
    );
    assert.equal(res.coldDocCode, 'unavailable');
    assert.equal(res.coldServerDocCode, 'unavailable');
    assert.equal(res.coldServerQueryCode, 'unavailable');
    assert.equal(res.coldQuerySize, 0);
    assert.equal(res.writeSettled, false);
    assert.deepEqual(res.latestEvent, {
      exists: true,
      data: { text: 'pending-from-page1' },
      fromCache: true,
      hasPendingWrites: true,
    });
    assert.deepEqual(res.localRead, {
      exists: true,
      data: { text: 'pending-from-page1' },
      fromCache: true,
      hasPendingWrites: true,
    });
    assert.equal(res.warmServerDocCode, 'unavailable');
    assert.deepEqual(res.offlineQueryIds, ['offline1']);
  });

  await app.step('page 2 does not see page 1 offline write before reconnect', async () => {
    const snap = await page2.evaluate(() => offlineApp.readDoc('offline1'));
    assert.equal(snap.exists, false);
  });

  await app.step('page 1 enables network and flushes write to page 2', async () => {
    const flushed = await page1.evaluate(() => offlineApp.goOnlineAndFlush());
    assert.equal(flushed.writeSettled, true);
    assert.deepEqual(flushed.latestEvent, {
      exists: true,
      data: { text: 'pending-from-page1' },
      fromCache: false,
      hasPendingWrites: false,
    });

    const page2Snap = await page2.evaluate(() => offlineApp.readDoc('offline1'));
    assert.equal(page2Snap.exists, true);
    assert.deepEqual(page2Snap.data, { text: 'pending-from-page1' });
    assert.equal(page2Snap.fromCache, false);
    assert.equal(page2Snap.hasPendingWrites, false);
  });

  await app.step('page 1 terminate permits doc() construction while rejecting reads and leaving page 2 alive', async () => {
    const term = await page1.evaluate(() => offlineApp.terminateAndCheckRefs());
    assert.equal(term.postPath, 'items/after-terminate');
    assert.equal(term.postReadCode, 'failed-precondition');

    const page2StillAlive = await page2.evaluate(() => offlineApp.readDoc('offline1'));
    assert.equal(page2StillAlive.exists, true);
    assert.deepEqual(page2StillAlive.data, { text: 'pending-from-page1' });
  });
});
