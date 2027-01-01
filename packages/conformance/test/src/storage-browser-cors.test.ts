import { describe, expect, test } from 'bun:test';
import {
  buildStorageMediaUrl,
  verifyStorageBrowserCors,
} from '../../src/storage-browser-cors.ts';

const DEMO_BUCKET = 'demo-oracle.firebasestorage.app';
const DEMO_ORIGIN = 'http://localhost:4173';
const DEMO_OBJECT = 'pyric_oracle/st_demo/getblob/payload.bin';
const DEMO_ID_TOKEN = 'fake-id-token-value-999';

function okOptionsResponse(overrides: Record<string, string | null> = {}): Response {
  const headers = new Headers({
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, GET, HEAD, DELETE, PATCH',
    'access-control-allow-headers':
      'Authorization, Content-Type, Range, X-Firebase-Storage-Version, X-Firebase-GMPID',
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) {
      headers.delete(key);
    } else {
      headers.set(key, value);
    }
  }
  return new Response(null, { status: 200, headers });
}

function okGetResponse(status: number, allowOrigin: string | null): Response {
  const headers = new Headers({ 'content-type': 'application/octet-stream' });
  if (allowOrigin !== null) {
    headers.set('access-control-allow-origin', allowOrigin);
  }
  return new Response(new Uint8Array([0, 1, 2]), { status, headers });
}

describe('storage-browser-cors', () => {
  test('encodes bucket and object path in buildStorageMediaUrl', () => {
    expect(buildStorageMediaUrl(DEMO_BUCKET, DEMO_OBJECT)).toBe(
      'https://firebasestorage.googleapis.com/v0/b/demo-oracle.firebasestorage.app/o/pyric_oracle%2Fst_demo%2Fgetblob%2Fpayload.bin?alt=media',
    );
  });

  test('passes for wildcard and exact origin, 200/206 range, and retries transient 403', async () => {
    const calls: Array<{ method: string; headers: Record<string, string> }> = [];
    const sleeps: number[] = [];
    const responses = [
      okOptionsResponse(),
      new Response('denied', { status: 403 }),
      okGetResponse(200, DEMO_ORIGIN),
      okGetResponse(206, DEMO_ORIGIN),
    ];

    await verifyStorageBrowserCors({
      storageBucket: DEMO_BUCKET,
      objectPath: DEMO_OBJECT,
      origin: DEMO_ORIGIN,
      idToken: DEMO_ID_TOKEN,
      includeGmpId: true,
      maxUnauthorizedAttempts: 3,
      unauthorizedRetryDelayMs: 25,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (_url, init) => {
        calls.push({
          method: init.method ?? '',
          headers: init.headers as Record<string, string>,
        });
        const next = responses.shift();
        if (!next) {
          throw new Error('unexpected extra fetch');
        }
        return next;
      },
    });

    expect(sleeps).toEqual([25]);
    expect(calls.map((c) => c.method)).toEqual(['OPTIONS', 'GET', 'GET', 'GET']);
    expect(calls[0]?.headers['Access-Control-Request-Headers']).toBe(
      'authorization,range,x-firebase-storage-version,x-firebase-gmpid',
    );
    expect(calls[2]?.headers.Authorization).toBe(`Firebase ${DEMO_ID_TOKEN}`);
    expect(calls[2]?.headers.Range).toBeUndefined();
    expect(calls[3]?.headers.Range).toBe('bytes=0-6');

    const smallFileResponses = [
      okOptionsResponse({ 'access-control-allow-headers': 'authorization, *' }),
      okGetResponse(200, '*'),
      okGetResponse(200, '*'),
    ];
    await verifyStorageBrowserCors({
      storageBucket: DEMO_BUCKET,
      objectPath: DEMO_OBJECT,
      origin: DEMO_ORIGIN,
      idToken: DEMO_ID_TOKEN,
      fetchImpl: async () => smallFileResponses.shift()!,
    });
  });

  test('fails closed with remediation and redacts idToken', async () => {
    const runWith = (responses: Response[]) =>
      verifyStorageBrowserCors({
        storageBucket: DEMO_BUCKET,
        objectPath: DEMO_OBJECT,
        origin: DEMO_ORIGIN,
        idToken: DEMO_ID_TOKEN,
        fetchImpl: async () => responses.shift()!,
      });

    await expect(runWith([new Response(null, { status: 500 })])).rejects.toThrow(
      /OPTIONS failed.*HTTP 500/,
    );

    await expect(
      runWith([okOptionsResponse({ 'access-control-allow-origin': 'http://localhost:9999' })]),
    ).rejects.toThrow(/OPTIONS failed.*gcloud storage buckets update/);

    await expect(
      runWith([okOptionsResponse({ 'access-control-allow-methods': 'POST, HEAD' })]),
    ).rejects.toThrow(/does not allow GET/);

    // Wildcard '*' does not authorize the 'authorization' request header under Fetch.
    await expect(
      runWith([okOptionsResponse({ 'access-control-allow-headers': '*' })]),
    ).rejects.toThrow(/\[authorization\]/);

    await expect(
      runWith([
        okOptionsResponse({
          'access-control-allow-headers': 'Authorization, X-Firebase-Storage-Version',
        }),
      ]),
    ).rejects.toThrow(/\[range\]/);

    await expect(
      runWith([okOptionsResponse(), okGetResponse(200, null)]),
    ).rejects.toThrow(/GET failed.*<missing>.*PYRIC_ORACLE_STORAGE_BROWSER_PORT/);

    await expect(
      runWith([okOptionsResponse(), okGetResponse(200, DEMO_ORIGIN), okGetResponse(206, null)]),
    ).rejects.toThrow(/GET \(Range\) failed.*<missing>/);

    await expect(
      runWith([okOptionsResponse(), new Response('missing', { status: 404 })]),
    ).rejects.toThrow(/unexpected HTTP 404/);

    let caught: unknown = null;
    try {
      await verifyStorageBrowserCors({
        storageBucket: DEMO_BUCKET,
        objectPath: DEMO_OBJECT,
        origin: DEMO_ORIGIN,
        idToken: DEMO_ID_TOKEN,
        fetchImpl: async () => {
          throw new Error(`network failure carrying ${DEMO_ID_TOKEN}`);
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('<redacted>');
    expect((caught as Error).message).not.toContain(DEMO_ID_TOKEN);
  });
});
