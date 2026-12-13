// A server process started with `node --import @pyric/cli/register` and
// PYRIC_SANDBOX=remote:<Node host url> uses the client Firebase SDKs, as a
// script or a server-rendered route does (#1082). They reach the Node host
// with the process's own signed-in user, so the host's rules apply as in
// production: what they write is what firebase-admin and the page read, a
// path the rules deny for that user is denied, and an onDisconnect write runs
// once the process is gone. The services with no path to the host refuse.
// A process started before its host fails its first calls and reaches the
// host at its next call once the host is up, with no restart. A process whose
// host stops and comes back on another port finds it there through
// .pyric/serve.json, for the client SDKs as for firebase-admin, whether it
// discovers its host or names the url that went stale.
// Each process stays up only while its SDKs would hold a production process.
// A process started while the host is paused waits for it.
import assert from 'node:assert/strict';
import { scenario, sleep, type App } from '../driver.ts';

/** How long the host is paused: past two of discovery's one-second health probes. */
const HOST_STALL_MS = 2_500;

declare function readBack(): Promise<{
  database: unknown;
  firestore: unknown;
  aggregate: unknown;
  storageDeleteMissing: unknown;
  storageDeleteDeniedMissing: unknown;
  refusedEmptyInQuery: unknown;
  refusedFunctionWrite: unknown;
  aggregateSemantics: unknown;
}>;

type Outcome = { ok: true; value: unknown } | { ok: false; code: string | number | null; message: string };

function outcome(output: string, name: string): Outcome {
  const match = output.match(new RegExp(`^${name.replaceAll('.', '\\.')} (.*)$`, 'm'));
  assert.ok(match, `no ${name} line in:\n${output}`);
  return JSON.parse(match[1]) as Outcome;
}

function expectOk(output: string, name: string, value: unknown): void {
  assert.deepEqual(outcome(output, name), { ok: true, value }, `${name}:\n${output}`);
}

function expectCode(output: string, name: string, code: string | number, message?: RegExp): void {
  const result = outcome(output, name);
  assert.equal(result.ok, false, `${name} must fail:\n${output}`);
  if (result.ok) return;
  assert.equal(result.code, code, `${name}:\n${output}`);
  if (message !== undefined) assert.match(result.message, message);
}

const UNSUPPORTED = /^pyric: this client Firebase service does not reach the sandbox host from a server process .* See https:\/\/github\.com\/davideast\/pyric\/issues\/1082\.$/;

/** Runs lifetime.mjs for one case; `held` is whether the process was still up 3 s after its work. */
async function lifetime(app: App, env: Record<string, string>, which: string): Promise<boolean> {
  const { output } = await app.serverScript('lifetime.mjs', [which], { env, timeoutMs: 30_000 });
  assert.match(output, new RegExp(`^${which} done$`, 'm'), output);
  return /^held$/m.test(output);
}

