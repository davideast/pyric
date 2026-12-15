import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { initializeSandbox } from 'pyric/sandbox';
import { captureCheckpoint } from 'pyric/sandbox/checkpoints';
import { emitSandboxEvent, makeServiceMutationEvent } from 'pyric/sandbox/internal';
import { getFunctionsStore, notifyFunctionsExecutionRecorded } from 'pyric/functions/internal';
import { createHostedRuntime } from '../../../src/serve/hosted/runtime.js';
import { createHostedPersistence } from '../../../src/serve/hosted/persistence.js';
import { HOSTED_REPRO_PATH } from '../../../src/serve/hosted/method-protocol.js';
import { parseArgs } from '../../../src/cli/parse-args.js';
import { runServeReproCapture, runServeReproReplay } from '../../../src/cli/serve-repro.js';
import { parseRepro, REPRO_SCHEMA, replayRepro } from '../../../src/serve/repro/index.js';
import type { BridgeMessage } from '../../../src/bridge/protocol.js';
import type { InitPayload } from '../../../src/serve/init-payload.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';

type Res = Extract<OutboundMessage, { t: 'res' }>;
type Snap = Extract<OutboundMessage, { t: 'snap' }>;

const encodePart = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url');
const FAKE_UPSTREAM_APP_CHECK_JWT = [
  encodePart({ alg: 'RS256', kid: 'upstream-prod-key-99', typ: 'JWT' }),
  encodePart({
    iss: 'https://firebaseappcheck.googleapis.com/123456789012',
    sub: '1:123456789012:web:demoapp',
    aud: ['projects/123456789012', 'projects/demo-proj'],
    iat: 1_790_000_000,
    exp: 1_990_000_000,
    jti: 'upstream-real-secret-jti-0001',
  }),
  'dXBzdHJlYW0tc2lnbmF0dXJlLWJ5dGVz',
].join('.');

async function makeHostedDriver(
  directory: string,
  options: { messaging?: boolean; reproWindow?: number; projectId?: string } = {},
) {
  mkdirSync(directory, { recursive: true });
  const payload: InitPayload = {
    rules: null,
    rulesHash: null,
    storageRules: null,
    storageRulesHash: null,
    databaseInstances: {
      defaultInstance: 'demo-proj-default-rtdb',
      ...(options.projectId ? { projectId: options.projectId } : {}),
      rules: {},
    },
    permissive: true,
    bridgeUrl: null,
    seed: null,
    capture: false,
    hosted: true,
    projectKey: directory,
    messaging: options.messaging ?? true,
  };
  const waiting = new Map<string, (response: Res) => void>();
  const toolWaiting = new Map<string, (frame: Extract<BridgeMessage, { type: 'tool-result' }>) => void>();
  const relayWaiting = new Map<string, (frame: Extract<BridgeMessage, { type: 'worker-res' }>) => void>();
  const snaps: Array<{ session: string; frame: Snap }> = [];
  const runtime = await createHostedRuntime(
    payload,
    'http://127.0.0.1:1',
    (frame: BridgeMessage) => {
      if (frame.type === 'worker-message-result' && frame.clientSessionId !== undefined) {
        if (frame.message.t === 'res') waiting.get(`${frame.clientSessionId}:${frame.message.id}`)?.(frame.message);
        else if (frame.message.t === 'snap') snaps.push({ session: frame.clientSessionId, frame: frame.message });
      } else if (frame.type === 'tool-result') {
        toolWaiting.get(frame.id)?.(frame);
      } else if (frame.type === 'worker-res') {
        relayWaiting.get(`${frame.clientSessionId}:${frame.id}`)?.(frame);
      }
    },
    directory,
    { reproWindow: options.reproWindow },
  );
  let seq = 0;
  const sendOp = (session: string, body: Record<string, unknown>): Promise<Res> => {
    const id = `op-${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${id}`)), 4000);
      waiting.set(`${session}:${id}`, (res) => { clearTimeout(timer); waiting.delete(`${session}:${id}`); resolve(res); });
      runtime.receive({ type: 'worker-message', clientSessionId: session, message: { t: 'op', id, ...body } as InboundMessage });
    });
  };
  const sendToolPort = (session: string, name: string, args: Record<string, unknown> = {}): Promise<Res> => {
    const id = `tool-${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for tool ${name}`)), 4000);
      waiting.set(`${session}:${id}`, (res) => { clearTimeout(timer); waiting.delete(`${session}:${id}`); resolve(res); });
      runtime.receive({ type: 'worker-message', clientSessionId: session, message: { t: 'tool', id, name, args } as InboundMessage });
    });
  };
  const sendMcpTool = (name: string, args: Record<string, unknown> = {}, callerId = 'agent-1') => {
    const id = `mcp-${++seq}`;
    return new Promise<Extract<BridgeMessage, { type: 'tool-result' }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP tool ${name}`)), 4000);
      toolWaiting.set(id, (res) => { clearTimeout(timer); toolWaiting.delete(id); resolve(res); });
      runtime.receive({ type: 'tool-call', id, name, args, callerId });
    });
  };
  const sendRelayOp = (session: string, body: Record<string, unknown>) => {
    const id = `relay-${++seq}`;
    return new Promise<Extract<BridgeMessage, { type: 'worker-res' }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for relay ${id}`)), 4000);
      relayWaiting.set(`${session}:${id}`, (res) => { clearTimeout(timer); relayWaiting.delete(`${session}:${id}`); resolve(res); });
      runtime.receive({ type: 'worker-op', id, clientSessionId: session, op: { t: 'op', id, ...body } as Extract<InboundMessage, { t: 'op' }> });
    });
  };
  const subscribe = (session: string, message: Record<string, unknown>) => {
    runtime.receive({ type: 'worker-message', clientSessionId: session, message: { t: 'sub', ...message } as InboundMessage });
  };
  const waitForSnap = async (predicate: (entry: { session: string; frame: Snap }) => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = snaps.find(predicate);
      if (hit !== undefined) return hit;
      if (Date.now() >= deadline) throw new Error('Timed out waiting for snap');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { runtime, sendOp, sendToolPort, sendMcpTool, sendRelayOp, subscribe, waitForSnap };
}

