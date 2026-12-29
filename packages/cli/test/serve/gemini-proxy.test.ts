/**
 * `/__pyric/ai-proxy/gemini` (#1584): a browser gemini engine sends here
 * with no credentials, and the dev server sends on to Gemini with the key
 * from its own environment, to its own configured base URL. Exercised over
 * the real serve server with a Bun.serve stand-in for the Gemini API.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPyricNamespace } from '../../src/serve/namespace.js';
import { createGeminiProxy, geminiProxyConfig, GEMINI_PROXY_PATH } from '../../src/serve/gemini-proxy.js';
import { AI_PROXY_BODY_LIMIT_BYTES } from '../../src/serve/ai-proxy.js';
import { silentServeLogger, startStaticServer, type ServeHandle } from '../../src/serve/server.js';

const KEY_VARS = ['GEMINI_API_KEY', 'GOOGLE_GENAI_API_KEY', 'VITE_GEMINI_API_KEY'] as const;
const KEY = 'server-only-key';
const CALL = `${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:generateContent`;
const ANSWER = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] };

interface Seen { url: string; body: string; headers: Record<string, string> }

const cleanups: Array<() => unknown> = [];
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = {};
  for (const name of KEY_VARS) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  for (const name of KEY_VARS) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

function standIn(respond: (url: URL) => Response = () => Response.json(ANSWER)): { url: string; seen: Seen[] } {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      seen.push({ url: request.url, body: await request.text(), headers: Object.fromEntries(request.headers) });
      return respond(new URL(request.url));
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

const TEST_TOKEN = 'test-gemini-proxy-session-token';

async function startServe(baseUrl: string): Promise<ServeHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-serve-gemini-proxy-'));
  const site = join(dir, 'public');
  const sdk = join(dir, 'sdk');
  for (const d of [site, sdk]) mkdirSync(d);
  writeFileSync(join(site, 'index.html'), '<!doctype html><html><head></head><body></body></html>');
  const ns = createPyricNamespace({
    sdkDir: sdk,
    initPayload: () => ({
      rules: null,
      rulesHash: null,
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
    }),
    aiGemini: { baseUrl },
    sessionToken: TEST_TOKEN,
  });
  const h = await startStaticServer({
    publicDir: site, port: 0, host: '127.0.0.1', portScanLimit: 200, logger: silentServeLogger(), namespaceHandler: ns, sessionToken: TEST_TOKEN,
  });
  cleanups.push(() => h.stop());
  return h;
}

/** The handler alone on a plain node server, with the ADC lookup replaced. */
async function startHandler(baseUrl: string, printAdcToken: () => Promise<string>): Promise<string> {
  const handler = createGeminiProxy({ baseUrl }, { shouldPrint: () => false }, undefined, { printAdcToken });
  const server: Server = createServer((req, res) => {
    void handler(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const post = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pyric-session-token': TEST_TOKEN, ...headers }, body: '{"contents":[]}' });

describe('/__pyric/ai-proxy/gemini', () => {
  it('sends the call to the configured base URL with the key from the server environment', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn();
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${CALL}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ANSWER);
    expect(upstream.seen.map((s) => s.url)).toEqual([`${upstream.url}/v1beta/models/gemini-2.5-flash:generateContent?key=${KEY}`]);
    expect(upstream.seen[0]!.body).toBe('{"contents":[]}');
  });

  it('streams server-sent events through', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn(() => new Response('data: {"candidates":[]}\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } }));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await response.text()).toBe('data: {"candidates":[]}\r\n\r\n');
    expect(new URL(upstream.seen[0]!.url).pathname).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent');
  });

  it('relays an upstream error unchanged', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const quota = { error: { code: 429, message: 'Resource exhausted.', status: 'RESOURCE_EXHAUSTED' } };
    const upstream = standIn(() => Response.json(quota, { status: 429 }));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${CALL}`);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual(quota);
  });

  it('masks the key in an upstream error that quotes the request URL', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn((url) => Response.json(
      { error: { code: 400, message: `Request to ${url.href} was refused.`, status: 'INVALID_ARGUMENT' } },
      { status: 400 },
    ));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${CALL}`);
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/json');
    const text = await response.text();
    expect(upstream.seen[0]!.url).toContain(`key=${KEY}`);
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text).error).toEqual({
      code: 400,
      message: `Request to ${upstream.url}/v1beta/models/gemini-2.5-flash:generateContent?key=*** was refused.`,
      status: 'INVALID_ARGUMENT',
    });
  });

  it('masks the key in a stream error, sent with &key= after alt=sse', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn((url) => new Response(`gateway refused ${url.href}`, { status: 502 }));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    expect(new URL(upstream.seen[0]!.url).searchParams.get('alt')).toBe('sse');
    expect(new URL(upstream.seen[0]!.url).searchParams.get('key')).toBe(KEY);
    expect(response.status).toBe(502);
    expect(await response.text()).toBe(`gateway refused ${upstream.url}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=***`);
  });

  it('keeps a stream error\'s JSON envelope and status when its message ends with the URL', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn((url) => Response.json(
      { error: { code: 400, message: `Bad request: ${url.href}`, status: 'FAILED_PRECONDITION' } },
      { status: 400 },
    ));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toEqual({ error: {
      code: 400,
      message: `Bad request: ${upstream.url}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=***`,
      status: 'FAILED_PRECONDITION',
    } });
  });

  it('masks the key quoted in plain text and percent-encoded', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn(() => new Response(`API key ${KEY} is invalid (${encodeURIComponent(`&key=${KEY}`)})`, { status: 403 }));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${CALL}`);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('API key *** is invalid (%26key%3D***)');
  });

  it('masks an ADC token echoed in an Authorization header', async () => {
    const upstream = standIn((url) => new Response(`refused ${url.pathname}\nAuthorization: Bearer ya29.fake-bearer-1631`, { status: 403 }));
    const url = await startHandler(upstream.url, async () => 'ya29.fake-bearer-1631');
    const response = await post(`${url}${CALL}`);
    const text = await response.text();
    expect(upstream.seen[0]!.headers.authorization).toBe('Bearer ya29.fake-bearer-1631');
    expect(text).toBe('refused /v1beta/models/gemini-2.5-flash:generateContent\nAuthorization: Bearer ***');
  });

  // #1660: a 200 stream can carry `data: {"error": ...}` mid-response.
  it('masks the key in a mid-stream error event and leaves answer events as they came', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const answer = 'data: {"candidates":[{"content":{"parts":[{"text":"see https://x.example/?key=not-a-credential"}]}}]}\r\n\r\n';
    const error = `data: ${JSON.stringify({ error: { code: 500, message: `Quota check failed for API key ${KEY}.`, status: 'INTERNAL' } })}\r\n\r\n`;
    const upstream = standIn(() => new Response(answer + error, { headers: { 'content-type': 'text/event-stream' } }));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(text).toBe(`${answer}data: ${JSON.stringify({ error: { code: 500, message: 'Quota check failed for API key ***.', status: 'INTERNAL' } })}\r\n\r\n`);
  });

  it('masks a mid-stream error event the upstream splits across reads', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const event = `data: ${JSON.stringify({ error: { code: 500, message: `refused ${KEY}`, status: 'INTERNAL' } })}\n\n`;
    const cut = event.indexOf(KEY) + 3;
    const upstream = standIn(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(event.slice(0, cut)));
        controller.enqueue(new TextEncoder().encode(event.slice(cut)));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    expect(await response.text()).toBe(`data: ${JSON.stringify({ error: { code: 500, message: 'refused ***', status: 'INTERNAL' } })}\n\n`);
  });

  // An image answer is one multi-megabyte `data:` line that arrives over many
  // reads; the held-back partial line must not be rescanned on every read.
  it('passes one multi-megabyte line that arrives in many small reads through intact', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const image = 'A'.repeat(8 * 1024 * 1024);
    const event = `data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/png","data":"${image}"}}]}}]}\r\n\r\n`;
    const bytes = new TextEncoder().encode(event);
    const READ = 4096;
    let at = 0;
    // One read per macrotask, so the proxy receives the line in small reads rather than one coalesced buffer.
    const upstream = standIn(() => new Response(new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setImmediate(resolve));
        controller.enqueue(bytes.slice(at, at + READ));
        at += READ;
        if (at >= bytes.length) controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const h = await startServe(upstream.url);
    const started = performance.now();
    const response = await post(`${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    const text = await response.text();
    console.log(`8 MiB line in ${Math.ceil(bytes.length / READ)} reads: ${Math.round(performance.now() - started)} ms`);
    expect(text.length).toBe(event.length);
    expect(text === event).toBe(true);
  }, 120_000);

  it('answers 413 for a body over the limit and never calls the upstream', async () => {
    expect(AI_PROXY_BODY_LIMIT_BYTES).toBe(12 * 1024 * 1024);
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn();
    const h = await startServe(upstream.url);
    const response = await fetch(`${h.url}${CALL}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pyric-session-token': TEST_TOKEN },
      body: new Uint8Array(AI_PROXY_BODY_LIMIT_BYTES + 1),
    });
    expect(response.status).toBe(413);
    expect(upstream.seen).toEqual([]);
  });

  it('sends only the three Gemini calls, so no page can spend the key on anything else', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn();
    const h = await startServe(upstream.url);
    const refused = [
      `${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:embedContent`,
      `${GEMINI_PROXY_PATH}/v1beta/files`,
      `${GEMINI_PROXY_PATH}/v1beta/models/../files:generateContent`,
      `${CALL}?key=other`,
    ];
    for (const path of refused) {
      const response = await post(`${h.url}${path}`);
      expect(response.status).toBe(404);
      expect((await response.json()).error.status).toBe('NOT_FOUND');
    }
    expect((await fetch(`${h.url}${CALL}`, { headers: { 'x-pyric-session-token': TEST_TOKEN } })).status).toBe(405);
    expect(
      (
        await fetch(`${h.url}${CALL}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"contents":[]}',
        })
      ).status,
    ).toBe(401);
    expect(upstream.seen).toEqual([]);
  });

  it('refuses a page from another origin', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn();
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${CALL}`, { origin: 'https://evil.example' });
    expect(response.status).toBe(403);
    expect(upstream.seen).toEqual([]);
  });

  it('answers the engine\'s own 401 when the server has no key and no ADC', async () => {
    const upstream = standIn();
    const url = await startHandler(upstream.url, async () => '');
    const response = await post(`${url}${CALL}`);
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error.status).toBe('UNAUTHENTICATED');
    expect(body.error.message).toContain('GEMINI_API_KEY');
    expect(upstream.seen).toEqual([]);
  });

  it('uses an ADC token as a bearer when the server has no key', async () => {
    const upstream = standIn();
    const url = await startHandler(upstream.url, async () => 'adc-token');
    await post(`${url}${CALL}`);
    expect(upstream.seen[0]!.headers.authorization).toBe('Bearer adc-token');
    expect(new URL(upstream.seen[0]!.url).search).toBe('');
  });

  it('never forwards x-pyric-* headers to the Gemini upstream', async () => {
    process.env.GEMINI_API_KEY = KEY;
    const upstream = standIn();
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${CALL}`, {
      'x-pyric-activity-token': 'local-activity',
      'x-pyric-instance-id': 'local-instance',
    });
    expect(response.status).toBe(200);
    const forwardedHeaders = upstream.seen[0]?.headers;
    expect(forwardedHeaders).toBeDefined();
    if (forwardedHeaders === undefined) return;
    expect(forwardedHeaders['x-pyric-session-token']).toBeUndefined();
    expect(forwardedHeaders['x-pyric-activity-token']).toBeUndefined();
    expect(forwardedHeaders['x-pyric-instance-id']).toBeUndefined();
  });

  it('masks the key in 200 array-wrapped and multi-line SSE error events', async () => {
    process.env.GEMINI_API_KEY = KEY;
    let mode = 'array';
    const upstream = standIn(() => {
      if (mode === 'array') {
        return new Response(
          `data: [{"error":{"code":400,"message":"Invalid key ${KEY}"}}]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(
        `data: {"error":{"code":400,\ndata: "message":"Split key ${KEY}"}}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const h = await startServe(upstream.url);
    const streamUrl = `${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`;

    const arrayRes = await post(streamUrl);
    expect(arrayRes.status).toBe(200);
    const arrayText = await arrayRes.text();
    expect(arrayText).not.toContain(KEY);
    expect(arrayText).toBe('data: [{"error":{"code":400,"message":"Invalid key ***"}}]\n\n');

    mode = 'multiline';
    const multiRes = await post(streamUrl);
    expect(multiRes.status).toBe(200);
    const multiText = await multiRes.text();
    expect(multiText).not.toContain(KEY);
    expect(multiText).toBe('data: {"error":{"code":400,"message":"Split key ***"}}' + '\n\n');
  });

  it('masks server credentials in 200 non-streaming JSON error envelopes and echoed responses while preserving unrelated query strings (ADR 0024)', async () => {
    process.env.GEMINI_API_KEY = KEY;
    let mode = 'error-envelope';
    const upstream = standIn(() => {
      if (mode === 'error-envelope') {
        return Response.json({ error: { code: 400, message: `Refused ${KEY} at https://x.test/?key=other`, status: 'INVALID_ARGUMENT' } });
      }
      if (mode === 'array-error-envelope') {
        return Response.json([{ error: { code: 400, message: `Array refused ${KEY}`, status: 'INVALID_ARGUMENT' } }]);
      }
      if (mode === 'echo-key') {
        return Response.json({
          candidates: [
            {
              index: 0,
              content: {
                role: 'model',
                parts: [{ text: `echo ${KEY} and docs https://x.example/?key=not-a-credential` }],
              },
              finishReason: 'STOP',
            },
          ],
        });
      }
      return Response.json({
        candidates: [
          {
            index: 0,
            content: {
              role: 'model',
              parts: [{ text: 'see https://x.example/?key=not-a-credential' }],
            },
            finishReason: 'STOP',
          },
        ],
      });
    });
    const h = await startServe(upstream.url);

    const errRes = await post(`${h.url}${CALL}`);
    expect(errRes.status).toBe(200);
    const errText = await errRes.text();
    expect(errText).not.toContain(KEY);
    expect(JSON.parse(errText)).toEqual({
      error: { code: 400, message: 'Refused *** at https://x.test/?key=***', status: 'INVALID_ARGUMENT' },
    });

    mode = 'array-error-envelope';
    const arrErrRes = await post(`${h.url}${CALL}`);
    expect(arrErrRes.status).toBe(200);
    expect(await arrErrRes.json()).toEqual([
      { error: { code: 400, message: 'Array refused ***', status: 'INVALID_ARGUMENT' } },
    ]);

    mode = 'echo-key';
    const echoRes = await post(`${h.url}${CALL}`);
    expect(echoRes.status).toBe(200);
    const echoText = await echoRes.text();
    expect(echoText).not.toContain(KEY);
    expect(echoText).toContain('echo *** and docs https://x.example/?key=not-a-credential');

    mode = 'clean-answer';
    const cleanRes = await post(`${h.url}${CALL}`);
    expect(cleanRes.status).toBe(200);
    expect(await cleanRes.text()).toContain('see https://x.example/?key=not-a-credential');
  });

  it('masks an ADC bearer token echoed in a 200 non-streaming JSON response', async () => {
    const adcToken = 'synthetic-adc-bearer-echo-200';
    const upstream = standIn(() =>
      Response.json({
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: `token ${adcToken}` }] }, finishReason: 'STOP' }],
      }),
    );
    const url = await startHandler(upstream.url, async () => adcToken);
    const response = await post(`${url}${CALL}`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(adcToken);
    expect(text).toContain('token ***');
  });

  it('keeps JSON error envelopes intact for short keys (< 8 chars) while redacting URL query params (#1600)', async () => {
    process.env.GEMINI_API_KEY = 'e';
    const upstream = standIn((url) =>
      Response.json(
        { error: { code: 400, message: `Refused request to ${url.href}`, status: 'INVALID_ARGUMENT' } },
        { status: 400 },
      ),
    );
    const h = await startServe(upstream.url);
    const response = await post(`${h.url}${CALL}`);
    expect(response.status).toBe(400);
    const parsed = (await response.json()) as { error: { code: number; message: string; status: string } };
    expect(parsed.error).toEqual({
      code: 400,
      message: `Refused request to ${upstream.url}/v1beta/models/gemini-2.5-flash:generateContent?key=***`,
      status: 'INVALID_ARGUMENT',
    });
  });

  it('masks base64, lowercased, and HTML-entity transformed key echoes in proxy errors and bare-CR SSE errors (#1600)', async () => {
    const longKey = 'AIzaSy-ProxySecret/1600+';
    process.env.GEMINI_API_KEY = longKey;
    const b64Key = btoa(longKey);
    let mode: 'html' | 'sse' = 'html';
    const upstream = standIn(() => {
      if (mode === 'html') {
        return new Response(
          `<html>Bad key ${b64Key} / ${longKey.toLowerCase()} / AIzaSy&#45;ProxySecret&#x2f;1600&plus;</html>`,
          { status: 502, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response(
        `data: {"error":{"code":500,"message":"Stream ${b64Key} and ${longKey.toLowerCase()}"}}\r\r`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const h = await startServe(upstream.url);

    const htmlRes = await post(`${h.url}${CALL}`);
    expect(htmlRes.status).toBe(502);
    expect(await htmlRes.text()).toBe('<html>Bad key *** / *** / ***</html>');

    mode = 'sse';
    const sseRes = await post(`${h.url}${GEMINI_PROXY_PATH}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    expect(sseRes.status).toBe(200);
    expect(await sseRes.text()).toBe('data: {"error":{"code":500,"message":"Stream *** and ***"}}' + '\r\r');
  });
});

describe('geminiProxyConfig', () => {
  it('takes the base URL and key of a gemini engine, and nothing from another engine', () => {
    expect(geminiProxyConfig({ kind: 'gemini', baseUrl: 'http://x' })).toEqual({ baseUrl: 'http://x' });
    expect(geminiProxyConfig({ kind: 'gemini' })).toEqual({});
    expect(geminiProxyConfig({ kind: 'openai', baseUrl: '/__pyric/ai-proxy' })).toBeUndefined();
    expect(geminiProxyConfig(undefined)).toBeUndefined();
  });
});
