// Each Storage bucket enforces the rules firebase.json deploys to it (#1313,
// ST-H2-2). This project's firebase.json deploys media.rules, which allows
// everything, to media-bucket, and storage.rules, which requires sign-in, to
// the app's default bucket demo-app.appspot.com. Production keeps one release
// per bucket, so an anonymous upload to the default bucket is denied, one to
// media-bucket is allowed, and one to a bucket nothing deploys to is denied,
// as production locks a new bucket. Every plane gets the same three answers:
// the page on the Node host, on the SharedWorker and in-page, a server script
// attached to the Node host, and a PYRIC_SANDBOX=local server script. On the
// Node host, `pyric rules set --service storage` is refused until a page has
// told the host the default bucket's name; after that it replaces the rules
// the default bucket enforces, and the page's next upload obeys them. Under
// `pyric sandbox --hosted --permissive`, a bucket nothing deploys to is open,
// as an RTDB instance without rules is, and deployed rules still decide.
// `pyric verify` replays the page's session, each bucket under its own rules,
// and `--rules storage:<bucket>=<path>` replaces one bucket's rules.
import assert from 'node:assert/strict';
import type { Page } from '@playwright/test';
import { scenario, sleep, type App, type DevServer } from '../driver.ts';

interface BucketUrlContract {
  defaultRefBucket: string;
  defaultRefString: string;
  ownGsRefBucket: string;
  defaultUploadBucket: string;
  defaultMetadataBucket: string;
  mediaUploadBucket: string;
  mediaMetadataBucket: string;
  crossUrlRefBucket: string;
  crossUrlSameStorage: boolean;
  crossUrlUploadBucket: string;
  crossUrlDownloadMetaBucket: string;
  crossUrlUndeployedCode: string;
  defaultDistinctFromOwnGs: boolean;
  mediaGsDistinctFromBare: boolean;
  invalidGsPathCode: string;
}

declare function uploadToEachBucket(path: string): Promise<string[]>;
declare function observeBucketUrlContract(path: string): Promise<BucketUrlContract>;

const EXPECTED = ['default storage/unauthorized', 'media ok', 'undeployed storage/unauthorized'];
const AFTER_RULES_SET = ['default ok', 'media ok', 'undeployed storage/unauthorized'];
// Permissive mode opens only a bucket nothing deploys rules to; the default
// bucket's storage.rules still deny an anonymous upload.
const PERMISSIVE = ['default storage/unauthorized', 'media ok', 'undeployed ok'];

function expectedContract(path: string): BucketUrlContract {
  return {
    defaultRefBucket: 'demo-app.appspot.com',
    defaultRefString: `gs://demo-app.appspot.com/${path}`,
    ownGsRefBucket: 'demo-app.appspot.com',
    defaultUploadBucket: 'demo-app.appspot.com',
    defaultMetadataBucket: 'demo-app.appspot.com',
    mediaUploadBucket: 'media-bucket',
    mediaMetadataBucket: 'media-bucket',
    crossUrlRefBucket: 'media-bucket',
    crossUrlSameStorage: true,
    crossUrlUploadBucket: 'media-bucket',
    crossUrlDownloadMetaBucket: 'media-bucket',
    crossUrlUndeployedCode: 'storage/unauthorized',
    defaultDistinctFromOwnGs: true,
    mediaGsDistinctFromBare: true,
    invalidGsPathCode: 'storage/invalid-default-bucket',
  };
}

/** True once `url` answers with a 2xx status. */
async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
}

type Plane = 'hosted' | 'shared-worker' | 'in-page';

/** The runtime status the served page publishes on `globalThis`. */
type RuntimeGlobal = { __pyricRuntime?: { getSnapshot(): { mode: string } } };

/** The plane the page's runtime reports it runs on, once it has started. */
async function runtimeMode(page: Page): Promise<string> {
  await page.waitForFunction(() => {
    const current = (globalThis as RuntimeGlobal).__pyricRuntime?.getSnapshot().mode;
    return current !== undefined && current !== 'starting';
  });
  return page.evaluate(() => (globalThis as RuntimeGlobal).__pyricRuntime?.getSnapshot().mode ?? 'none');
}

/** Upload from a new page, after checking it runs on `plane`. */
async function pageUploads(app: App, host: DevServer, plane: Plane, path: string): Promise<string[]> {
  const page: Page = await app.page(host.url);
  await page.waitForFunction(() => 'uploadToEachBucket' in window);
  assert.equal(await runtimeMode(page), plane);
  return page.evaluate((objectPath) => uploadToEachBucket(objectPath), path);
}

