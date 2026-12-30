// Under `pyric run` against a hosted Vite dev server, a Node process saves an
// object through firebase-admin/storage and fetches it back with global fetch()
// using production Firebase Storage and Cloud Storage download URLs. Unrelated
// URLs pass through untouched and PYRIC_REGISTER_FETCH_STORAGE=0 opts out.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { scenario } from '../driver.ts';

interface ServerReport {
  getStatus: number;
  getText: string;
  getContentType: string | null;
  headStatus: number;
  headContentLength: string | null;
  headText: string;
  rangeStatus: number;
  contentRange: string | null;
  rangeText: string;
  gcsStatus: number;
  gcsText: string;
  missingStatus: number;
  unrelatedText: string | null;
}

function parseJsonReport<T>(output: string): T {
  const line = output
    .split('\n')
    .map((entry) => entry.replace(/^\[dev\]\s+/, '').trim())
    .findLast((entry) => entry.startsWith('{') && entry.endsWith('}'));
  assert.ok(line, `expected JSON output line, got:\n${output}`);
  return JSON.parse(line) as T;
}

export default scenario(async (app) => {
  await app.step('start the hosted dev server', () => app.devServer());

  const unrelatedServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('unrelated-ok');
  });
  await new Promise<void>((resolveListen) => unrelatedServer.listen(0, '127.0.0.1', resolveListen));
  const unrelatedUrl = `http://127.0.0.1:${(unrelatedServer.address() as AddressInfo).port}/ping`;

  try {
    const report = await app.step(
      'pyric run saves via firebase-admin/storage and fetches production Storage URLs locally',
      async () => {
        const result = await app.pyric(['run', '--', 'node', 'server.mjs', unrelatedUrl]);
        assert.equal(result.code, 0, result.output);
        return parseJsonReport<ServerReport>(result.output);
      },
    );

    await app.step('GET, HEAD, Range, GCS URL, 404, and pass-through all match expected behavior', () => {
      assert.deepEqual(report, {
        getStatus: 200,
        getText: 'hello',
        getContentType: 'text/plain',
        headStatus: 200,
        headContentLength: '5',
        headText: '',
        rangeStatus: 206,
        contentRange: 'bytes 0-1/5',
        rangeText: 'he',
        gcsStatus: 200,
        gcsText: 'hello',
        missingStatus: 404,
        unrelatedText: 'unrelated-ok',
      });
    });

    await app.step('PYRIC_REGISTER_FETCH_STORAGE=0 leaves globalThis.fetch unwrapped', async () => {
      const result = await app.pyric(['run', '--', 'node', 'opt-out.mjs'], {
        env: { PYRIC_REGISTER_FETCH_STORAGE: '0' },
      });
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(parseJsonReport<{ wrapped: boolean }>(result.output), { wrapped: false });
    });
  } finally {
    await new Promise<void>((done) => unrelatedServer.close(() => done()));
  }
});
