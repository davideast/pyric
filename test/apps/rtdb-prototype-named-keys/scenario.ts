// Verifies that __proto__, prototype, and constructor keys are stored,
// validated by RTDB rules, and delivered through child_changed across the
// browser SharedWorker plane, the Node host plane, and a
// `node --import @pyric/cli/register` process (#1251, #2160).
import assert from 'node:assert/strict';
import { scenario, sleep } from '../driver.ts';

interface PageChecks {
  pathDeny: { allowed: boolean; code: string | null };
  pathAllow: { allowed: boolean };
  pathRead: unknown;
  pathHasOwnProto: boolean;
  pathProtoVal: unknown;
  valueAllow: { allowed: boolean };
  valueRead: unknown;
  patchDeny: { allowed: boolean; code: string | null };
  patchAllow: { allowed: boolean };
  patchRead: unknown;
  ctorDeny: { allowed: boolean; code: string | null };
  ctorAllow: { allowed: boolean };
  ctorRead: unknown;
  protoDeny: { allowed: boolean; code: string | null };
  protoAllow: { allowed: boolean };
  protoRead: unknown;
  prototypeClean: boolean;
}

interface ChildChangedRecord {
  key: string | null;
  hasProto: boolean;
  protoVal: unknown;
  x: unknown;
}

interface ServerKeysRead {
  exists: boolean;
  hasOwnProto: boolean;
  protoVal: unknown;
  ctorVal: unknown;
  prototypeVal: unknown;
  prototypeClean: boolean;
}

declare const repro: {
  runPageChecks(): Promise<PageChecks>;
  getChildChangedEvents(): ChildChangedRecord[];
  readServerKeys(): Promise<ServerKeysRead>;
};

function assertPageChecks(checks: PageChecks): void {
  assert.equal(checks.pathDeny.allowed, false);
  assert.equal(checks.pathDeny.code, 'PERMISSION_DENIED');
  assert.equal(checks.pathAllow.allowed, true);
  assert.equal(checks.pathRead, 1);
  assert.equal(checks.pathHasOwnProto, true);
  assert.equal(checks.pathProtoVal, 1);

  assert.equal(checks.valueAllow.allowed, true);
  assert.equal(checks.valueRead, null);

  assert.equal(checks.patchDeny.allowed, false);
  assert.equal(checks.patchDeny.code, 'PERMISSION_DENIED');
  assert.equal(checks.patchAllow.allowed, true);
  assert.equal(checks.patchRead, 2);

  assert.equal(checks.ctorDeny.allowed, false);
  assert.equal(checks.ctorDeny.code, 'PERMISSION_DENIED');
  assert.equal(checks.ctorAllow.allowed, true);
  assert.equal(checks.ctorRead, 3);

  assert.equal(checks.protoDeny.allowed, false);
  assert.equal(checks.protoDeny.code, 'PERMISSION_DENIED');
  assert.equal(checks.protoAllow.allowed, true);
  assert.equal(checks.protoRead, 4);

  assert.equal(checks.prototypeClean, true);
}

export default scenario(async (app) => {
  await app.step('SharedWorker page exercises r52 rules, storage, and #2160 child_changed', async () => {
    const swHost = await app.devServer({ name: 'SharedWorker dev server' });
    try {
      const page = await app.page(swHost.url);
      await page.waitForFunction(() => 'repro' in window, undefined, { timeout: 30_000 });
      const checks = await page.evaluate(() => repro.runPageChecks());
      assertPageChecks(checks);
      const changed = await page.evaluate(() => repro.getChildChangedEvents());
      assert.deepEqual(changed, [{ key: 'a', hasProto: true, protoVal: 5, x: 1 }]);
      await page.close();
    } finally {
      await swHost.process.stop();
    }
  });

  const hosted = await app.step('start the hosted Node dev server', () =>
    app.devServer({ name: 'Node host dev server', env: { SCENARIO_HOSTED: '1' } }));

  const hostedPage = await app.step('Node-hosted page exercises r52 rules, storage, and #2160 child_changed', async () => {
    const page = await app.page(hosted.url);
    await page.waitForFunction(() => 'repro' in window, undefined, { timeout: 30_000 });
    const checks = await page.evaluate(() => repro.runPageChecks());
    assertPageChecks(checks);
    const changed = await page.evaluate(() => repro.getChildChangedEvents());
    assert.deepEqual(changed, [{ key: 'a', hasProto: true, protoVal: 5, x: 1 }]);
    return page;
  });

  await app.step('registered Node process reads and writes prototype-named keys via client and admin SDKs', async () => {
    const { output } = await app.serverScript('server.mjs', [], {
      env: { PYRIC_SANDBOX: `remote:${hosted.url}` },
    });
    const match = output.match(/^RESULT (.*)$/m);
    assert.ok(match && match[1], `expected RESULT line in:\n${output}`);
    const parsed = JSON.parse(match[1]) as {
      pathProto: unknown;
      patchProto: unknown;
      ctorVal: unknown;
      prototypeVal: unknown;
      clientDenyCode: unknown;
      clientPathRead: unknown;
      prototypeClean: boolean;
    };
    assert.deepEqual(parsed, {
      pathProto: 1,
      patchProto: 2,
      ctorVal: 3,
      prototypeVal: 4,
      clientDenyCode: 'PERMISSION_DENIED',
      clientPathRead: 21,
      prototypeClean: true,
    });
  });

  await app.step('hosted page receives the Node server prototype-named writes and child_changed update', async () => {
    const deadline = Date.now() + 10_000;
    let changed: ChildChangedRecord[] = [];
    while (Date.now() < deadline) {
      changed = await hostedPage.evaluate(() => repro.getChildChangedEvents());
      if (changed.length >= 2) break;
      await sleep(50);
    }
    assert.deepEqual(changed, [
      { key: 'a', hasProto: true, protoVal: 5, x: 1 },
      { key: 'a', hasProto: true, protoVal: 99, x: 1 },
    ]);

    const readBack = await hostedPage.evaluate(() => repro.readServerKeys());
    assert.deepEqual(readBack, {
      exists: true,
      hasOwnProto: true,
      protoVal: 11,
      ctorVal: 12,
      prototypeVal: 13,
      prototypeClean: true,
    });
  });
});