export default scenario(async (app) => {
  const port = await app.freePort();
  const lateEnv = { PYRIC_SANDBOX: `remote:http://127.0.0.1:${port}` };
  const early = await app.step('a process started before the host fails its first calls', async () => {
    const early = app.serverProcess('late-host.mjs', [], { env: lateEnv });
    await early.waitForLog(/^late-host waiting$/m, { timeoutMs: 30_000 });
    assert.equal(outcome(early.output, 'before.database').ok, false, early.output);
    assert.equal(outcome(early.output, 'before.firestore').ok, false, early.output);
    return early;
  });

  const host = await app.step('start the Node host', () => app.devServer({ port }));
  const env = { PYRIC_SANDBOX: `remote:${host.url}` };

  await app.step('the same process reaches the host once it is up, with no restart', async () => {
    app.writeFile('late-host-go', '');
    await early.waitForLog(/^late-host done$/m, { timeoutMs: 30_000 });
    expectOk(early.output, 'after.database', 'after');
    expectOk(early.output, 'after.firestore', { at: 'after' });
  });

  const adminSeedOutput = await app.step('firebase-admin seeds the host', async () => {
    const { output } = await app.serverScript('admin.mjs', ['seed'], { env });
    expectOk(output, 'admin.seed.database', null);
    const firestoreSeed = outcome(output, 'admin.seed.firestore');
    assert.equal(firestoreSeed.ok, true, `admin.seed.firestore:\n${output}`);
    if (firestoreSeed.ok) {
      const result = firestoreSeed.value as {
        writeTime?: { type?: unknown; seconds?: unknown; nanoseconds?: unknown };
      } | null;
      assert.notEqual(result, null, output);
      assert.equal(result?.writeTime?.type, 'firestore/timestamp/1.0', output);
      assert.equal(typeof result?.writeTime?.seconds, 'number', output);
      assert.equal(typeof result?.writeTime?.nanoseconds, 'number', output);
    }
    return output;
  });

  await app.step('firebase-admin bulkWriter seeds a document on the host and reads it back', async () => {
    expectOk(adminSeedOutput, 'admin.seed.bulkWriter', {
      seenPaths: ['adminBulkWriter/fromBulkWriter', 'adminBulkWriter/fromBulkWriter'],
      hasWriteTimes: true,
      duplicateErrorShape: {
        isError: true,
        code: 6,
        path: 'adminBulkWriter/fromBulkWriter',
        operationType: 'create',
        failedAttempts: 1,
      },
      closeIdempotent: true,
      postCloseFlushThrewSync: true,
    });
    const { output } = await app.serverScript('admin.mjs', [], { env });
    expectOk(output, 'admin.bulkWriter', { seededBy: 'bulkWriter', step: 2 });
  });

  const client = await app.step('the client SDKs run in a registered server process and it exits on its own', async () => {
    const { output } = await app.serverScript('client.mjs', [], { env, timeoutMs: 30_000 });
    assert.match(output, /^client done$/m, output);
    return output;
  });

  await app.step('an upload issued before the connection attached went over the byte route', () => {
    expectOk(client, 'storage.upload', 'server/client.txt');
    expectOk(client, 'storage.url', '/__pyric/storage/v0/b/demo-app.appspot.com/o/server%2Fclient.txt');
    expectCode(client, 'storage.deleteMissing', 'storage/object-not-found');
    expectCode(client, 'storage.deleteDeniedMissing', 'storage/unauthorized');
  });

  await app.step('a resumable upload canceled after its last slice leaves no object once it rejects', () => {
    expectOk(client, 'storage.cancelAfterLastSlice', { rejected: 'storage/canceled', readBack: 'storage/object-not-found' });
  });

  await app.step('RTDB and Firestore read and write the host', () => {
    expectOk(client, 'database.set', null);
    expectOk(client, 'database.get', 'from admin');
    expectOk(client, 'database.connected', true);
    expectOk(client, 'database.reconnectAfterOnDisconnectRemoveTxn', {
      committed: true,
      value: 1,
      sawStaleValue: false,
    });
    expectOk(client, 'firestore.setDoc', null);
    expectOk(client, 'firestore.getDoc', { from: 'admin' });
    expectCode(
      client,
      'firestore.refusedEmptyInQuery',
      'invalid-argument',
      /^Invalid Query\. A non-empty array is required for 'in' filters\.$/,
    );
    expectOk(client, 'firestore.refusedFunctionWrite', {
      threw: true,
      code: 'invalid-argument',
      message: 'Function setDoc() called with invalid data. Unsupported field value: a function (found in field f in document server/invalid-fn)',
    });
  });

  await app.step('getAggregateFromServer aggregates over the host', () => {
    expectOk(client, 'firestore.aggregate', { n: 3 });
    expectOk(client, 'firestore.aggregateSemantics', {
      countAndSumY: { n: 2, sy: 16 },
      nan: { s: 'NaN', a: 'NaN', n: 3 },
      inf: { s: 'Infinity', a: 'Infinity', n: 2 },
    });
    expectOk(client, 'firestore.unconfiguredTwoRange', {
      first: ['q', 'p'],
      second: ['q', 'p'],
      multi: { n: 1, sx: 1, sy: 10 },
    });
    const hostWarnings = host.process.output.split('\n').filter((line) => line.includes('requires an index in production'));
    assert.equal(hostWarnings.filter((line) => line.includes('"twoRange"')).length, 1, host.process.output);
    assert.equal(hostWarnings.filter((line) => line.includes('"sparse"')).length, 1, host.process.output);
    assert.ok(hostWarnings.every((line) => line.includes('pyric firestore indexes generate')), host.process.output);
  });

  await app.step('hosted Firestore warmed-cache merges and removed serverTimestamps match sandbox parity', () => {
    expectOk(client, 'firestore.warmedCacheMerge', {
      snap: {
        type: 'custom',
        label: 'merged',
        meta: { a: 1, b: 2 },
        stampedSeconds: 1_600_000_000,
        stampedNanos: 999_999_000,
      },
      errorCode: 'permission-denied',
    });
    expectOk(client, 'firestore.removedServerTimestamp', {
      id: 'b',
      isTimestamp: true,
    });
  });

  await app.step("the host's rules apply as the process's signed-in user", () => {
    assert.equal(outcome(client, 'auth.createUser').ok, true, client);
    expectOk(client, 'database.ownPath', null);
    expectCode(client, 'database.otherPath', 'PERMISSION_DENIED');
    const revokedTxn = outcome(client, 'database.revokedWarmCreateOnlyTxn');
    assert.deepEqual(
      revokedTxn,
      { ok: false, code: null, message: 'permission_denied' },
      `database.revokedWarmCreateOnlyTxn:\n${client}`,
    );
    expectOk(client, 'firestore.liveListenerIncrementCache', {
      docs: [{ label: 'pinned', n: 2 }],
      errorCode: 'permission-denied',
    });
  });

  await app.step('a canceled upload leaves no object under rules that allow its create and deny every delete', () => {
    expectOk(client, 'storage.cancelCreateOnly', { rejected: 'storage/canceled', readBack: 'storage/object-not-found' });
  });

  await app.step('a canceled upload over an existing object keeps the earlier object and its metadata', () => {
    expectOk(client, 'storage.cancelOverwrite', {
      rejected: 'storage/canceled', text: 'v1', customMetadata: { version: 'one' }, sameGeneration: true,
    });
  });

  await app.step('services with no path to the host refuse with failed-precondition, an unconfigured callable answers not-found, and an unserved firebase/* subpath stops', () => {
    expectCode(client, 'ai', 'failed-precondition', UNSUPPORTED);
    expectCode(client, 'messaging', 'failed-precondition', UNSUPPORTED);
    expectCode(client, 'functions', 'functions/not-found');
    expectCode(
      client,
      'installations',
      'PYRIC_REAL_SDK_STOPPED',
      /pyric serves no firebase\/\* import for 'firebase\/installations'.*firebase\/firestore/s,
    );
  });

  await app.step('firebase-admin on the host reads what the client SDKs wrote, and the onDisconnect ran', async () => {
    const { output: cjs } = await app.serverScript('client.cjs', [], { env });
    expectOk(cjs, 'cjs.database', null);
    expectOk(cjs, 'cjs.firestore', null);
    expectCode(
      cjs,
      'cjs.installations',
      'PYRIC_REAL_SDK_STOPPED',
      /pyric serves no firebase\/\* import for 'firebase\/installations'.*firebase\/firestore/s,
    );
    const { output } = await app.serverScript('admin.mjs', [], { env });
    expectOk(output, 'admin.database', 'from client sdk');
    expectOk(output, 'admin.firestore', { from: 'client sdk' });
    expectOk(output, 'admin.auth', 'node@example.com');
    expectOk(output, 'admin.auth.exports', {
      authInstance: true,
      recordInstance: true,
      errorInstance: true,
    });
    expectOk(output, 'admin.ownPath', 'mine');
    expectOk(output, 'admin.otherPath', null);
    expectOk(output, 'admin.presence', 'gone');
    expectOk(output, 'admin.storage', 'from client sdk');
    expectOk(output, 'admin.cjs', 'from require');
  });

  await app.step('firebase-admin Query count, select, cursors, offset, stream, and listDocuments match production shapes on the host', async () => {
    const { output } = await app.serverScript('admin-query.mjs', [], { env });
    expectOk(output, 'admin.query.count', {
      data: { count: 3 },
      readTimeIsNumber: true,
      queryMatches: true,
      selfEqual: true,
    });
    expectOk(output, 'admin.query.select', {
      size: 3,
      empty: false,
      hasReadTime: true,
      docs: [
        { id: 'a', exists: true, data: { label: 'alpha' }, secret: null },
        { id: 'b', exists: true, data: { label: 'beta' }, secret: null },
        { id: 'c', exists: true, data: { label: 'gamma' }, secret: null },
      ],
    });
    expectOk(output, 'admin.query.cursor', {
      size: 1,
      empty: false,
      ids: ['b'],
      firstData: { rank: 20, label: 'beta', secret: 's2' },
      hasDocTimestamps: true,
    });
    expectOk(output, 'admin.query.offset', {
      size: 2,
      ids: ['b', 'c'],
      offsetCount: { count: 2 },
    });
    expectOk(output, 'admin.query.stream', {
      isReadable: true,
      eventIds: ['a', 'b', 'c'],
      asyncIterIds: ['a', 'b', 'c'],
      allSnapsHaveRefAndReadTime: true,
    });
    expectOk(output, 'admin.query.discoveryAndDeferred', {
      listedIds: ['a', 'b', 'c', 'phantom'],
      existsById: { a: true, b: true, c: true, phantom: false },
      convertedBeta: 'BETA:20',
      deferredName: 'PyricDeferredApiError',
    });
  });

  await app.step('the page on the host reads what the server process wrote, and aggregates over it', async () => {
    const page = await app.page(host.url);
    await page.waitForFunction(() => 'readBack' in window);
    assert.deepEqual(await page.evaluate(() => readBack()), {
      database: 'from client sdk',
      firestore: { from: 'client sdk' },
      aggregate: { n: 4 },
      storageDeleteMissing: 'storage/object-not-found',
      storageDeleteDeniedMissing: 'storage/unauthorized',
      refusedEmptyInQuery: {
        threw: true,
        code: 'invalid-argument',
        message: "Invalid Query. A non-empty array is required for 'in' filters.",
      },
      refusedFunctionWrite: {
        threw: true,
        code: 'invalid-argument',
        message: 'Function setDoc() called with invalid data. Unsupported field value: a function (found in field f in document server/invalid-fn)',
      },
      aggregateSemantics: {
        countAndSumY: { n: 2, sy: 16 },
        nan: { s: 'NaN', a: 'NaN', n: 3 },
        inf: { s: 'Infinity', a: 'Infinity', n: 2 },
      },
    });
  });

  await app.step('an app with other options gets its calls rejected, and nothing throws past them', async () => {
    const { output } = await app.serverScript('client.cjs', ['other-config'], { env });
    expectCode(output, 'cjs.database', 'app/multiple-configs-not-supported');
    expectCode(output, 'cjs.firestore', 'app/multiple-configs-not-supported');
  });

  await app.step('a process stays up only while its SDKs would hold it in production', async () => {
    assert.equal(await lifetime(app, env, 'storage'), false, 'a finished upload holds nothing');
    assert.equal(await lifetime(app, env, 'firestore'), false, 'a finished Firestore write does not hold the process');
    assert.equal(await lifetime(app, env, 'listener'), true, 'an open Firestore listener holds it');
    assert.equal(await lifetime(app, env, 'rtdb'), true, 'RTDB holds it until goOffline() or deleteApp()');
    assert.equal(await lifetime(app, env, 'offline'), false, 'goOffline() releases it');
  });

  await app.step('a process started while its host is busy waits for it instead of calling it stale', async () => {
    // A busy host answers nothing for longer than discovery's one-second
    // health probe, twice over. Its pointer still names a running process, so
    // the host is not gone (#1527).
    const pid = host.process.pid;
    assert.ok(pid !== undefined, 'the dev server has no pid');
    const resumeHost = (): void => {
      try {
        process.kill(pid, 'SIGCONT');
      } catch (error) {
        const isGone = (error as NodeJS.ErrnoException).code === 'ESRCH';
        if (!isGone) throw error;
      }
    };
    process.kill(pid, 'SIGSTOP');
    let output: string;
    try {
      const run = app.serverScript('busy-host.mjs', [], { env, timeoutMs: 30_000 });
      run.catch(() => undefined);
      await sleep(HOST_STALL_MS);
      resumeHost();
      output = (await run).output;
    } finally {
      resumeHost();
    }
    assert.doesNotMatch(output, /is stale/, output);
    expectOk(output, 'busy.listener', null);
  });

  // One process finds its host through .pyric/serve.json; the other names the
  // first host's url, which goes stale when the host moves.
  const movers = await app.step('processes that discover their host, or name its url, write through it', async () => {
    const movers = {
      discovers: app.serverProcess('host-move.mjs', ['discovers'], { env: { PYRIC_SANDBOX: 'remote' } }),
      names: app.serverProcess('host-move.mjs', ['names'], { env: { PYRIC_SANDBOX: `remote:${host.url}` } }),
    };
    for (const mover of Object.values(movers)) {
      await mover.waitForLog(/^host-move waiting$/m, { timeoutMs: 30_000 });
      expectOk(mover.output, 'first.database', 'first');
      expectOk(mover.output, 'first.firestore', { at: 'first' });
      expectOk(mover.output, 'first.admin', 'first');
    }
    return movers;
  });

  const moved = await app.step('stop the host and start it again on another port', async () => {
    await host.process.stop();
    const moved = await app.devServer({ name: 'moved dev server', port: await app.freePort() });
    assert.notEqual(moved.port, port);
    const pointer = JSON.parse(app.readFile('.pyric/serve.json')) as { port: number };
    assert.equal(pointer.port, moved.port, '.pyric/serve.json names the moved host');
    return moved;
  });

  await app.step('the same processes reach the moved host, client SDKs and firebase-admin alike', async () => {
    app.writeFile('host-move-go', '');
    for (const mover of Object.values(movers)) {
      await mover.waitForLog(/^host-move done$/m, { timeoutMs: 60_000 });
      expectOk(mover.output, 'moved.admin', 'moved');
      expectOk(mover.output, 'moved.database', 'moved');
      expectOk(mover.output, 'moved.firestore', { at: 'moved' });
    }
  });

  await app.step('the process naming the stale url says once that it uses the moved host', () => {
    const stale = `PYRIC_SANDBOX=remote:${host.url} is stale`;
    const notices = movers.names.output.split('\n').filter((line) => line.includes(stale));
    assert.equal(notices.length, 1, movers.names.output);
    const firstNotice = notices[0];
    assert.ok(firstNotice !== undefined && firstNotice.includes(`:${moved.port}`), movers.names.output);
  });

  await app.step('configured firestore.indexes.json fails missing composites and hot-reloads new indexes on the host', async () => {
    await moved.process.stop();
    app.writeFile('firebase.json', JSON.stringify({
      database: { rules: 'database.rules.json' },
      firestore: { rules: 'firestore.rules', indexes: 'firestore.indexes.json' },
      storage: { rules: 'storage.rules' },
    }, null, 2));
    app.writeFile('firestore.indexes.json', JSON.stringify({ indexes: [], fieldOverrides: [] }, null, 2));
    const indexed = await app.devServer({ name: 'indexed dev server', port: await app.freePort() });
    const indexedEnv = { PYRIC_SANDBOX: `remote:${indexed.url}` };
    const { output: missing } = await app.serverScript('missing-index.mjs', [], { env: indexedEnv, timeoutMs: 30_000 });
    expectOk(missing, 'index.control', ['q', 'p']);
    expectCode(missing, 'index.twoRange', 'failed-precondition', /requires an index/i);
    expectCode(missing, 'index.multiAgg', 'failed-precondition', /requires an index/i);
    expectCode(missing, 'index.adminTwoRange', 9, /FAILED_PRECONDITION.*requires an index/i);

    app.writeFile('firestore.indexes.json', JSON.stringify({
      indexes: [{
        collectionGroup: 'twoRange',
        queryScope: 'COLLECTION',
        fields: [{ fieldPath: 'a', order: 'ASCENDING' }, { fieldPath: 'b', order: 'ASCENDING' }],
      }],
      fieldOverrides: [],
    }, null, 2));
    await indexed.process.waitForLog(/firestore indexes reloaded/i, { timeoutMs: 10_000 });
    const { output: covered } = await app.serverScript('missing-index.mjs', [], { env: indexedEnv, timeoutMs: 30_000 });
    expectOk(covered, 'index.twoRange', ['q', 'p']);
    expectOk(covered, 'index.multiAgg', { sa: 3, sb: 3 });
    expectOk(covered, 'index.adminTwoRange', ['q', 'p']);
  });
});
