// Verifies firebase/storage getBlob(ref, maxDownloadSize?) in Chromium across
// the hosted HTTP byte route, SharedWorker, and in-page sandbox planes against
// the captured storage-getblob-roundtrip-and-cap contract (storage#58, #59, #60):
//   - unbounded reads preserve metadata contentType, including exact text/plain
//     and the application/octet-stream default for untyped uploads;
//   - every capped read (0, under, exact, above) matches getBytes and clears
//     Blob.type to "", while an explicit undefined cap stays unbounded;
//   - missing paths reject asynchronously with storage/object-not-found.
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

declare function runGetBlobCheck(prefix: string): Promise<unknown>;

const EXPECTED = {
  typedImage: {
    storedContentType: 'image/png',
    size: 8,
    type: 'image/png',
    isBlob: true,
  },
  typedText: {
    storedContentType: 'text/plain',
    size: 10,
    type: 'text/plain',
    isBlob: true,
  },
  defaultContentType: {
    storedContentType: 'application/octet-stream',
    size: 4,
    type: 'application/octet-stream',
    isBlob: true,
  },
  untypedBlobUpload: {
    size: 3,
    type: 'application/octet-stream',
  },
  explicitUndefined: {
    size: 16,
    type: 'application/octet-stream',
  },
  caps: {
    unbounded: { size: 16, type: 'application/octet-stream', bytesMatchGetBytes: true },
    zero: { size: 0, type: '', bytesMatchGetBytes: true },
    truncated: { size: 6, type: '', bytesMatchGetBytes: true },
    exact: { size: 16, type: '', bytesMatchGetBytes: true },
    above: { size: 16, type: '', bytesMatchGetBytes: true },
  },
  missing: { threw: true, sync: false, code: 'storage/object-not-found' },
  missingWithCap: { threw: true, sync: false, code: 'storage/object-not-found' },
};

export default scenario(async (app) => {
  const hosted = await app.step('start the hosted dev server', () => app.devServer());

  await app.step('hosted page matches getBlob type, cap, and missing-path contract', async () => {
    const page = await app.page(hosted.url);
    await page.waitForFunction(() => 'runGetBlobCheck' in window);
    const actual = await page.evaluate(() => runGetBlobCheck('hosted'));
    assert.deepEqual(actual, EXPECTED);
    await page.close();
  });

  const workerHost = await app.step('start the SharedWorker dev server', () =>
    app.devServer({
      name: 'shared-worker-dev-server',
      env: { STORAGE_GETBLOB_PLANE: 'shared-worker' },
    }));

  await app.step('SharedWorker page matches getBlob type, cap, and missing-path contract', async () => {
    const page = await app.page(workerHost.url);
    await page.waitForFunction(() => 'runGetBlobCheck' in window);
    const actual = await page.evaluate(() => runGetBlobCheck('worker'));
    assert.deepEqual(actual, EXPECTED);
    await page.close();
  });

  await app.step('in-page sandbox matches getBlob type, cap, and missing-path contract', async () => {
    const context = await app.browser();
    await context.addInitScript(() => {
      (globalThis as { __PYRIC_FORCE_INPAGE__?: boolean }).__PYRIC_FORCE_INPAGE__ = true;
    });
    const page = await app.page(workerHost.url);
    await page.waitForFunction(() => 'runGetBlobCheck' in window);
    const actual = await page.evaluate(() => runGetBlobCheck('in-page'));
    assert.deepEqual(actual, EXPECTED);
    await page.close();
  });
});
