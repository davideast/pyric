/**
 * Regression tests for hosted AI Logic engine initialization order:
 * running `ai_logic.status` / `ai_logic.scripts` / `ai_logic.script` /
 * `ai_logic.clearScripts` before the first `ai.*` op must never poison
 * `brokersBySandbox` with a bare default `scripted` broker ahead of the host's
 * configured `payload.ai.engine` (gemini, openai, or preloaded scripted), and
 * read-only `ai_logic` calls on a zero-config host must preserve the app's
 * first `getAI({ engine })` selection.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryBackend } from 'pyric/sandbox';
import { openStorageBackend } from '../../../../pyric/src/storage/persistence.js';
import type { BridgeMessage } from '../../../src/bridge/protocol.js';
import { createHostedRuntime, type HostedRuntimeOptions } from '../../../src/serve/hosted/runtime.js';
import type { InitPayload } from '../../../src/serve/init-payload.js';
import { handleMessage, type PortLike } from '../../../src/serve/worker/host.js';
import type { OutboundMessage, ResMessage } from '../../../src/serve/worker/protocol.js';
import { buildWorkerCtx } from '../../../src/serve/worker/worker-boot.js';

const MODEL = 'models/gemini-2.5-flash';
const REQUEST = { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] };

const tempDirs: string[] = [];
const realFetch = globalThis.fetch;
const savedGeminiKey = process.env.GEMINI_API_KEY;
const savedGoogleKey = process.env.GOOGLE_GENAI_API_KEY;
const savedPath = process.env.PATH;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedGeminiKey;
  if (savedGoogleKey === undefined) delete process.env.GOOGLE_GENAI_API_KEY;
  else process.env.GOOGLE_GENAI_API_KEY = savedGoogleKey;
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function captureWarnings(): { warnings: string[]; restore(): void } {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = ((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  }) as typeof console.warn;
  return {
    warnings,
    restore() {
      console.warn = original;
    },
  };
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise.resolve(handler(String(input), init)),
    { preconnect: realFetch.preconnect },
  );
}

function geminiAnswer(text: string): Record<string, unknown> {
  return {
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 6 },
    modelVersion: 'gemini-2.5-flash',
  };
}

function candidateText(value: unknown): string {
  const envelope = value as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  return (envelope.candidates ?? [])
    .flatMap((candidate) => candidate.content?.parts ?? [])
    .map((part) => part.text ?? '')
    .join('');
}

async function openHosted(
  aiPayload: InitPayload['ai'],
  options: Partial<HostedRuntimeOptions> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-hosted-ai-init-'));
  tempDirs.push(dir);
  const frames: BridgeMessage[] = [];
  const persistence = {
    backend: createMemoryBackend(),
    storage: await openStorageBackend(`mem-hosted-ai-init-${Math.random()}`),
    checkpoints: {},
    state: { seed: async () => false },
    repairedObjects: [],
    sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
    close() {},
    status: () => ({ state: 'healthy' as const }),
    onFailure: () => () => {},
    markUnhealthy() {},
  };
  const payload: InitPayload = {
    rules: null,
    rulesHash: null,
    databaseRules: null,
    databaseRulesHash: null,
    bridgeUrl: null,
    seed: null,
    capture: false,
    hosted: true,
    permissive: false,
    projectKey: 'hosted-ai-init',
    sessionToken: 'tok-hosted-ai-init',
    ...(aiPayload !== undefined ? { ai: aiPayload } : {}),
  };
  const runtime = await createHostedRuntime(
    payload,
    'http://127.0.0.1:4400',
    (msg) => frames.push(msg),
    dir,
    { persistence: persistence as never, record: false, ...options },
  );

  async function sendGenerateContent(
    id: string,
    extra: { engine?: NonNullable<InitPayload['ai']>['engine'] } = {},
  ): Promise<ResMessage> {
    runtime.receive({
      type: 'worker-message',
      clientSessionId: 'c-1',
      message: {
        t: 'op',
        id,
        method: 'ai.generateContent',
        model: MODEL,
        request: REQUEST,
        ...(extra.engine !== undefined ? { engine: extra.engine } : {}),
      },
    } as unknown as BridgeMessage);
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const hit = frames.find(
        (frame) =>
          frame.type === 'worker-message-result' &&
          frame.message.t === 'res' &&
          frame.message.id === id,
      );
      if (hit !== undefined && hit.type === 'worker-message-result') {
        return hit.message as ResMessage;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for worker response ${id}`);
  }

  return { dir, runtime, sendGenerateContent };
}

describe('hosted AI Logic engine initialization order', () => {
  it('gemini with explicit apiKey: ai_logic.status before first ai.* op reports gemini and never poisons generateContent', async () => {
    const sentUrls: string[] = [];
    stubFetch((url) => {
      sentUrls.push(url);
      return Response.json(geminiAnswer('from-gemini-explicit-key'));
    });
    const warn = captureWarnings();
    const { dir, runtime, sendGenerateContent } = await openHosted({
      engine: { kind: 'gemini', apiKey: 'test-explicit-gemini-key', baseUrl: 'http://127.0.0.1:49901' },
    });
    try {
      const conn = {};
      const status = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        conn,
      );
      expect(status.ok).toBe(true);
      expect(status.data).toEqual({
        engine: 'gemini',
        upstream: 'http://127.0.0.1:49901',
        keyPresent: true,
      });
      expect(JSON.stringify(status)).not.toContain('test-explicit-gemini-key');

      const refusedScript = await runtime.runMethod(
        {
          key: 'ai_logic.script',
          args: { match: { substring: 'ping' }, response: { type: 'text', payload: 'should-fail' } },
          projectDir: dir,
          allowProduction: false,
        },
        conn,
      );
      expect(refusedScript.ok).toBe(false);

      const refusedScripts = await runtime.runMethod(
        { key: 'ai_logic.scripts', args: {}, projectDir: dir, allowProduction: false },
        conn,
      );
      expect(refusedScripts.ok).toBe(false);

      const refusedClear = await runtime.runMethod(
        { key: 'ai_logic.clearScripts', args: {}, projectDir: dir, allowProduction: false },
        conn,
      );
      expect(refusedClear.ok).toBe(false);

      const res = await sendGenerateContent('gen-gemini-1');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(candidateText(res.value)).toBe('from-gemini-explicit-key');
      }
      expect(sentUrls).toEqual([
        'http://127.0.0.1:49901/v1beta/models/gemini-2.5-flash:generateContent?key=test-explicit-gemini-key',
      ]);
      expect(warn.warnings.filter((line) => line.includes('already resolved'))).toEqual([]);
    } finally {
      warn.restore();
      await runtime.close();
    }
  });

  it('gemini with GEMINI_API_KEY env var: ai_logic.status reports keyPresent=true and generateContent hits gemini upstream', async () => {
    process.env.GEMINI_API_KEY = 'env-gemini-secret';
    const sentUrls: string[] = [];
    stubFetch((url) => {
      sentUrls.push(url);
      return Response.json(geminiAnswer('from-gemini-env'));
    });
    const warn = captureWarnings();
    const { dir, runtime, sendGenerateContent } = await openHosted({
      engine: { kind: 'gemini', baseUrl: 'http://127.0.0.1:49902' },
    });
    try {
      const status = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        {},
      );
      expect(status.ok).toBe(true);
      expect(status.data).toEqual({
        engine: 'gemini',
        upstream: 'http://127.0.0.1:49902',
        keyPresent: true,
      });

      const res = await sendGenerateContent('gen-gemini-env');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(candidateText(res.value)).toBe('from-gemini-env');
      }
      expect(sentUrls).toEqual([
        'http://127.0.0.1:49902/v1beta/models/gemini-2.5-flash:generateContent?key=env-gemini-secret',
      ]);
      expect(warn.warnings.filter((line) => line.includes('already resolved'))).toEqual([]);
    } finally {
      warn.restore();
      await runtime.close();
    }
  });

  it('gemini without GEMINI_API_KEY does not crash startup, reports keyPresent=false, and errors at generateContent time', async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GENAI_API_KEY;
    process.env.PATH = '';
    const { dir, runtime, sendGenerateContent } = await openHosted({
      engine: { kind: 'gemini', baseUrl: 'http://127.0.0.1:49903' },
    });
    try {
      const status = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        {},
      );
      expect(status.ok).toBe(true);
      expect(status.data).toEqual({
        engine: 'gemini',
        upstream: 'http://127.0.0.1:49903',
        keyPresent: false,
      });

      const res = await sendGenerateContent('gen-gemini-no-key');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('ai/UNAUTHENTICATED');
      }
    } finally {
      await runtime.close();
    }
  });

  it('openai engine: ai_logic.status before first ai.* op reports openai and generateContent hits the configured upstream', async () => {
    const sentUrls: string[] = [];
    stubFetch((url) => {
      sentUrls.push(url);
      return Response.json({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'llama3.2',
        choices: [{ index: 0, message: { role: 'assistant', content: 'from-openai-loopback' }, finish_reason: 'stop' }],
      });
    });
    const warn = captureWarnings();
    const { dir, runtime, sendGenerateContent } = await openHosted(
      { engine: { kind: 'openai', baseUrl: '/__pyric/ai-proxy', model: 'llama3.2' } },
      { proxyUpstream: 'http://127.0.0.1:11434/v1' },
    );
    try {
      const status = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        {},
      );
      expect(status.ok).toBe(true);
      expect(status.data).toEqual({
        engine: 'openai',
        model: 'llama3.2',
        upstream: 'http://127.0.0.1:11434/v1',
        keyPresent: false,
      });

      const res = await sendGenerateContent('gen-openai-1');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(candidateText(res.value)).toBe('from-openai-loopback');
      }
      expect(sentUrls).toEqual(['http://127.0.0.1:11434/v1/chat/completions']);
      expect(warn.warnings.filter((line) => line.includes('already resolved'))).toEqual([]);
    } finally {
      warn.restore();
      await runtime.close();
    }
  });

  it('scripted engine with preloaded scripts: ai_logic.scripts exposes preloaded entries and generateContent uses them', async () => {
    const warn = captureWarnings();
    const { dir, runtime, sendGenerateContent } = await openHosted({
      engine: {
        kind: 'scripted',
        script: [{ match: 'ping', respond: { text: 'preloaded-script-answer' } }],
      },
    });
    try {
      const status = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        {},
      );
      expect(status.ok).toBe(true);
      expect(status.data).toEqual({ engine: 'scripted', keyPresent: false });

      const listed = await runtime.runMethod(
        { key: 'ai_logic.scripts', args: {}, projectDir: dir, allowProduction: false },
        {},
      );
      expect(listed.ok).toBe(true);
      expect((listed.data as { scripts: unknown[] }).scripts).toEqual([
        {
          match: { substring: 'ping' },
          response: { type: 'text', payload: 'preloaded-script-answer' },
          consumed: false,
        },
      ]);

      const res = await sendGenerateContent('gen-scripted-preloaded');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(candidateText(res.value)).toBe('preloaded-script-answer');
      }
      expect(warn.warnings.filter((line) => line.includes('already resolved'))).toEqual([]);
    } finally {
      warn.restore();
      await runtime.close();
    }
  });

  it('zero-config hosted runtime: ai_logic.status / scripts / clearScripts before first ai.* op do not lock out the app first getAI({ engine })', async () => {
    const sentUrls: string[] = [];
    stubFetch((url) => {
      sentUrls.push(url);
      return Response.json(geminiAnswer('from-app-selected-gemini'));
    });
    const warn = captureWarnings();
    const { dir, runtime, sendGenerateContent } = await openHosted(undefined);
    try {
      const conn = {};
      const statusBefore = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        conn,
      );
      expect(statusBefore.ok).toBe(true);
      expect(statusBefore.data).toEqual({ engine: 'scripted', keyPresent: false });

      const scriptsBefore = await runtime.runMethod(
        { key: 'ai_logic.scripts', args: {}, projectDir: dir, allowProduction: false },
        conn,
      );
      expect(scriptsBefore.ok).toBe(true);
      expect((scriptsBefore.data as { scripts: unknown[] }).scripts).toEqual([]);

      const clearBefore = await runtime.runMethod(
        { key: 'ai_logic.clearScripts', args: {}, projectDir: dir, allowProduction: false },
        conn,
      );
      expect(clearBefore.ok).toBe(true);

      const res = await sendGenerateContent('gen-app-engine', {
        engine: { kind: 'gemini', apiKey: 'app-own-key', baseUrl: 'http://127.0.0.1:49904' },
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(candidateText(res.value)).toBe('from-app-selected-gemini');
      }
      expect(sentUrls).toEqual([
        'http://127.0.0.1:49904/v1beta/models/gemini-2.5-flash:generateContent?key=app-own-key',
      ]);
      expect(warn.warnings.filter((line) => line.includes('already resolved'))).toEqual([]);

      const statusAfter = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        conn,
      );
      expect(statusAfter.ok).toBe(true);
      expect(statusAfter.data).toEqual({
        engine: 'gemini',
        upstream: 'http://127.0.0.1:49904',
        keyPresent: true,
      });
    } finally {
      warn.restore();
      await runtime.close();
    }
  });

  it('zero-config hosted runtime still falls back to default scripted responses when the app supplies no engine', async () => {
    const { dir, runtime, sendGenerateContent } = await openHosted(undefined);
    try {
      const status = await runtime.runMethod(
        { key: 'ai_logic.status', args: {}, projectDir: dir, allowProduction: false },
        {},
      );
      expect(status.ok).toBe(true);
      expect(status.data).toEqual({ engine: 'scripted', keyPresent: false });

      const res = await sendGenerateContent('gen-zero-config-default');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(candidateText(res.value)).toContain('pyric scripted response');
      }
    } finally {
      await runtime.close();
    }
  });

  it('browser worker boot (aiRunsInBrowser: true) still routes configured gemini through /__pyric/ai-proxy/gemini', async () => {
    process.env.GEMINI_API_KEY = 'server-only-key-never-sent-from-browser';
    const sent: Array<{ url: string; token: string | null }> = [];
    stubFetch((url, init) => {
      const headers = new Headers(init?.headers);
      sent.push({ url, token: headers.get('x-pyric-session-token') });
      return Response.json(geminiAnswer('from-browser-proxy'));
    });

    const initFetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) === '/__pyric/init.json') {
        return Response.json({
          rules: null,
          rulesHash: null,
          bridgeUrl: null,
          seed: null,
          sessionToken: 'browser-session-tok',
          ai: { engine: { kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' } },
        });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const ctx = await buildWorkerCtx({
      fetch: initFetch,
      idb: createMemoryBackend(),
      aiRunsInBrowser: true,
    });
    const messages: OutboundMessage[] = [];
    const port: PortLike = { postMessage: (msg) => messages.push(msg) };
    await handleMessage(ctx, port, {
      t: 'op',
      id: 'browser-gemini-1',
      method: 'ai.generateContent',
      model: MODEL,
      request: REQUEST,
    });
    const res = messages.find((m): m is ResMessage => m.t === 'res' && m.id === 'browser-gemini-1');
    expect(res?.ok).toBe(true);
    expect(sent).toEqual([
      {
        url: '/__pyric/ai-proxy/gemini/v1beta/models/gemini-2.5-flash:generateContent',
        token: 'browser-session-tok',
      },
    ]);
  });
});
