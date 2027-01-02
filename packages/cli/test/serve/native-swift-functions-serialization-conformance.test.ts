/**
 * Live-host conformance harness for the Swift client SDK's
 * `functions-swift` Callable Invocation & Wire Serialization slice:
 * - `functions-swift#untyped-callable-v2-and-v1`
 * - `functions-swift#codable-callable-and-call-as-function`
 * - `functions-swift#completion-handler-overloads`
 * - `functions-swift#int64-and-uint64-serialization`
 * - `functions-swift#non-finite-payload-validation`
 *
 * Boots an isolated `HostedRuntime`, WebSocket bridge, and real
 * `createFunctionsHttpGateway` + `spawnFunctionsChild` running
 * `firebase-functions` (v2 `onCall`, v1 `https.onCall`, grouped, regional,
 * streaming, and `onRequest` raw-envelope handlers), checks the wire contract
 * directly, and runs `FunctionsSerializationLiveHostTests` via SwiftPM.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BEACON_PATH, BEACON_TOKEN_HEADER } from '../../src/register/beacon.js';
import { functionsChildrenOf, killFunctionsChildren } from '../functions-http/children.js';
import { startKotlinSerializationFunctionsHost } from './native-kotlin-functions-serialization-fixture.js';
import {
  SWIFT_LIVE_HOST_SCRATCH_SUBPATH,
  SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  SWIFT_TEST_TIMEOUT_MS,
  buildSwiftLiveHostTests,
  collectProcessEnv,
  formatSubprocessFailure,
  probeSwiftLiveToolchain,
  runManagedSubprocess,
} from './swift-live-host-subprocess.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const SWIFT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/swift-client');
const PROJECT_ID = 'demo-swift-functions-ser';
const IOS_APP_ID = '1:424242424242:ios:swiftfunctionsser';
const LONG = 'type.googleapis.com/google.protobuf.Int64Value';
const ULONG = 'type.googleapis.com/google.protobuf.UInt64Value';
const JSON_CONTENT_TYPE = 'application/json';

const EXPECTED_MARKERS = [
  'PYRIC_SWIFT_FUNCTIONS_UNTYPED_CALLABLE_VERIFIED=1',
  'PYRIC_SWIFT_FUNCTIONS_NAME_GUARD_VERIFIED=1',
  'PYRIC_SWIFT_FUNCTIONS_INT64_UINT64_VERIFIED=1',
  'PYRIC_SWIFT_FUNCTIONS_CODABLE_VERIFIED=1',
  'PYRIC_SWIFT_FUNCTIONS_COMPLETION_VERIFIED=1',
  'PYRIC_SWIFT_FUNCTIONS_PAYLOAD_VALIDATION_VERIFIED=1',
] as const;

const SWIFT_TOOLCHAIN = probeSwiftLiveToolchain();

function startSwiftSerializationHost() {
  return startKotlinSerializationFunctionsHost({
    projectId: PROJECT_ID,
    tmpPrefix: 'swift-fn-ser',
  });
}

function fnUrl(baseOrigin: string, name: string, region = 'us-central1'): string {
  return `${baseOrigin}/${PROJECT_ID}/${region}/${name}`;
}

function fnPath(name: string, region = 'us-central1'): string {
  return `/${PROJECT_ID}/${region}/${name}`;
}

async function postCallable(
  baseOrigin: string,
  name: string,
  data: unknown,
  region = 'us-central1',
): Promise<Response> {
  return fetch(fnUrl(baseOrigin, name, region), {
    method: 'POST',
    headers: { 'content-type': JSON_CONTENT_TYPE },
    body: JSON.stringify({ data }),
  });
}

function buildSwiftSerializationEnv(
  baseEnv: Record<string, string>,
  baseOrigin: string,
  bridgeUrl: string,
): Record<string, string> {
  const childEnv: Record<string, string> = { ...baseEnv };
  delete childEnv.PYRIC_LIVE_FUNCTIONS_URL;
  delete childEnv.PYRIC_FUNCTIONS_BASE_URL;
  delete childEnv.PYRIC_FUNCTIONS_URL;
  delete childEnv.PYRIC_BRIDGE_URL;
  childEnv.PYRIC_LIVE_BRIDGE_URL = bridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL = baseOrigin;
  childEnv.PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE = '1';
  childEnv.PYRIC_LIVE_PROJECT_ID = PROJECT_ID;
  childEnv.PYRIC_LIVE_IOS_APP_ID = IOS_APP_ID;
  return childEnv;
}

function parseTaggedPayload(
  requests: ReadonlyArray<{ readonly rawBody: string }>,
  tag: string,
): Record<string, unknown> {
  const match = requests.find((req) => req.rawBody.includes(`"tag":"${tag}"`));
  expect(match, `missing tagged request ${tag}`).toBeDefined();
  const parsed = JSON.parse(match!.rawBody) as { data: { payload: Record<string, unknown> } };
  return parsed.data.payload;
}

function assertUntypedBoundaryWire(payload: Record<string, unknown>): void {
  expect(payload.intZero).toEqual({ '@type': LONG, value: '0' });
  expect(payload.intOne).toEqual({ '@type': LONG, value: '1' });
  expect(payload.intNegOne).toEqual({ '@type': LONG, value: '-1' });
  expect(payload.int64Zero).toEqual({ '@type': LONG, value: '0' });
  expect(payload.int64Twelve).toEqual({ '@type': LONG, value: '12' });
  expect(payload.int64SafeMax).toEqual({ '@type': LONG, value: '9007199254740991' });
  expect(payload.int64AboveSafe).toEqual({ '@type': LONG, value: '9007199254740992' });
  expect(payload.int64Odd).toEqual({ '@type': LONG, value: '9007199254740993' });
  expect(payload.int64NegOdd).toEqual({ '@type': LONG, value: '-9007199254740993' });
  expect(payload.int64Max).toEqual({ '@type': LONG, value: '9223372036854775807' });
  expect(payload.int64Min).toEqual({ '@type': LONG, value: '-9223372036854775808' });
  expect(payload.uintZero).toEqual({ '@type': ULONG, value: '0' });
  expect(payload.uintOne).toEqual({ '@type': ULONG, value: '1' });
  expect(payload.uint64Zero).toEqual({ '@type': ULONG, value: '0' });
  expect(payload.uint64Small).toEqual({ '@type': ULONG, value: '42' });
  expect(payload.uint64SignedMax).toEqual({ '@type': ULONG, value: '9223372036854775807' });
  expect(payload.uint64AboveSignedMax).toEqual({ '@type': ULONG, value: '9223372036854775808' });
  expect(payload.uint64Max).toEqual({ '@type': ULONG, value: '18446744073709551615' });
  expect(payload.int8Min).toBe(-128);
  expect(payload.int16Min).toBe(-32768);
  expect(payload.int32Min).toBe(-2147483648);
  expect(payload.int32Max).toBe(2147483647);
  expect(payload.uint8Max).toBe(255);
  expect(payload.uint16Max).toBe(65535);
  expect(payload.uint32Max).toBe(4294967295);
  expect(payload.boolTrue).toBe(true);
  expect(payload.boolFalse).toBe(false);
  expect(payload.nsBoolTrue).toBe(true);
  expect(payload.nsBoolFalse).toBe(false);
  expect(payload.nsInt32Zero).toBe(0);
  expect(payload.nsInt32One).toBe(1);
  expect(payload.nsInt8Zero).toBe(0);
  expect(payload.nsInt8One).toBe(1);
  expect(payload.nsInt64Hundred).toEqual({ '@type': LONG, value: '100' });
  expect(payload.nsInt64Min).toEqual({ '@type': LONG, value: '-9223372036854775808' });
  expect(payload.nsUInt64Above).toEqual({ '@type': ULONG, value: '9223372036854775808' });
  expect(payload.nsUInt64Max).toEqual({ '@type': ULONG, value: '18446744073709551615' });
  expect(payload.doubleWhole).toBe(100);
  expect(payload.doubleFrac).toBe(3.25);
  expect(payload.floatWhole).toBe(100);
  expect(payload.floatFrac).toBe(-2.5);
  expect(payload.cgFloat).toBe(2.5);
  expect(payload.nsDecimal).toBe(12.5);
  expect(payload.decimal).toBe(6.25);
  expect(payload.two63Double).toBe(9223372036854775808);
  expect(payload.e20).toBe(1e20);
  expect(payload.e25).toBe(1e25);
  expect(payload.nullVal).toBeNull();
  expect(payload.boxedNil).toBeNull();
  expect(payload.nestedNil).toBeNull();
}

function assertCodableBoundaryWire(payload: Record<string, unknown>): void {
  expect(payload.itemId).toBe('items/item-1');
  expect(payload.int64Min).toEqual({ '@type': LONG, value: '-9223372036854775808' });
  expect(payload.int64Zero).toEqual({ '@type': LONG, value: '0' });
  expect(payload.int64Odd).toEqual({ '@type': LONG, value: '9007199254740993' });
  expect(payload.int64Max).toEqual({ '@type': LONG, value: '9223372036854775807' });
  expect(payload.uint64Zero).toEqual({ '@type': ULONG, value: '0' });
  expect(payload.uint64Small).toEqual({ '@type': ULONG, value: '42' });
  expect(payload.uint64Above).toEqual({ '@type': ULONG, value: '9223372036854775808' });
  expect(payload.uint64Max).toEqual({ '@type': ULONG, value: '18446744073709551615' });
  expect(payload.int32Val).toBe(42);
  expect(payload.uint32Max).toBe(4294967295);
  expect(payload.doubleWhole).toBe(100);
  expect(payload.floatWhole).toBe(100);
  expect(payload.active).toBe(true);
  expect(payload.amount).toBe(12.5);
  expect(payload.link).toBe('https://example.com/items/item-1');
  expect(payload.empty).toEqual({});
}

afterAll(() => {
  killFunctionsChildren(process.pid);
});

describe('native Swift PyricFunctions callable invocation and serialization live-host conformance', () => {
  test('evaluates CI=true, swift toolchain, and PYRIC_REQUIRE_SWIFT_LIVE skip-gate matrix', () => {
    const okProbe = () => ({ status: 0, stdout: 'Swift 6', stderr: '' });
    const failProbe = () => ({ status: 1, stdout: '', stderr: 'broken' });
    expect(
      probeSwiftLiveToolchain({ env: { CI: 'true' }, whichSwift: () => '/bin/swift', runVersionProbe: okProbe }).skip,
    ).toBe(true);
    expect(
      probeSwiftLiveToolchain({
        env: { CI: 'true', PYRIC_REQUIRE_SWIFT_LIVE: '1' },
        whichSwift: () => '/bin/swift',
        runVersionProbe: okProbe,
      }).skip,
    ).toBe(false);
    expect(
      probeSwiftLiveToolchain({
        env: { PYRIC_REQUIRE_SWIFT_LIVE: '1' },
        whichSwift: () => null,
        runVersionProbe: okProbe,
      }),
    ).toEqual({ skip: false, swiftBinary: null, skipReason: null });
    expect(
      probeSwiftLiveToolchain({ env: {}, whichSwift: () => null, runVersionProbe: okProbe }).skip,
    ).toBe(true);
    expect(
      probeSwiftLiveToolchain({ env: {}, whichSwift: () => '/bin/swift', runVersionProbe: failProbe }).skip,
    ).toBe(true);
    expect(
      probeSwiftLiveToolchain({ env: {}, whichSwift: () => '/bin/swift', runVersionProbe: okProbe }).skip,
    ).toBe(false);
  });

  test(
    'serves v2, v1, grouped, regional, 64-bit wrapper, and raw-envelope functions through FunctionsHttpGateway',
    async () => {
      const host = await startSwiftSerializationHost();
      try {
        const targets: ReadonlyArray<readonly [string, string, string]> = [
          ['itemsEchoV2', 'us-central1', 'v2'],
          ['itemsEchoV1', 'us-central1', 'v1'],
          ['items-echo', 'us-central1', 'v2-grouped'],
          ['items_underscore_v2', 'us-central1', 'v2-underscore'],
          ['regionalItemsV2', 'europe-west1', 'v2'],
          ['regionalItemsV1', 'europe-west1', 'v1'],
        ];
        for (const [name, region, expectedVersion] of targets) {
          const res = await postCallable(host.baseOrigin, name, null, region);
          expect(res.status, `${region}/${name}`).toBe(200);
          const body = (await res.json()) as {
            result: { version: string; region: string; data: unknown; dataType: string };
          };
          expect(body.result.version).toBe(expectedVersion);
          expect(body.result.region).toBe(region);
          expect(body.result.data).toBeNull();
          expect(body.result.dataType).toBe('null');
        }

        for (const fn of ['itemsEchoV2', 'itemsEchoV1']) {
          for (const key of ['nan', 'infinity', 'neg-infinity']) {
            const res = await postCallable(host.baseOrigin, fn, { mode: 'return-value', key });
            expect(res.status, `${fn}:${key}`).toBe(500);
            expect(await res.json()).toEqual({ error: { message: 'INTERNAL', status: 'INTERNAL' } });
          }
        }

        for (const rawInvalid of ['{"data":NaN}', '{"data":Infinity}', '{"data":-Infinity}']) {
          const res = await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
            method: 'POST',
            headers: { 'content-type': JSON_CONTENT_TYPE },
            body: rawInvalid,
          });
          expect(res.status, rawInvalid).toBe(400);
        }

        const unknownNoVal = await postCallable(host.baseOrigin, 'itemsEchoV2', {
          mode: 'return-single-wrapper',
          caseName: 'unknown-type-no-value',
        });
        expect(unknownNoVal.status).toBe(200);
        expect(await unknownNoVal.json()).toEqual({
          result: { '@type': 'type.googleapis.com/unknown.Item' },
        });

        const plainU64 = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'plain-uint64-boundaries',
        });
        expect(plainU64.status).toBe(200);
        expect(await plainU64.text()).toBe(
          '{"result":{"int64Min":-9223372036854775808,"int64Max":9223372036854775807,"uint64AboveSignedMax":9223372036854775808,"uint64Max":18446744073709551615}}',
        );

        const dataEnv = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'data-envelope',
        });
        expect(dataEnv.status).toBe(200);
        expect(Object.keys((await dataEnv.json()) as object)).toEqual(['data']);

        const gzipInit: RequestInit & { decompress?: boolean } = {
          method: 'POST',
          headers: { 'content-type': JSON_CONTENT_TYPE },
          body: JSON.stringify({ data: { caseName: 'gzip-result' } }),
          decompress: false,
        };
        const gzipRes = await fetch(fnUrl(host.baseOrigin, 'itemsRawEnvelope'), gzipInit);
        expect(gzipRes.status).toBe(200);
        expect(gzipRes.headers.get('content-encoding')).toBe('gzip');
        expect(JSON.parse(gunzipSync(Buffer.from(await gzipRes.arrayBuffer())).toString('utf8'))).toEqual({
          result: { compressed: true, big: { '@type': LONG, value: '9223372036854775807' } },
        });

        expect((await postCallable(host.baseOrigin, 'itemsConsumeV2', null)).status).toBe(401);
        expect((await postCallable(host.baseOrigin, 'doesNotExist', null)).status).toBe(404);

        const beaconBody = JSON.stringify({ pid: process.pid, hooks: true, sandbox: `remote:${host.baseOrigin}` });
        const authedBeacon = await fetch(`${host.baseOrigin}${BEACON_PATH}`, {
          method: 'POST',
          headers: { 'content-type': JSON_CONTENT_TYPE, [BEACON_TOKEN_HEADER]: host.beaconToken },
          body: beaconBody,
        });
        expect(authedBeacon.status).toBe(204);
        expect(host.observedRequests.filter((r) => r.pathname === BEACON_PATH)).toHaveLength(0);

        const unauthedBeacon = await fetch(`${host.baseOrigin}${BEACON_PATH}`, {
          method: 'POST',
          headers: { 'content-type': JSON_CONTENT_TYPE },
          body: beaconBody,
        });
        expect(unauthedBeacon.status).toBe(404);
        expect(host.observedRequests.filter((r) => r.pathname === BEACON_PATH)).toHaveLength(1);

        const rawRecords = host.servedRecords.filter((r) => r.exportName === 'itemsRawEnvelope');
        expect(rawRecords).toHaveLength(3);
        for (const record of rawRecords) {
          expect(record.kind).toBeUndefined();
        }
      } finally {
        await host.close();
      }
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    60_000,
  );

  test.skipIf(SWIFT_TOOLCHAIN.skip)(
    'runs FunctionsSerializationLiveHostTests against live HostedRuntime + FunctionsHttpGateway',
    async () => {
      if (SWIFT_TOOLCHAIN.swiftBinary === null) {
        throw new Error('PYRIC_REQUIRE_SWIFT_LIVE=1 requires a runnable swift test toolchain.');
      }
      const swiftScratchDir = join(SWIFT_CLIENT_DIR, SWIFT_LIVE_HOST_SCRATCH_SUBPATH);
      const baseEnv = collectProcessEnv();
      const buildRun = await buildSwiftLiveHostTests({
        swiftBinary: SWIFT_TOOLCHAIN.swiftBinary,
        repoRoot: REPO_ROOT,
        swiftPackageDir: SWIFT_CLIENT_DIR,
        swiftScratchDir,
        env: baseEnv,
      });
      const buildDetails = formatSubprocessFailure('build', buildRun.attempt, buildRun.result);
      expect(buildRun.result.timedOut, buildDetails).toBe(false);
      expect(buildRun.result.exitCode, buildDetails).toBe(0);

      const host = await startSwiftSerializationHost();
      try {
        const testResult = await runManagedSubprocess({
          command: SWIFT_TOOLCHAIN.swiftBinary,
          args: [
            'test',
            '--skip-build',
            '--disable-xctest',
            '--disable-index-store',
            '-Xswiftc',
            '-gnone',
            '--no-parallel',
            '--package-path',
            SWIFT_CLIENT_DIR,
            '--scratch-path',
            swiftScratchDir,
            '--filter',
            'FunctionsSerializationLiveHostTests',
          ],
          cwd: REPO_ROOT,
          env: buildSwiftSerializationEnv(baseEnv, host.baseOrigin, host.bridgeUrl),
          timeoutMs: SWIFT_TEST_TIMEOUT_MS,
        });
        const combined = `${testResult.stdout}\n${testResult.stderr}`;
        const testDetails = formatSubprocessFailure('test', 1, testResult);
        expect(testResult.timedOut, testDetails).toBe(false);
        expect(testResult.exitCode, testDetails).toBe(0);
        expect(combined, testDetails).not.toContain('with 0 tests');
        for (const marker of EXPECTED_MARKERS) {
          expect(combined, testDetails).toContain(marker);
        }

        expect(host.observedRequests.length).toBeGreaterThan(0);
        for (const req of host.observedRequests) {
          expect(req.method, req.pathname).toBe('POST');
          expect(req.contentType, req.pathname).toBe(JSON_CONTENT_TYPE);
          expect(req.search, `${req.pathname}${req.search}`).toBe('');
          if (req.pathname === fnPath('doesNotExist') && req.rawBodyByteLength === 0) {
            // gateway.handle writes 404 synchronously before Bun's node:http emits body chunks.
            expect(req.responseStatus, req.pathname).toBe(404);
            expect(req.contentLength, req.pathname).toBe(String('{"data":null}'.length));
            continue;
          }
          expect(req.bodyEnded, req.pathname).toBe(true);
          expect(req.contentLength, req.pathname).toBe(String(req.rawBodyByteLength));
          const parsed = JSON.parse(req.rawBody) as Record<string, unknown>;
          expect(Object.keys(parsed), req.rawBody).toEqual(['data']);
        }

        const countPath = (pathname: string): number =>
          host.observedRequests.filter((req) => req.pathname === pathname).length;

        expect(countPath(fnPath('neverCalledSentinel'))).toBe(0);
        expect(countPath(BEACON_PATH)).toBe(0);
        expect(host.healthMethods.filter((method) => method === 'POST')).toEqual([]);
        expect(countPath(fnPath('items-echo'))).toBe(2);
        expect(countPath(fnPath('items_underscore_v2'))).toBe(1);
        expect(countPath(fnPath('regionalItemsV2', 'europe-west1'))).toBe(2);
        expect(countPath(fnPath('regionalItemsV1', 'europe-west1'))).toBe(1);
        expect(countPath(fnPath('itemsConsumeV2'))).toBe(2);
        expect(countPath(fnPath('doesNotExist'))).toBe(1);
        expect(countPath(fnPath('itemsEchoV2'))).toBeGreaterThan(0);
        expect(countPath(fnPath('itemsEchoV1'))).toBeGreaterThan(0);
        expect(countPath(fnPath('itemsStreamV2'))).toBeGreaterThan(0);
        expect(countPath(fnPath('itemsRawEnvelope'))).toBeGreaterThan(0);

        const consumeRequests = host.observedRequests.filter(
          (req) => req.pathname === fnPath('itemsConsumeV2'),
        );
        expect(consumeRequests[0]?.hasAppCheck).toBe(true);
        expect(consumeRequests[1]?.hasAppCheck).toBe(true);
        expect(consumeRequests[0]?.appCheckToken).not.toBe(consumeRequests[1]?.appCheckToken);

        const limitedUseMints = host.observedBridgeOps.filter(
          (op) => op === 'appCheck.getLimitedUseToken',
        );
        expect(limitedUseMints).toHaveLength(2);
        const authTokenOps = host.observedBridgeOps.filter((op) => op === 'auth.getIdToken');
        expect(authTokenOps).toHaveLength(0);

        assertUntypedBoundaryWire(parseTaggedPayload(host.observedRequests, 'int64-boundary-v2'));
        assertCodableBoundaryWire(parseTaggedPayload(host.observedRequests, 'codable-boundary-v2'));

        const snakePayload = parseTaggedPayload(host.observedRequests, 'codable-snake-v2');
        expect(snakePayload.item_id).toBe('items/snake-1');
        expect(snakePayload.big_id).toEqual({ '@type': LONG, value: '-9223372036854775808' });
        expect(snakePayload.created_at).toBe('2026-01-02T03:04:05Z');
        expect(snakePayload.raw_bytes).toBe('AQID');
        expect(snakePayload.my_url_value).toBe('https://example.com/docs/doc-1');
        expect(snakePayload.pos_inf).toBe('INF');
        expect(snakePayload.neg_inf).toBe('-INF');
        expect(snakePayload.nan_val).toBe('NAN');
        expect(snakePayload.meta_map).toEqual({ camelKey: { '@type': LONG, value: '7' } });
        expect(snakePayload.context_note).toBe('ctx-1');

        const servedCallables = new Set(
          host.servedRecords.filter((r) => r.kind === 'callable').map((r) => r.exportName),
        );
        for (const expected of [
          'itemsEchoV2',
          'itemsEchoV1',
          'items-echo',
          'items_underscore_v2',
          'regionalItemsV2',
          'regionalItemsV1',
          'itemsConsumeV2',
          'itemsStreamV2',
        ]) {
          expect(servedCallables.has(expected), expected).toBe(true);
        }
        expect(servedCallables.has('neverCalledSentinel')).toBe(false);
        expect(
          host.servedRecords.some(
            (r) => r.exportName === 'itemsRawEnvelope' && r.kind === undefined,
          ),
        ).toBe(true);
      } finally {
        await host.close();
      }
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
