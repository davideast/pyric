import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import type {
  BridgeMessage,
  WorkerResFrame,
  WorkerSnapFrame,
} from '../../src/bridge/protocol.js';
import {
  IOS_APP_ID,
  PROJECT_ID,
  startLiveSwiftAiBridgeHost,
} from './native-swift-ai-live-host-fixture.ts';

interface LiveAiClient {
  sendOp(op: Record<string, unknown>): Promise<WorkerResFrame>;
  runStream(subId: string, sub: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
  mintStandardAppCheckToken(): Promise<string>;
  close(): Promise<void>;
}

async function connectSwiftAiClient(bridgeUrl: string, sessionId: string): Promise<LiveAiClient> {
  const socket = new WebSocket(bridgeUrl);
  const replies = new Map<string, (frame: WorkerResFrame) => void>();
  const snapsBySub = new Map<string, Array<Record<string, unknown>>>();
  const doneWaiters = new Map<string, () => void>();

  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw)) as BridgeMessage;
    if (frame.type === 'worker-res') {
      const handler = replies.get(frame.id);
      if (handler !== undefined) {
        replies.delete(frame.id);
        handler(frame);
      }
    } else if (frame.type === 'worker-snap') {
      const snap = frame as WorkerSnapFrame;
      let list = snapsBySub.get(snap.subId);
      if (list === undefined) {
        list = [];
        snapsBySub.set(snap.subId, list);
      }
      const val = snap.value as Record<string, unknown>;
      list.push(val);
      if (val.done === true || val.__error !== undefined) {
        const finish = doneWaiters.get(snap.subId);
        if (finish !== undefined) {
          doneWaiters.delete(snap.subId);
          finish();
        }
      }
    }
  });

  await once(socket, 'open');
  const ackPromise = once(socket, 'message');
  socket.send(
    JSON.stringify({
      type: 'attach',
      protocol: 1,
      clientSessionId: sessionId,
      clientInfo: { platform: 'swift', deviceLabel: 'pyric-ai' },
    } satisfies BridgeMessage),
  );
  await ackPromise;

  let seq = 0;
  const sendOp = async (op: Record<string, unknown>): Promise<WorkerResFrame> => {
    seq += 1;
    const id = `${sessionId}-op-${seq}`;
    const replyPromise = new Promise<WorkerResFrame>((resolveReply) => {
      replies.set(id, resolveReply);
    });
    socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
    return replyPromise;
  };

  const runStream = async (
    subId: string,
    sub: Record<string, unknown>,
  ): Promise<Array<Record<string, unknown>>> => {
    const streamDone = new Promise<void>((resolveDone) => {
      doneWaiters.set(subId, resolveDone);
    });
    socket.send(JSON.stringify({ type: 'worker-sub', subId, sub } as BridgeMessage));
    await streamDone;
    return snapsBySub.get(subId) ?? [];
  };

  const mintStandardAppCheckToken = async (): Promise<string> => {
    const res = await sendOp({
      method: 'appCheck.getToken',
      appId: IOS_APP_ID,
      projectId: PROJECT_ID,
      provider: 'debug',
      forceRefresh: false,
    });
    if (!res.ok) {
      throw new Error('Expected appCheck.getToken to succeed');
    }
    return (res.value as { token: string }).token;
  };

  const close = async (): Promise<void> => {
    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }
    const closed = once(socket, 'close');
    socket.close(1000, 'AI client disconnect');
    await closed;
  };

  return { sendOp, runStream, mintStandardAppCheckToken, close };
}

async function readJsonBody(req: NodeJS.ReadableStream): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

async function waitForDisconnectCount(
  traffic: { disconnectedClientSessionIds: string[] },
  expected: number,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (traffic.disconnectedClientSessionIds.length < expected && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 15));
  }
}