async function seedFunctionsStateOnDisk(directory: string): Promise<void> {
  mkdirSync(directory, { recursive: true });
  const persistence = await createHostedPersistence(directory);
  const sandbox = initializeSandbox();
  try {
    await sandbox.enablePersistence({ key: 'hosted', injectedBackend: persistence.backend });
    const store = getFunctionsStore(sandbox);
    store.enqueueTask(
      {
        id: 'task-seeded-1',
        queueName: 'sendWelcome',
        locationId: 'us-central1',
        projectId: 'demo-proj',
        data: { uid: 'user-1' },
        scheduledTime: '2026-07-01T00:00:00.000Z',
        dispatchDeadlineSeconds: 300,
        headers: {
          'x-trace-id': 'trace-welcome-1',
          Authorization: 'Bearer fake-secret-bearer-token',
          'X-Goog-Api-Key': 'fake-demo-goog-key-0001',
          'X-Firebase-AppCheck': FAKE_UPSTREAM_APP_CHECK_JWT,
        },
      },
      true,
    );
    emitSandboxEvent(
      sandbox,
      makeServiceMutationEvent({
        at: 1_790_000_001_000,
        service: 'functions',
        op: 'execution_finished',
        path: 'orders/ord-1',
        auth: null,
        detail: {
          trigger: 'onOrderCreated',
          params: { orderId: 'ord-1' },
          startedAt: 1_790_000_001_000,
          durationMs: 14,
          status: 'fulfilled',
          result: { accepted: true },
        },
      }),
      { service: 'functions' },
    );
    notifyFunctionsExecutionRecorded(sandbox);
    await sandbox.flush();
  } finally {
    sandbox.dispose();
    persistence.close();
  }
}