/** Observe `getStorage(app, bucketUrl?)` handle, ref, metadata, and error parity on `plane`. */
async function pageBucketUrlContract(app: App, host: DevServer, plane: Plane, path: string): Promise<BucketUrlContract> {
  const page: Page = await app.page(host.url);
  await page.waitForFunction(() => 'observeBucketUrlContract' in window);
  assert.equal(await runtimeMode(page), plane);
  return page.evaluate((objectPath) => observeBucketUrlContract(objectPath), path);
}

interface CapturedEvent { kind?: string; service?: string; path?: string }

/** Wait until the host's capture holds an upload at `path` on each of the three buckets. */
async function waitForCapture(app: App, path: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    let uploads: CapturedEvent[] = [];
    try {
      const capture = JSON.parse(app.readFile('.pyric/last-session.json')) as { events?: CapturedEvent[] };
      uploads = (capture.events ?? []).filter((event) => event.kind === 'operation' && event.service === 'storage' && event.path === path);
    } catch {
      // The host has not written the capture yet.
    }
    if (uploads.length >= 3) return;
    if (Date.now() > deadline) throw new Error(`.pyric/last-session.json has no upload at ${path} on each bucket after 15s`);
    await sleep(250);
  }
}

interface VerifyReport {
  results: Array<{ services: { storage?: { divergences: Array<{ kind: string; bucket?: string; path?: string }> } } }>;
}

/** Run `pyric verify --json` and return its exit code and each Storage divergence. */
async function verifyStorage(app: App, args: string[] = []): Promise<{ code: number | null; divergences: Array<{ kind: string; bucket?: string; path?: string }> }> {
  const result = await app.pyric(['verify', '--json', ...args]);
  const line = result.output.split('\n').find((text) => text.startsWith('{'));
  assert.ok(line !== undefined, result.output);
  const report = JSON.parse(line) as VerifyReport;
  const divergences = (report.results[0]?.services.storage?.divergences ?? []).map(({ kind, bucket, path }) => ({ kind, bucket, path }));
  return { code: result.code, divergences };
}

function assertServerOutput(output: string): void {
  for (const line of EXPECTED) assert.match(output, new RegExp(`^${line}$`, 'm'), output);
  const contractMatch = /^contract (\{.*\})$/m.exec(output);
  assert.ok(contractMatch !== null && contractMatch[1] !== undefined, output);
  const contractJson = contractMatch[1];
  const parsed = JSON.parse(contractJson) as BucketUrlContract;
  assert.deepEqual(parsed, expectedContract('public/server-contract.txt'));
}

function parsePrintedJson<T>(output: string): T {
  const printed = /^\{\n[\s\S]*?\n\}$/m.exec(output);
  assert.ok(printed, output);
  return JSON.parse(printed[0]) as T;
}