describe('native Swift AI instance scoping, backends, and engine overrides over live HostedRuntime', () => {
  test('initializes unconfigured host AiBroker from client scripted engine config with first-call-wins idempotence', async () => {
    const host = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const client = await connectSwiftAiClient(host.bridgeUrl, 'swift-ai-scripted-engine');

    try {
      const jwt = await client.mintStandardAppCheckToken();

      const firstRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'publishers/google/models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'ITEM_SCRIPT_1' }] }] },
        engine: {
          kind: 'scripted',
          script: [
            { match: 'ITEM_SCRIPT_1', respond: { text: 'Answered by client script 1' } },
            { match: 'ITEM_SCRIPT_STREAM', respond: { chunks: ['Client ', 'script stream!'] } },
          ],
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(firstRes.ok).toBe(true);
      if (firstRes.ok) {
        const val = firstRes.value as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        expect(val.candidates?.[0]?.content?.parts?.[0]?.text).toBe('Answered by client script 1');
      }

      // Subsequent frame carrying a different engine does not replace the already-bound broker
      const streamSnaps = await client.runStream('swift-ai-sub-scripted', {
        target: { service: 'ai', op: 'streamGenerateContent' },
        model: 'publishers/google/models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'ITEM_SCRIPT_STREAM' }] }] },
        engine: { kind: 'scripted', script: [{ respond: { text: 'Should be ignored' } }] },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      const texts = streamSnaps
        .map((snap) => {
          const chunk = snap.chunk as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> } | undefined;
          return chunk?.candidates?.[0]?.content?.parts?.[0]?.text;
        })
        .filter((piece): piece is string => typeof piece === 'string');
      expect(texts).toEqual(['Client ', 'script stream!']);
      expect(host.traffic.unaryEngines.map((e) => e.kind)).toEqual(['scripted']);
      expect(host.traffic.streamEngines.map((e) => e.kind)).toEqual(['scripted']);
    } finally {
      await client.close();
      await host.close();
    }
  });

  test('routes client openai engine config with modelMap and catch-all model to a local loopback upstream', async () => {
    const receivedModels: string[] = [];
    const receivedPaths: string[] = [];
    const openAiStub = createServer(async (req, res) => {
      receivedPaths.push(req.url ?? '');
      const body = await readJsonBody(req);
      const model = typeof body.model === 'string' ? body.model : '';
      receivedModels.push(model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-swift-1',
          model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `OpenAI upstream served ${model}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
        }),
      );
    });
    await new Promise<void>((resolveListen) => openAiStub.listen(0, '127.0.0.1', () => resolveListen()));
    const stubPort = (openAiStub.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${stubPort}/v1`;

    const host = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const client = await connectSwiftAiClient(host.bridgeUrl, 'swift-ai-openai-engine');

    try {
      const jwt = await client.mintStandardAppCheckToken();
      const openAiEngine = {
        kind: 'openai',
        baseUrl,
        model: 'local-fallback-model',
        modelMap: { 'gemini-2.5-flash': 'local-mapped-flash' },
      };

      // Vertex/Agent Platform prefixed model strips publishers/google/models/ for modelMap lookup
      const mappedRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'publishers/google/models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'Summarize items/1' }] }] },
        engine: openAiEngine,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(mappedRes.ok).toBe(true);
      if (mappedRes.ok) {
        const val = mappedRes.value as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        expect(val.candidates?.[0]?.content?.parts?.[0]?.text).toBe(
          'OpenAI upstream served local-mapped-flash',
        );
      }

      // Unmapped model falls back to engine.model catch-all
      const fallbackRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-pro',
        request: { contents: [{ role: 'user', parts: [{ text: 'Summarize items/2' }] }] },
        engine: openAiEngine,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(fallbackRes.ok).toBe(true);
      if (fallbackRes.ok) {
        const val = fallbackRes.value as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        expect(val.candidates?.[0]?.content?.parts?.[0]?.text).toBe(
          'OpenAI upstream served local-fallback-model',
        );
      }

      expect(receivedPaths).toEqual(['/v1/chat/completions', '/v1/chat/completions']);
      expect(receivedModels).toEqual(['local-mapped-flash', 'local-fallback-model']);
      expect(host.traffic.unaryEngines[0]).toEqual(openAiEngine);
    } finally {
      await client.close();
      await host.close();
      await new Promise<void>((resolveClose) => openAiStub.close(() => resolveClose()));
    }
  });

  test('routes client gemini engine config (baseUrl + apiKey) to a local loopback Gemini REST upstream', async () => {
    const receivedPaths: string[] = [];
    const geminiStub = createServer(async (req, res) => {
      receivedPaths.push(req.url ?? '');
      await readJsonBody(req);
      if ((req.url ?? '').includes(':countTokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ totalTokens: 11 }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              index: 0,
              finishReason: 'STOP',
              content: { role: 'model', parts: [{ text: 'Gemini upstream reply' }] },
            },
          ],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
        }),
      );
    });
    await new Promise<void>((resolveListen) => geminiStub.listen(0, '127.0.0.1', () => resolveListen()));
    const stubPort = (geminiStub.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${stubPort}`;

    const host = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const client = await connectSwiftAiClient(host.bridgeUrl, 'swift-ai-gemini-engine');

    try {
      const jwt = await client.mintStandardAppCheckToken();
      const geminiEngine = {
        kind: 'gemini',
        baseUrl,
        apiKey: 'local-test-gemini-key',
      };

      const genRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'publishers/google/models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'Hello Gemini' }] }] },
        engine: geminiEngine,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(genRes.ok).toBe(true);
      if (genRes.ok) {
        const val = genRes.value as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        expect(val.candidates?.[0]?.content?.parts?.[0]?.text).toBe('Gemini upstream reply');
      }

      const countRes = await client.sendOp({
        method: 'ai.countTokens',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'Count Gemini' }] }] },
        engine: geminiEngine,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(countRes.ok).toBe(true);
      if (countRes.ok) {
        expect((countRes.value as { totalTokens: number }).totalTokens).toBe(11);
      }

      expect(receivedPaths).toEqual([
        '/v1beta/models/gemini-2.5-flash:generateContent?key=local-test-gemini-key',
        '/v1beta/models/gemini-2.5-flash:countTokens?key=local-test-gemini-key',
      ]);
      expect(host.traffic.unaryEngines[0]).toEqual(geminiEngine);
    } finally {
      await client.close();
      await host.close();
      await new Promise<void>((resolveClose) => geminiStub.close(() => resolveClose()));
    }
  });

  test('serves normalized model paths and observes WebSocket disconnect + fresh session reconnect', async () => {
    const host = await startLiveSwiftAiBridgeHost();
    const firstClient = await connectSwiftAiClient(host.bridgeUrl, 'swift-ai-session-1');

    try {
      const jwt = await firstClient.mintStandardAppCheckToken();
      const normalizedModels = [
        'models/gemini-2.5-flash',
        'publishers/google/models/gemini-2.5-pro',
        'publishers/google/models/gemini-2.5-flash-lite',
      ];
      for (const model of normalizedModels) {
        const res = await firstClient.sendOp({
          method: 'ai.generateContent',
          model,
          request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_BACKEND_NORM_PING' }] }] },
          appCheck: { token: jwt },
          appCheckToken: jwt,
        });
        expect(res.ok).toBe(true);
      }

      // Custom publisher path reaches the live host verbatim and is rejected by AiBroker as 404 NOT_FOUND
      const customPubRes = await firstClient.sendOp({
        method: 'ai.generateContent',
        model: 'publishers/custom/models/custom-gemini',
        request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_BACKEND_NORM_PING' }] }] },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(customPubRes.ok).toBe(false);
      if (!customPubRes.ok) {
        expect(customPubRes.error.code).toBe('ai/NOT_FOUND');
      }

      await firstClient.close();
      await waitForDisconnectCount(host.traffic, 1);
      expect(host.traffic.disconnectedClientSessionIds).toContain('swift-ai-session-1');

      const secondClient = await connectSwiftAiClient(host.bridgeUrl, 'swift-ai-session-2');
      try {
        const res = await secondClient.sendOp({
          method: 'ai.generateContent',
          model: 'publishers/google/models/gemini-2.5-flash',
          request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_SCOPING_PING' }] }] },
          appCheck: { token: jwt },
          appCheckToken: jwt,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          const val = res.value as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
          expect(val.candidates?.[0]?.content?.parts?.[0]?.text).toBe('Scoping ping ok');
        }
      } finally {
        await secondClient.close();
      }
      await waitForDisconnectCount(host.traffic, 2);
      expect(host.traffic.disconnectedClientSessionIds).toContain('swift-ai-session-2');
      expect(host.traffic.closedWebSocketCount).toBeGreaterThanOrEqual(2);
      expect(host.traffic.unaryModels).toEqual([
        'models/gemini-2.5-flash',
        'publishers/google/models/gemini-2.5-pro',
        'publishers/google/models/gemini-2.5-flash-lite',
        'publishers/custom/models/custom-gemini',
        'publishers/google/models/gemini-2.5-flash',
      ]);
    } finally {
      await firstClient.close();
      await host.close();
    }
  });
});