async function runFullScenario(directory: string, reproWindow?: number) {
  await seedFunctionsStateOnDisk(directory);
  const driver = await makeHostedDriver(directory, { messaging: true, reproWindow, projectId: 'demo-proj' });
  try {
    driver.runtime.receive({
      type: 'worker-message',
      clientSessionId: 'tab-1',
      message: {
        t: 'appConfig',
        options: {
          projectId: 'demo-proj',
          appId: '1:123456789012:web:demoapp',
          apiKey: 'fake-demo-firebase-web-api-key',
        },
      } as InboundMessage,
    });

    // 1. Crashlytics ops + worker surface tools
    assert.equal((await driver.sendOp('tab-1', { method: 'crashlytics.setUserId', appId: 'web-main', userId: 'u-42' })).ok, true);
    assert.equal((await driver.sendOp('tab-1', { method: 'crashlytics.setCustomKeys', appId: 'web-main', keys: { tier: 'pro' } })).ok, true);
    assert.equal((await driver.sendOp('tab-1', { method: 'crashlytics.log', appId: 'web-main', message: 'opened checkout' })).ok, true);
    assert.equal((await driver.sendOp('tab-1', { method: 'crashlytics.recordError', appId: 'web-main', name: 'CheckoutError', message: 'card declined', fatal: false })).ok, true);
    assert.equal((await driver.sendOp('tab-1', { method: 'crashlytics.recordError', appId: 'web-main', name: 'DeferredError', message: 'queued offline', deferred: true })).ok, true);
    assert.equal((await driver.sendOp('tab-1', { method: 'crashlytics.checkForUnsentReports', appId: 'web-main' })).ok, true);
    assert.equal((await driver.sendOp('tab-1', { method: 'crashlytics.sendUnsentReports', appId: 'web-main' })).ok, true);
    assert.equal((await driver.sendToolPort('tab-1', 'crashlytics.list', {})).ok, true);
    assert.equal((await driver.sendToolPort('tab-1', 'crashlytics.inspect', { appId: 'web-main' })).ok, true);

    // 2. App Check minting, caching, limited-use consumption, and real-JWT redaction
    const tokenRes1 = await driver.sendOp('tab-1', { method: 'appCheck.getToken' });
    assert.equal(tokenRes1.ok, true);
    const appCheckJwt = ((tokenRes1 as Extract<Res, { ok: true }>).value as { token: string }).token;
    assert.equal((await driver.sendOp('tab-1', { method: 'appCheck.getToken' })).ok, true);
    const limitedRes = await driver.sendOp('tab-1', { method: 'appCheck.getLimitedUseToken' });
    assert.equal(limitedRes.ok, true);
    const limitedJwt = ((limitedRes as Extract<Res, { ok: true }>).value as { token: string }).token;
    const limitedJti = JSON.parse(Buffer.from(limitedJwt.split('.')[1]!, 'base64url').toString('utf8')).jti as string;
    const c1 = await driver.sendOp('tab-1', { method: 'appCheck.consumeToken', tokenId: limitedJti });
    assert.equal(c1.ok && (c1.value as { alreadyConsumed: boolean }).alreadyConsumed, false);
    const c2 = await driver.sendOp('tab-1', { method: 'appCheck.consumeToken', tokenId: limitedJti });
    assert.equal(c2.ok && (c2.value as { alreadyConsumed: boolean }).alreadyConsumed, true);
    const uc1 = await driver.sendOp('tab-1', { method: 'appCheck.consumeToken', tokenId: FAKE_UPSTREAM_APP_CHECK_JWT });
    assert.equal(uc1.ok && (uc1.value as { alreadyConsumed: boolean }).alreadyConsumed, false);
    const uc2 = await driver.sendOp('tab-1', { method: 'appCheck.consumeToken', tokenId: FAKE_UPSTREAM_APP_CHECK_JWT });
    assert.equal(uc2.ok && (uc2.value as { alreadyConsumed: boolean }).alreadyConsumed, true);

    // 3. AI Logic scripted unary, countTokens, finite streamGenerateContent, and App Check gate refusal
    const scriptedEngine = {
      kind: 'scripted',
      script: [
        { match: 'hello', respond: { text: 'hi from scripted queue' } },
        { match: 'stream', respond: { chunks: ['chunk-a ', 'chunk-b'] } },
        { match: 'after-rollover', respond: { text: 'post-rollover answer' } },
      ],
    };
    assert.equal((await driver.sendOp('tab-1', {
      method: 'ai.generateContent',
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'hello there' }] }] },
      engine: scriptedEngine,
      appCheck: { token: appCheckJwt, projectId: 'demo-proj', appId: '1:123456789012:web:demoapp' },
    })).ok, true);
    assert.equal((await driver.sendOp('tab-1', {
      method: 'ai.countTokens',
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'count these words' }] }] },
      appCheck: { token: appCheckJwt, projectId: 'demo-proj', appId: '1:123456789012:web:demoapp' },
    })).ok, true);
    driver.subscribe('tab-1', {
      subId: 'ai-stream-1',
      target: { service: 'ai', op: 'streamGenerateContent' },
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'stream please' }] }] },
      appCheck: { token: appCheckJwt, projectId: 'demo-proj', appId: '1:123456789012:web:demoapp' },
    });
    await driver.waitForSnap((entry) => entry.frame.subId === 'ai-stream-1' && (entry.frame.value as { done?: boolean }).done === true);
    assert.equal((await driver.sendOp('tab-1', {
      method: 'ai.generateContent',
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'blocked' }] }] },
      appCheck: { token: FAKE_UPSTREAM_APP_CHECK_JWT, projectId: 'demo-proj', appId: '1:123456789012:web:demoapp' },
    })).ok, false);

    // 4. Messaging visibility, foreground listener, token/topic/send/ack, and MCP tool
    assert.equal((await driver.sendOp('tab-1', { method: 'messaging.setVisibility', state: 'visible' })).ok, true);
    driver.subscribe('tab-1', { subId: 'msg-fg', target: 'messaging.foreground' });
    const msgTokRes = await driver.sendOp('tab-1', { method: 'messaging.getToken', registrationId: 'sw-1' });
    assert.equal(msgTokRes.ok, true);
    const fcmToken = ((msgTokRes as Extract<Res, { ok: true }>).value as { token: string }).token;
    assert.equal((await driver.sendOp('tab-1', { method: 'messaging.subscribeToTopic', tokens: [fcmToken], topic: 'alerts' })).ok, true);
    assert.equal((await driver.sendOp('tab-1', { method: 'messaging.send', message: { token: fcmToken, data: { kind: 'ping' } } })).ok, true);
    const deliveredSnap = await driver.waitForSnap((entry) => entry.frame.subId === 'msg-fg');
    const deliveredId = (deliveredSnap.frame.value as { messageId: string }).messageId;
    assert.equal((await driver.sendOp('tab-1', { method: 'messaging.acknowledge', subId: 'msg-fg', messageId: deliveredId, stage: 'received' })).ok, true);
    assert.equal((await driver.sendOp('tab-1', {
      method: 'ai.generateContent',
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'after-rollover prompt' }] }] },
      appCheck: { token: appCheckJwt, projectId: 'demo-proj', appId: '1:123456789012:web:demoapp' },
    })).ok, true);

    // 5. Inspect retained Functions + sibling state through exportState & MCP messaging_deliveries
    assert.equal((await driver.sendOp('tab-1', { method: 'exportState' })).ok, true);
    assert.equal((await driver.sendMcpTool('messaging_deliveries', {})).ok, true);
    return await driver.runtime.captureRepro(directory);
  } finally {
    await driver.runtime.close();
  }
}

