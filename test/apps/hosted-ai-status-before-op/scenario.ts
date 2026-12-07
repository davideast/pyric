// Hosted Vite dev server configured with the Gemini AI Logic engine: running
// `pyric ai_logic status` (or `ai_logic script`) BEFORE any page or `ai.*` op
// arrives must report the configured `gemini` engine rather than poisoning the
// sandbox with a default `scripted` broker for the rest of the server lifetime.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { scenario } from '../driver.ts';

declare function runGenerateContent(): Promise<{ ok: boolean; text?: string; message?: string }>;

const SERVER_KEY = 'scenario-hosted-ai-init-key';
const ANSWER = 'Hello from the Gemini stand-in.';
const MODEL = 'gemini-2.5-flash';

const RESPONSE = {
  candidates: [{ content: { role: 'model', parts: [{ text: ANSWER }] }, finishReason: 'STOP', index: 0 }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 6, totalTokenCount: 9 },
  modelVersion: MODEL,
};

function geminiStandIn(): Promise<{ url: string; seen: Array<{ action: string; key: string | null }>; server: Server }> {
  const seen: Array<{ action: string; key: string | null }> = [];
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    const action = path.match(new RegExp(`^/v1beta/models/${MODEL}:(\\w+)`))?.[1] ?? `unexpected ${path}`;
    const key = path.match(/[?&]key=([^&]*)/)?.[1] ?? null;
    seen.push({ action, key: key === null ? null : decodeURIComponent(key) });
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(RESPONSE));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, seen, server });
    });
  });
}

function parseCliJson<T>(output: string): T {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  assert.ok(start !== -1 && end >= start, `Missing JSON payload in CLI output:\n${output}`);
  return JSON.parse(output.slice(start, end + 1)) as T;
}

export default scenario(async (app) => {
  const standIn = await geminiStandIn();
  try {
    const env = { GEMINI_API_KEY: SERVER_KEY, GEMINI_STAND_IN_URL: standIn.url };
    const host = await app.step('start the hosted dev server with ai.engine = gemini', () =>
      app.devServer({ env }),
    );

    await app.step('pyric ai_logic status before any ai.* op reports gemini with keyPresent=true', async () => {
      const res = await app.pyric(['ai_logic', 'status', '--json'], { env });
      assert.equal(res.code, 0, res.output);
      const parsed = parseCliJson<{
        ok: boolean;
        data?: { engine?: string; keyPresent?: boolean; upstream?: string };
      }>(res.output);
      assert.equal(parsed.ok, true, res.output);
      assert.equal(parsed.data?.engine, 'gemini', res.output);
      assert.equal(parsed.data?.keyPresent, true, res.output);
      assert.equal(parsed.data?.upstream, standIn.url, res.output);
      assert.ok(!res.output.includes(SERVER_KEY), 'status output must never leak the API key');
    });

    await app.step('pyric ai_logic script is refused on the gemini-configured hosted sandbox', async () => {
      const res = await app.pyric(
        [
          'ai_logic',
          'script',
          '--match',
          '{"substring":"hi"}',
          '--response',
          '{"type":"text","payload":"should-not-register"}',
          '--json',
        ],
        { env },
      );
      assert.equal(res.code, 2, res.output);
      const parsed = parseCliJson<{ ok: boolean; summary?: string }>(res.output);
      assert.equal(parsed.ok, false, res.output);
      assert.match(parsed.summary ?? '', /scripted engine/);
    });

    await app.step('a subsequent page generateContent call uses gemini with zero ignored-engine warning', async () => {
      const page = await app.page(host.url);
      await page.waitForFunction(() => 'runGenerateContent' in window);
      const result = await page.evaluate(() => runGenerateContent());
      assert.deepEqual(result, { ok: true, text: ANSWER });
      assert.deepEqual(standIn.seen, [{ action: 'generateContent', key: SERVER_KEY }]);
      assert.ok(
        !host.process.output.includes('getAI() already resolved'),
        `unexpected ignored-engine warning in host output:\n${host.process.output}`,
      );
    });
  } finally {
    standIn.server.close();
  }
});