export default scenario(async (app) => {
  await app.step('with no dev server, the in-process sandbox enforces the default bucket\'s own rules', async () => {
    // .firebaserc names demo-app, so demo-app.appspot.com is the default
    // bucket, and storage.rules, not the first entry's media.rules, governs it.
    const args = ['rules', 'simulate', '--in-process', '--json', '--service', 'storage', '--operation', 'create', '--path', 'uploads/a.txt'];
    const result = await app.pyric(args);
    const simulated = parsePrintedJson<{ ok: boolean; data?: { allowed?: boolean } }>(result.output);
    assert.equal(simulated.ok, true, result.output);
    assert.equal(simulated.data?.allowed, false, result.output);
  });

  const host = await app.step('start the hosted dev server', () => app.devServer());
  const attached = { PYRIC_SANDBOX: `remote:${host.url}` };

  await app.step('pyric rules set for Storage is refused before a page names the default bucket', async () => {
    const result = await app.pyric(['rules', 'set', '--service', 'storage', '--rules-file', 'media.rules'], { env: attached });
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /"code": "default-bucket-name-unknown"/, result.output);
  });

  await app.step('a mistyped storageBucket script that runs first is denied without locking out the real default bucket (#1538)', async () => {
    const { output } = await app.serverScript('mistyped.mjs', [], { env: attached, timeoutMs: 60_000 });
    assert.match(output, /^mistyped storage\/unauthorized$/m, output);
    // Allow the host's 5s config-release grace to clear the exited script's mistyped appOptions.
    await sleep(5_250);
  });

  await app.step('the page on the Node host gets each bucket its own rules', async () => {
    assert.deepEqual(await pageUploads(app, host, 'hosted', 'hosted/a.txt'), EXPECTED);
  });

  await app.step('pyric verify replays each bucket under its own rules, and --rules storage:<bucket> replaces one', async () => {
    await waitForCapture(app, 'hosted/a.txt');
    assert.deepEqual(await verifyStorage(app), { code: 0, divergences: [] });
    // media-strict.rules requires sign-in, so the anonymous media upload is now denied.
    // The capture can record one upload as more than one operation, so the
    // divergences are compared as a set.
    const strict = await verifyStorage(app, ['--rules', 'storage:gs://media-bucket=media-strict.rules']);
    assert.equal(strict.code, 1);
    const distinct = [...new Set(strict.divergences.map((divergence) => JSON.stringify(divergence)))].map((text) => JSON.parse(text));
    assert.deepEqual(distinct, [{ kind: 'now-denied', bucket: 'media-bucket', path: 'hosted/a.txt' }]);
  });

  await app.step('a server script attached to the Node host gets each bucket its own rules', async () => {
    const { output } = await app.serverScript('upload.mjs', [], { env: attached, timeoutMs: 60_000 });
    assertServerOutput(output);
  });

  await app.step('the page on the Node host preserves bucket names, distinct handles, and bucketUrl validation', async () => {
    assert.deepEqual(await pageBucketUrlContract(app, host, 'hosted', 'public/hosted-contract.txt'), expectedContract('public/hosted-contract.txt'));
    await waitForCapture(app, 'public/hosted-contract.txt');
    assert.deepEqual(await verifyStorage(app), { code: 0, divergences: [] });
  });

  await app.step('pyric rules simulate --bucket and lint --bucket target each bucket\'s own rules on the Node host', async () => {
    const mediaSim = await app.pyric(
      ['rules', 'simulate', '--json', '--service', 'storage', '--bucket', 'media-bucket', '--operation', 'create', '--path', 'uploads/a.txt'],
      { env: attached },
    );
    assert.equal(mediaSim.code, 0, mediaSim.output);
    assert.equal(parsePrintedJson<{ ok: boolean; data?: { allowed?: boolean } }>(mediaSim.output).data?.allowed, true, mediaSim.output);

    const mediaGsSim = await app.pyric(
      ['rules', 'simulate', '--json', '--service', 'storage', '--bucket', 'gs://media-bucket', '--operation', 'create', '--path', 'uploads/a.txt'],
      { env: attached },
    );
    assert.equal(mediaGsSim.code, 0, mediaGsSim.output);
    assert.equal(parsePrintedJson<{ ok: boolean; data?: { allowed?: boolean } }>(mediaGsSim.output).data?.allowed, true, mediaGsSim.output);

    const defaultSim = await app.pyric(
      ['rules', 'simulate', '--json', '--service', 'storage', '--bucket', 'demo-app.appspot.com', '--operation', 'create', '--path', 'uploads/a.txt'],
      { env: attached },
    );
    assert.equal(defaultSim.code, 0, defaultSim.output);
    assert.equal(parsePrintedJson<{ ok: boolean; data?: { allowed?: boolean } }>(defaultSim.output).data?.allowed, false, defaultSim.output);

    const mediaLint = await app.pyric(
      ['rules', 'lint', '--json', '--service', 'storage', '--bucket', 'media-bucket'],
      { env: attached },
    );
    const lintData = parsePrintedJson<{ ok: boolean; data?: { issues?: Array<{ code: string }> } }>(mediaLint.output);
    assert.equal(lintData.ok, false, mediaLint.output);
    assert.ok(lintData.data?.issues?.some((issue) => issue.code === 'SEC-1'), mediaLint.output);
  });

  await app.step('pyric rules set replaces the default bucket\'s rules on the Node host, and an upload obeys them', async () => {
    // media.rules allows everything; it now governs the default bucket too.
    const result = await app.pyric(['rules', 'set', '--service', 'storage', '--rules-file', 'media.rules'], { env: attached });
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(await pageUploads(app, host, 'hosted', 'hosted/b.txt'), AFTER_RULES_SET);
  });

  await app.step('pyric storage --bucket selects named and default buckets on the Node host', async () => {
    const payload = Buffer.from('cli-media').toString('base64');
    const uploaded = await app.pyric([
      'storage', 'uploadBytes', '--json', '--bucket', 'gs://media-bucket', '--path', 'cli/media.txt', '--contentBase64', payload,
    ]);
    assert.equal(uploaded.code, 0, uploaded.output);

    const mediaMeta = await app.pyric([
      'storage', 'getMetadata', '--json', '--bucket', 'media-bucket', '--path', 'cli/media.txt',
    ]);
    assert.equal(mediaMeta.code, 0, mediaMeta.output);
    assert.match(mediaMeta.output, /"bucket": "media-bucket"/, mediaMeta.output);

    const defaultList = await app.pyric([
      'storage', 'listAll', '--json', '--bucket', 'demo-app.appspot.com', '--prefix', 'cli',
    ]);
    assert.equal(defaultList.code, 0, defaultList.output);
    assert.match(defaultList.output, /"items": \[\]/, defaultList.output);
  });

  await app.step('pyric rules set --bucket replaces only the named bucket\'s rules on the Node host', async () => {
    const tightened = await app.pyric(
      ['rules', 'set', '--service', 'storage', '--bucket', 'media-bucket', '--rules-file', 'media-strict.rules'],
      { env: attached },
    );
    assert.equal(tightened.code, 0, tightened.output);

    const mediaAfter = await app.pyric(
      ['rules', 'simulate', '--json', '--service', 'storage', '--bucket', 'media-bucket', '--operation', 'create', '--path', 'uploads/a.txt'],
      { env: attached },
    );
    assert.equal(mediaAfter.code, 0, mediaAfter.output);
    assert.equal(parsePrintedJson<{ ok: boolean; data?: { allowed?: boolean } }>(mediaAfter.output).data?.allowed, false, mediaAfter.output);

    const defaultAfter = await app.pyric(
      ['rules', 'simulate', '--json', '--service', 'storage', '--operation', 'create', '--path', 'uploads/a.txt'],
      { env: attached },
    );
    assert.equal(defaultAfter.code, 0, defaultAfter.output);
    assert.equal(parsePrintedJson<{ ok: boolean; data?: { allowed?: boolean } }>(defaultAfter.output).data?.allowed, true, defaultAfter.output);
  });

  const workerHost = await app.step('start a SharedWorker dev server', () =>
    app.devServer({ name: 'shared-worker-dev-server', env: { STORAGE_PER_BUCKET_PLANE: 'shared-worker' } }));

  await app.step('the page on the SharedWorker gets each bucket its own rules', async () => {
    assert.deepEqual(await pageUploads(app, workerHost, 'shared-worker', 'worker/a.txt'), EXPECTED);
    assert.deepEqual(await pageBucketUrlContract(app, workerHost, 'shared-worker', 'public/worker-contract.txt'), expectedContract('public/worker-contract.txt'));
  });

  await app.step('the in-page sandbox gets each bucket its own rules', async () => {
    const context = await app.browser();
    await context.addInitScript(() => {
      (globalThis as { __PYRIC_FORCE_INPAGE__?: boolean }).__PYRIC_FORCE_INPAGE__ = true;
    });
    assert.deepEqual(await pageUploads(app, workerHost, 'in-page', 'in-page/a.txt'), EXPECTED);
    assert.deepEqual(await pageBucketUrlContract(app, workerHost, 'in-page', 'public/in-page-contract.txt'), expectedContract('public/in-page-contract.txt'));
  });

  await app.step('a PYRIC_SANDBOX=local server script gets each bucket its own rules', async () => {
    const { output } = await app.serverScript('upload.mjs', [], { env: { PYRIC_SANDBOX: 'local' }, timeoutMs: 60_000 });
    assertServerOutput(output);
  });

  const permissiveHost = await app.step('start pyric sandbox --hosted --permissive', async () => {
    // One hosted sandbox owns a project's hosted state at a time.
    await host.process.stop();
    const port = await app.freePort();
    const url = `http://127.0.0.1:${port}`;
    const child = app.pyricProcess(['sandbox', '--hosted', '--permissive', '--no-open', '--no-run', '--host', '127.0.0.1', '--port', String(port)]);
    const deadline = Date.now() + 90_000;
    while (!(await answers(`${url}/__pyric/init.json`))) {
      if (!child.running) throw new Error(`pyric sandbox exited (code ${await child.exited}):\n${child.output}`);
      if (Date.now() > deadline) throw new Error(`pyric sandbox did not serve ${url}/__pyric/init.json within 90s`);
      await sleep(250);
    }
    return { url, port, process: child };
  });

  await app.step('in permissive mode a bucket with no rules deployed is open and deployed rules still decide', async () => {
    assert.deepEqual(await pageUploads(app, permissiveHost, 'hosted', 'permissive/a.txt'), PERMISSIVE);
  });
});