const root = process.argv[2]!;

// A. Whole recording + dual-plane deterministic replay + redaction assertions
const wholeRepro = await runFullScenario(join(root, 'whole'));
assert.equal(wholeRepro.truncated, false);
const wholeJson = JSON.stringify(wholeRepro);
assert.equal(wholeRepro.base.checkpoint.state.functions?.taskQueues.length, 1);
assert.equal(wholeRepro.base.checkpoint.state.functions?.executions.length, 1);
assert.equal(wholeJson.includes('fake-secret-bearer-token'), false);
assert.equal(wholeJson.includes('fake-demo-goog-key-0001'), false);
assert.equal(wholeJson.includes('fake-demo-firebase-web-api-key'), false);
assert.equal(wholeJson.includes('upstream-real-secret-jti-0001'), false);
assert.equal(wholeJson.includes(FAKE_UPSTREAM_APP_CHECK_JWT), false);
assert.equal(wholeJson.includes('trace-welcome-1'), true);

const wholeReport = await replayRepro(wholeRepro);
assert.equal(wholeReport.ok, true, JSON.stringify(wholeReport, null, 2));
assert.deepEqual(wholeReport.planeDifferences, []);
assert.ok((wholeReport.planes.node?.checked ?? 0) >= 20, JSON.stringify(wholeReport.planes.node));
assert.equal(wholeReport.planes.worker?.checked, wholeReport.planes.node?.checked);

// B. Bounded rollover exercises base checkpoint hydration + finite AI stream cleanup + messagingVisibility
const boundedRepro = await runFullScenario(join(root, 'bounded'), 8);
assert.equal(boundedRepro.truncated, true);
assert.equal(
  boundedRepro.base.subscriptions['tab-1']?.some((f) => f.t === 'sub' && f.subId === 'ai-stream-1') ?? false,
  false,
);
const boundedReport = await replayRepro(boundedRepro);
assert.equal(boundedReport.ok, true, JSON.stringify(boundedReport, null, 2));
assert.deepEqual(boundedReport.planeDifferences, []);

