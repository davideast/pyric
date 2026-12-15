/**
 * C11 #1715 item 3: pending observations from a dropped port receive terminal
 * status `'interrupted'` instead of staying `'pending'` (exempt from history
 * limits in EventHistory), while explicit client `unsub` remains `'cancelled'`.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import { EventHistory } from 'pyric/sandbox/internal';
import { cleanupPort, handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import type { AiBrokerLike } from '../../../src/serve/worker/host-context.js';
import type { OutboundMessage } from '../../../src/serve/worker/protocol.js';
import { resolveNodeExecutable } from '../require-node-on-path.js';

const MODEL = 'gemini-2.5-flash';
const REQUEST = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };

function fakePort(): PortLike & { messages: OutboundMessage[] } {
  const messages: OutboundMessage[] = [];
  return {
    messages,
    postMessage(msg) {
      messages.push(msg);
    },
  };
}

function makeCtx(): HostCtx {
  const sandbox = initializeSandbox();
  return { db: getFirestore(sandbox), sandbox, instanceId: 'test-ai-drop', subs: new Map() };
}

function aiObservations(ctx: HostCtx) {
  return ctx.sandbox.history()
    .filter((event) => event.kind === 'operation' && event.service === 'ai')
    .map((event) => event.observation);
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('dropped-port pending observations (C11 #1715)', () => {
  it('marks in-flight unary and streaming AI observations interrupted on cleanupPort, while explicit unsub stays cancelled', async () => {
    const ctx = makeCtx();
    let seenUnarySignal: AbortSignal | undefined;
    let releaseUnary: (() => void) | undefined;
    const fakeBroker: AiBrokerLike = {
      admitAppCheck: async () => {},
      countTokens: async () => ({ totalTokens: 1 }),
      generateContent: (_req, _model, _appCheck, options) => new Promise((resolve) => {
        seenUnarySignal = options?.signal;
        releaseUnary = () => resolve({ candidates: [{ content: { parts: [{ text: 'late' }] } }] });
      }),
      async *streamGenerateContent(_req, _model, _appCheck, options) {
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
    ctx.aiBroker = fakeBroker;

    const droppedStreamPort = fakePort();
    await handleMessage(ctx, droppedStreamPort, {
      t: 'sub',
      subId: 'sub-drop',
      target: { service: 'ai', op: 'streamGenerateContent' },
      model: MODEL,
      request: REQUEST,
    });
    expect(aiObservations(ctx)).toMatchObject([{ status: 'pending' }]);

    cleanupPort(ctx, droppedStreamPort);
    expect(aiObservations(ctx)).toMatchObject([{ status: 'interrupted', error: { code: 'client-disconnected' } }]);

    // Explicit unsub by a connected client keeps status 'cancelled'.
    const activePort = fakePort();
    await handleMessage(ctx, activePort, {
      t: 'sub',
      subId: 'sub-cancel',
      target: { service: 'ai', op: 'streamGenerateContent' },
      model: MODEL,
      request: REQUEST,
    });
    await handleMessage(ctx, activePort, { t: 'unsub', subId: 'sub-cancel' });
    expect(aiObservations(ctx)).toMatchObject([
      { status: 'interrupted', error: { code: 'client-disconnected' } },
      { status: 'cancelled' },
    ]);

    // Dropped port during an in-flight unary op aborts and marks it interrupted immediately.
    const unaryPort = fakePort();
    const inFlightOp = handleMessage(ctx, unaryPort, {
      t: 'op',
      id: 'op-drop',
      method: 'ai.generateContent',
      model: MODEL,
      request: REQUEST,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(aiObservations(ctx).at(-1)).toMatchObject({ status: 'pending' });
    cleanupPort(ctx, unaryPort);
    expect(seenUnarySignal?.aborted).toBe(true);
    expect(aiObservations(ctx).at(-1)).toMatchObject({ status: 'interrupted', error: { code: 'client-disconnected' } });
    releaseUnary?.();
    await inFlightOp;
    expect(aiObservations(ctx).at(-1)).toMatchObject({ status: 'interrupted', error: { code: 'client-disconnected' } });
  });

  it('allows bounded EventHistory eviction once dropped ports interrupt their pending observations', async () => {
    const ctx = makeCtx();
    const history = new EventHistory({ maxEvents: 6, maxBytes: 1_000_000 });
    const unsub = ctx.sandbox.onEvent((event) => history.append(event));
    try {
      ctx.aiBroker = {
        admitAppCheck: async () => {},
        countTokens: async () => ({ totalTokens: 1 }),
        generateContent: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
        async *streamGenerateContent(_req, _model, _appCheck, options) {
          await new Promise<void>((resolve) => {
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      };

      for (let i = 0; i < 8; i++) {
        const port = fakePort();
        await handleMessage(ctx, port, {
          t: 'sub',
          subId: `sub-${i}`,
          target: { service: 'ai', op: 'streamGenerateContent' },
          model: MODEL,
          request: REQUEST,
        });
        cleanupPort(ctx, port);
      }

      const retained = history.snapshot();
      expect(retained.length).toBeLessThanOrEqual(7); // 6 retained events + 1 observation_gap
      expect(retained.some((event) => event.kind === 'observation_gap')).toBe(true);
      expect(
        retained.filter((event) => event.kind === 'operation' && event.observation?.status === 'pending'),
      ).toHaveLength(0);
    } finally {
      unsub();
    }
  });

  it('marks hosted pending observations interrupted on worker-client-interrupted and worker-client-disconnect', async () => {
    const cliDist = resolve(import.meta.dir, '../../../dist');
    const dir = mkdtempSync(join(tmpdir(), 'pyric-hosted-interrupted-'));
    tempDirs.push(dir);
    const script = `
import { createServer } from 'node:http';
import { createHostedRuntime } from ${JSON.stringify(pathToFileURL(join(cliDist, 'serve/hosted/runtime.js')).href)};

const openResponses = [];
const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  openResponses.push(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = 'http://127.0.0.1:' + port + '/v1';

const runtime = await createHostedRuntime(
  {
    rules: null,
    rulesHash: null,
    bridgeUrl: null,
    seed: null,
    capture: false,
    hosted: true,
    projectKey: ${JSON.stringify(dir)},
    sessionToken: 'hosted-interrupt-token',
    permissive: true,
    appOptions: { projectId: 'demo-hosted-interrupt' },
  },
  'http://127.0.0.1:1',
  () => {},
  ${JSON.stringify(dir)},
  { record: false },
);

try {
  // 1) In-flight unary op interrupted on worker-client-interrupted
  runtime.receive({
    type: 'worker-op',
    clientSessionId: 'tab-1',
    id: 'op-1',
    op: {
      method: 'ai.generateContent',
      model: 'gemini-2.5-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      engine: { kind: 'openai', baseUrl, model: 'test-model' },
    },
  });
  await new Promise((r) => setTimeout(r, 120));
  runtime.receive({ type: 'worker-client-interrupted', clientSessionId: 'tab-1' });
  await new Promise((r) => setTimeout(r, 40));

  // 2) In-flight stream interrupted on worker-client-disconnect
  runtime.receive({
    type: 'worker-sub',
    clientSessionId: 'tab-2',
    subId: 'ai-sub-2',
    sub: {
      target: { service: 'ai', op: 'streamGenerateContent' },
      model: 'gemini-2.5-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'stream' }] }] },
      engine: { kind: 'openai', baseUrl, model: 'test-model' },
    },
  });
  await new Promise((r) => setTimeout(r, 120));
  runtime.receive({ type: 'worker-client-disconnect', clientSessionId: 'tab-2' });
  await new Promise((r) => setTimeout(r, 40));

  const res = await runtime.runMethod({ key: 'sandbox.events', args: { limit: 50 }, projectDir: ${JSON.stringify(dir)} }, 'obs');
  const events = (res.data?.events ?? []).filter((e) => e && e.service === 'ai');
  console.log('RESULT:' + JSON.stringify(events.map((e) => e.observation?.status)));
} finally {
  for (const res of openResponses) res.destroy();
  server.closeAllConnections?.();
  server.close();
  await runtime.close();
}
`;
    const run = spawnSync(resolveNodeExecutable(), ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (run.status !== 0) {
      throw new Error(`Node hosted runtime probe failed (${run.status}):\n${run.stderr}\n${run.stdout}`);
    }
    const line = run.stdout.split('\n').find((entry) => entry.startsWith('RESULT:'));
    expect(line).toBeDefined();
    const statuses = JSON.parse(line!.slice('RESULT:'.length)) as string[];
    expect(statuses).toEqual(['interrupted', 'interrupted']);
  }, 30_000);
});
