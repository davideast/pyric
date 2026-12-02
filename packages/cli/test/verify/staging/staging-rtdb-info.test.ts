import { describe, expect, it } from 'bun:test';
import {
  getAdminDatabase,
  getDatabase,
  onValue,
  ref,
  sandbox as rtdbSandbox,
} from 'pyric/database';
import { initializeSandbox, type SandboxEvent } from 'pyric/sandbox';
import { buildVerifyFixture, verifyFixture, type PyricVerifyFixture } from '../../../src/verify/index.js';
import { stagingMarker } from '../../../src/verify/staging/engine.js';
import { RtdbRestClient } from '../../../src/verify/staging/rest.js';
import { fakeRtdbRest } from './fake-rtdb-rest.js';

const RULES = {
  rules: {
    '.read': false,
    '.write': false,
    items: { $id: { '.read': 'auth != null' } },
  },
};
const ENROLLED = `${stagingMarker('demo-staging', new Date(0))}\n${JSON.stringify(RULES, null, 2)}`;
const DATABASE_URL = 'https://demo-verify.firebaseio.com';

describe('pyric verify replay with /.info/* listeners (#3511)', () => {
  it('replays a newly captured session containing /.info/* listeners across sandbox and staging without hitting REST /.info', async () => {
    const sandbox = initializeSandbox();
    rtdbSandbox.setRules(getDatabase(sandbox), RULES);
    const db = getDatabase(sandbox.withAuth({ uid: 'alice' }));

    const stopConnected = onValue(ref(db, '.info/connected'), () => {});
    const stopOffset = onValue(ref(db, '.info/serverTimeOffset'), () => {});
    const stopRoot = onValue(ref(db, '.info'), () => {});
    const stopUnknown = onValue(ref(db, '.info/nonexistent_key'), () => {});
    const stopItem = onValue(ref(db, 'items/a'), () => {});
    stopConnected();
    stopOffset();
    stopRoot();
    stopUnknown();
    stopItem();

    const fixture = JSON.parse(
      JSON.stringify(
        buildVerifyFixture({
          sandbox,
          rtdbRules: RULES,
          rtdbState: rtdbSandbox.snapshotState(getAdminDatabase(sandbox)),
        }),
      ),
    ) as PyricVerifyFixture;

    const fake = fakeRtdbRest({ rulesText: ENROLLED });
    const result = await verifyFixture(fixture, {
      rules: { rtdb: RULES },
      engines: ['sandbox', 'staging'],
      staging: {
        client: new RtdbRestClient(DATABASE_URL, async () => 'token', fake.fetch),
        projectId: 'demo-staging',
      },
    });

    expect(result.ok).toBe(true);
    expect(result.services.rtdb?.divergences ?? []).toEqual([]);
    expect(result.services.rtdb?.engines?.sandbox?.checkedEvents).toBe(1);
    expect(result.services.rtdb?.engines?.staging?.checkedEvents).toBe(1);
    expect(fake.requests.filter((req) => req.includes('/.info'))).toEqual([]);
  });

  it('replays a legacy captured listen event on /.info/serverTimeOffset without sending a REST GET', async () => {
    const sandbox = initializeSandbox();
    rtdbSandbox.setRules(getDatabase(sandbox), RULES);
    const fixture = JSON.parse(
      JSON.stringify(
        buildVerifyFixture({
          sandbox,
          rtdbRules: RULES,
          rtdbState: null,
        }),
      ),
    ) as PyricVerifyFixture;

    const legacyListen: SandboxEvent = {
      kind: 'operation',
      seq: 1,
      at: 1000,
      service: 'rtdb',
      method: 'listen',
      origin: 'listener',
      path: '/.info/serverTimeOffset',
      auth: null,
      result: 'allow',
      durationMs: 0,
    };
    fixture.events = [legacyListen];

    const fake = fakeRtdbRest({ rulesText: ENROLLED });
    const result = await verifyFixture(fixture, {
      rules: { rtdb: RULES },
      engines: ['sandbox', 'staging'],
      staging: {
        client: new RtdbRestClient(DATABASE_URL, async () => 'token', fake.fetch),
        projectId: 'demo-staging',
      },
    });

    expect(result.ok).toBe(true);
    expect(result.services.rtdb?.divergences ?? []).toEqual([]);
    expect(result.services.rtdb?.engines?.sandbox?.checkedEvents).toBe(1);
    expect(result.services.rtdb?.engines?.staging?.checkedEvents).toBe(1);
    expect(fake.requests.filter((req) => req.includes('/.info'))).toEqual([]);
  });
});