// C. Hosted bridge relay + HTTP capture + CLI runServeReproCapture & runServeReproReplay
const bridgeDir = join(root, 'bridge');
const bridgeDriver = await makeHostedDriver(bridgeDir, { messaging: true, projectId: 'demo-proj' });
const server = createServer((req, res) => {
  if (req.url === HOSTED_REPRO_PATH && req.method === 'POST') {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { projectDir: string };
      void bridgeDriver.runtime.captureRepro(body.projectDir).then((repro) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(repro));
      });
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
const port = (server.address() as { port: number }).port;
try {
  assert.equal((await bridgeDriver.sendRelayOp('relay-tab', {
    method: 'crashlytics.recordError',
    appId: 'native-ios',
    name: 'BridgeCrash',
    message: 'boom over bridge',
    sdkPlatform: 'ios',
  })).ok, true);
  assert.equal((await bridgeDriver.sendRelayOp('relay-tab', { method: 'appCheck.getToken', projectId: 'demo-proj' })).ok, true);
  assert.equal((await bridgeDriver.sendRelayOp('relay-tab', { method: 'messaging.getToken', registrationId: 'ios-reg' })).ok, true);
  // Deterministic `f`-prefixed UUID sorts after raw `eyJ...` JWTs and before `redacted-jwt:...` (#3630).
  assert.equal((await bridgeDriver.sendOp('bridge-tab', {
    method: 'appCheck.consumeToken',
    tokenId: 'f0000000-0000-4000-8000-000000000001',
  })).ok, true);
  assert.equal((await bridgeDriver.sendOp('bridge-tab', {
    method: 'appCheck.consumeToken',
    tokenId: FAKE_UPSTREAM_APP_CHECK_JWT,
  })).ok, true);
  assert.equal((await bridgeDriver.sendOp('bridge-tab', { method: 'exportState' })).ok, true);
  assert.equal((await bridgeDriver.sendMcpTool('messaging_deliveries', {})).ok, true);

  const outPath = join(bridgeDir, 'captured-repro.json');
  let captureOut = '';
  let captureErr = '';
  const captureExit = await runServeReproCapture(
    parseArgs(['serve', 'repro', 'capture', '--out', outPath]),
    {
      cwd: bridgeDir,
      stdout: { write: (s) => { captureOut += s; } },
      stderr: { write: (s) => { captureErr += s; } },
      discover: async () => ({
        base: `http://127.0.0.1:${port}`,
        instanceId: bridgeDriver.runtime.instanceId,
        url: '',
        mcpUrl: '',
        source: 'test',
      }),
    },
  );
  assert.equal(captureExit, 0, captureErr);
  assert.equal(captureErr, '');
  assert.equal(captureOut.includes('Wrote'), true);
  const capturedText = readFileSync(outPath, 'utf8');
  assert.equal(capturedText.includes(FAKE_UPSTREAM_APP_CHECK_JWT), false);
  assert.equal(parseRepro(JSON.parse(capturedText)).schema, REPRO_SCHEMA);

  let replayOut = '';
  let replayErr = '';
  const replayExit = await runServeReproReplay(
    parseArgs(['serve', outPath, '--json']),
    {
      cwd: bridgeDir,
      stdout: { write: (s) => { replayOut += s; } },
      stderr: { write: (s) => { replayErr += s; } },
    },
  );
  assert.equal(replayExit, 0, replayErr || replayOut);
  const parsedCliReport = JSON.parse(replayOut) as { ok: boolean; planeDifferences: unknown[] };
  assert.equal(parsedCliReport.ok, true);
  assert.deepEqual(parsedCliReport.planeDifferences, []);
} finally {
  server.close();
  await bridgeDriver.runtime.close();
}

// D. Legacy pyric.repro.v1 fixture without sibling fields replays on both planes
const emptySb = initializeSandbox();
const emptyCkpt = await captureCheckpoint(emptySb);
emptySb.dispose();
const legacyState = { ...emptyCkpt.state };
delete legacyState.messaging;
delete legacyState.crashlytics;
delete legacyState['app-check'];
delete legacyState.ai;
delete legacyState.functions;
const legacyReport = await replayRepro(parseRepro({
  schema: 'pyric.repro.v1',
  createdAt: '2025-09-01T00:00:00.000Z',
  recordedBy: '0.1.0-alpha.30',
  truncated: false,
  base: {
    at: 1_756_684_800_000,
    checkpoint: { ...emptyCkpt, state: legacyState },
    databaseInstances: {},
    rules: { firestore: null, database: {}, storage: null },
    defaultInstance: '(default)',
    permissive: true,
    appOptions: null,
    sessions: {},
    subscriptions: {},
  },
  entries: [
    { kind: 'in', at: 1_756_684_800_010, session: 'legacy-tab', frame: { t: 'op', id: 'l-1', method: 'rtdb.set', instance: undefined, path: '/legacy/ok', value: true } },
    { kind: 'out', at: 1_756_684_800_011, session: 'legacy-tab', frame: { t: 'res', id: 'l-1', ok: true, value: null } },
  ],
}));
assert.equal(legacyReport.ok, true, JSON.stringify(legacyReport, null, 2));
assert.deepEqual(legacyReport.planeDifferences, []);

console.log('Repro sibling services passed');
