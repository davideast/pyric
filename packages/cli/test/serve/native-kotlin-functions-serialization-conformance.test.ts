/**
 * Live-host conformance harness for the Kotlin client SDK's
 * `functions-kotlin` Callable Invocation & Wire Serialization slice.
 *
 * Boots an isolated `HostedRuntime`, WebSocket bridge, and real
 * `createFunctionsHttpGateway` + `spawnFunctionsChild` running
 * `firebase-functions` (v2 `onCall`, v1 `https.onCall`, grouped, regional,
 * streaming, and `onRequest` raw-envelope handlers), exercises the wire
 * contract directly, and runs the Kotlin live-host suites via Gradle.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { functionsChildrenOf, killFunctionsChildren } from '../functions-http/children.js';
import {
  assertExactJUnitXml,
  detectJavaMajor,
  isCompatibleGradleJdk,
  KOTLIN_SERIALIZATION_PROJECT_ID,
  runKotlinSerializationGradleTests,
  shouldSkipKotlinSerializationGradleRun,
  startKotlinSerializationFunctionsHost,
} from './native-kotlin-functions-serialization-fixture.js';

const LONG = 'type.googleapis.com/google.protobuf.Int64Value';
const ULONG = 'type.googleapis.com/google.protobuf.UInt64Value';
const JSON_UTF8 = 'application/json; charset=utf-8';

const INVOCATION_SUITE = 'dev.pyric.e2e.FunctionsLiveHostInvocationAndInt64Test';
const VALIDATION_SUITE = 'dev.pyric.e2e.FunctionsLiveHostPayloadValidationTest';

const DETECTED_JAVA_MAJOR = detectJavaMajor();
const HAS_COMPATIBLE_JDK = isCompatibleGradleJdk(DETECTED_JAVA_MAJOR);
const SKIPS_GRADLE_RUN = shouldSkipKotlinSerializationGradleRun(
  process.env,
  DETECTED_JAVA_MAJOR,
);

function fnUrl(baseOrigin: string, name: string, region = 'us-central1'): string {
  return `${baseOrigin}/${KOTLIN_SERIALIZATION_PROJECT_ID}/${region}/${name}`;
}

function fnPath(name: string, region = 'us-central1'): string {
  return `/${KOTLIN_SERIALIZATION_PROJECT_ID}/${region}/${name}`;
}

async function postCallable(
  baseOrigin: string,
  name: string,
  data: unknown,
  region = 'us-central1',
): Promise<Response> {
  return fetch(fnUrl(baseOrigin, name, region), {
    method: 'POST',
    headers: { 'content-type': JSON_UTF8 },
    body: JSON.stringify({ data }),
  });
}

afterAll(() => {
  killFunctionsChildren(process.pid);
});

describe('native Kotlin Cloud Functions callable invocation and serialization live-host conformance', () => {
  test('evaluates CI=true, JDK 17..24, and PYRIC_REQUIRE_KOTLIN_LIVE skip-gate matrix', () => {
    expect(shouldSkipKotlinSerializationGradleRun({ CI: 'true' }, 21)).toBe(true);
    expect(
      shouldSkipKotlinSerializationGradleRun({ CI: 'true', PYRIC_REQUIRE_KOTLIN_LIVE: '1' }, 21),
    ).toBe(false);
    expect(
      shouldSkipKotlinSerializationGradleRun({ PYRIC_REQUIRE_KOTLIN_LIVE: '1' }, null),
    ).toBe(false);
    expect(shouldSkipKotlinSerializationGradleRun({}, 11)).toBe(true);
    expect(shouldSkipKotlinSerializationGradleRun({}, 17)).toBe(false);
    expect(shouldSkipKotlinSerializationGradleRun({}, 21)).toBe(false);
    expect(shouldSkipKotlinSerializationGradleRun({}, 24)).toBe(false);
    expect(shouldSkipKotlinSerializationGradleRun({}, 27)).toBe(true);
    expect(shouldSkipKotlinSerializationGradleRun({}, null)).toBe(true);
  });

  test(
    'serves v2, v1, grouped, regional, 64-bit wrapper, and raw-envelope functions through FunctionsHttpGateway',
    async () => {
      const host = await startKotlinSerializationFunctionsHost();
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

        for (const key of ['undefined', 'null']) {
          const res = await postCallable(host.baseOrigin, 'itemsEchoV2', {
            mode: 'return-value',
            key,
          });
          expect(res.status).toBe(200);
          expect(await res.json()).toEqual({ result: null });
        }

        const dateRes = await postCallable(host.baseOrigin, 'itemsEchoV2', {
          mode: 'return-value',
          key: 'date',
        });
        expect(dateRes.status).toBe(200);
        expect(await dateRes.json()).toEqual({ result: {} });

        for (const fn of ['itemsEchoV2', 'itemsEchoV1']) {
          for (const key of ['nan', 'infinity', 'neg-infinity']) {
            const res = await postCallable(host.baseOrigin, fn, {
              mode: 'return-value',
              key,
            });
            expect(res.status, `${fn}:${key}`).toBe(500);
            expect(await res.json()).toEqual({
              error: { message: 'INTERNAL', status: 'INTERNAL' },
            });
          }
        }

        for (const rawInvalid of ['{"data":NaN}', '{"data":Infinity}', '{"data":-Infinity}']) {
          const res = await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
            method: 'POST',
            headers: { 'content-type': JSON_UTF8 },
            body: rawInvalid,
          });
          expect(res.status, rawInvalid).toBe(400);
        }

        const rawWireRes = await postCallable(host.baseOrigin, 'itemsEchoV2', {
          mode: 'echo-raw-wire',
          payload: {
            zero: { '@type': LONG, value: '0' },
            big: { '@type': LONG, value: '9007199254740993' },
            ubig: { '@type': ULONG, value: '18446744073709551615' },
          },
        });
        expect(rawWireRes.status).toBe(200);
        const rawWireJson = (await rawWireRes.json()) as {
          result: {
            echoedFromRaw: Record<string, unknown>;
            serverDecoded: { zero: number; big: number; ubig: number };
            rawBodyText: string;
          };
        };
        expect(rawWireJson.result.echoedFromRaw).toEqual({
          zero: { '@type': LONG, value: '0' },
          big: { '@type': LONG, value: '9007199254740993' },
          ubig: { '@type': ULONG, value: '18446744073709551615' },
        });
        expect(rawWireJson.result.serverDecoded.zero).toBe(0);
        expect(rawWireJson.result.serverDecoded.big).toBe(9007199254740992);
        expect(rawWireJson.result.rawBodyText).toContain('"9007199254740993"');

        for (const payload of [
          { '@type': 'type.googleapis.com/unknown.Item', value: '1' },
          { '@type': LONG, value: 'abc' },
        ]) {
          const res = await postCallable(host.baseOrigin, 'itemsEchoV2', payload);
          expect(res.status, JSON.stringify(payload)).toBe(500);
          expect(await res.json()).toEqual({
            error: { message: 'INTERNAL', status: 'INTERNAL' },
          });
        }

        const matrixRes = await postCallable(host.baseOrigin, 'itemsEchoV2', {
          mode: 'return-int64-matrix',
        });
        expect(matrixRes.status).toBe(200);
        const matrixJson = (await matrixRes.json()) as { result: Record<string, unknown> };
        expect(matrixJson.result.int64Max).toEqual({ '@type': LONG, value: '9223372036854775807' });
        expect(matrixJson.result.uint64Max).toEqual({
          '@type': ULONG,
          value: '18446744073709551615',
        });

        for (const caseName of [
          'unknown-type-with-nested-int64',
          'int64-abc',
          'uint64-neg-zero',
          'uint64-overflow',
        ]) {
          const res = await postCallable(host.baseOrigin, 'itemsEchoV2', {
            mode: 'return-single-wrapper',
            caseName,
          });
          expect(res.status, caseName).toBe(200);
        }

        const dataEnv = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'data-envelope',
        });
        expect(dataEnv.status).toBe(200);
        expect(Object.keys((await dataEnv.json()) as object)).toEqual(['data']);

        const dataNullAndResult = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'data-null-and-result',
        });
        expect(await dataNullAndResult.text()).toBe('{"data":null,"result":"from-result"}');

        const trailingRes = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'trailing-json',
        });
        expect(await trailingRes.text()).toBe('{"result":"ok"} trailing');

        const overflowRes = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'overflow-pos-inf',
        });
        expect(await overflowRes.text()).toBe('{"result":1e309}');

        const hugeIntRes = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'overflow-huge-int',
        });
        expect(await hugeIntRes.text()).toBe(`{"result":${'9'.repeat(310)}}`);

        const noContentRes = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'no-content-204',
        });
        expect(noContentRes.status).toBe(204);

        const gzipInit: RequestInit & { decompress?: boolean } = {
          method: 'POST',
          headers: { 'content-type': JSON_UTF8 },
          body: JSON.stringify({ data: { caseName: 'gzip-result' } }),
          decompress: false,
        };
        const gzipRes = await fetch(fnUrl(host.baseOrigin, 'itemsRawEnvelope'), gzipInit);
        expect(gzipRes.status).toBe(200);
        expect(gzipRes.headers.get('content-encoding')).toBe('gzip');
        const inflated = gunzipSync(Buffer.from(await gzipRes.arrayBuffer())).toString('utf8');
        expect(JSON.parse(inflated)).toEqual({
          result: {
            compressed: true,
            big: { '@type': LONG, value: '9223372036854775807' },
          },
        });

        expect((await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'))).status).toBe(400);
        expect(
          (
            await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
              method: 'POST',
              headers: { 'content-type': JSON_UTF8 },
              body: '{}',
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
              method: 'POST',
              headers: { 'content-type': JSON_UTF8 },
              body: JSON.stringify({ data: null, extra: 1 }),
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
              method: 'POST',
              headers: { 'content-type': 'text/plain' },
              body: JSON.stringify({ data: null }),
            })
          ).status,
        ).toBe(400);
        expect((await postCallable(host.baseOrigin, 'itemsConsumeV2', null)).status).toBe(401);
        expect((await postCallable(host.baseOrigin, 'doesNotExist', null)).status).toBe(404);

        const callableExports = new Set(
          host.servedRecords
            .filter((record) => record.kind === 'callable')
            .map((record) => record.exportName),
        );
        for (const expected of [
          'itemsEchoV2',
          'itemsEchoV1',
          'items-echo',
          'items_underscore_v2',
          'regionalItemsV2',
          'regionalItemsV1',
          'itemsConsumeV2',
        ]) {
          expect(callableExports.has(expected), expected).toBe(true);
        }
        const rawRecords = host.servedRecords.filter(
          (record) => record.exportName === 'itemsRawEnvelope',
        );
        expect(rawRecords.length).toBe(7);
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

  test.skipIf(SKIPS_GRADLE_RUN)(
    'runs Kotlin callable invocation, 64-bit serialization, and validation suites against live host',
    async () => {
      if (!HAS_COMPATIBLE_JDK) {
        throw new Error(
          `PYRIC_REQUIRE_KOTLIN_LIVE=1 requires JDK 17..24 on PATH or JAVA_HOME (detected: ${String(DETECTED_JAVA_MAJOR)})`,
        );
      }

      const host = await startKotlinSerializationFunctionsHost();
      try {
        const { exitCode, stdout, stderr } = await runKotlinSerializationGradleTests(
          host.baseOrigin,
          host.bridgeUrl,
          [INVOCATION_SUITE, VALIDATION_SUITE],
        );
        const combined = `${stdout}\n${stderr}`;
        expect(exitCode, combined).toBe(0);

        assertExactJUnitXml(INVOCATION_SUITE, 3, [
          'PYRIC_KT_FUNCTIONS_NAMED_CALLABLE_VERIFIED=1',
          'PYRIC_KT_FUNCTIONS_NAME_GUARD_VERIFIED=1',
          'PYRIC_KT_FUNCTIONS_INT64_VERIFIED=1',
        ]);
        assertExactJUnitXml(VALIDATION_SUITE, 2, [
          'PYRIC_KT_FUNCTIONS_PAYLOAD_VALIDATION_VERIFIED=1',
          'PYRIC_KT_FUNCTIONS_DECODE_VALIDATION_VERIFIED=1',
        ]);

        expect(host.observedRequests.length).toBeGreaterThan(0);
        for (const req of host.observedRequests) {
          expect(req.method, req.pathname).toBe('POST');
          expect(req.contentType, req.pathname).toBe(JSON_UTF8);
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
        for (const req of consumeRequests) {
          expect(req.hasAppCheck).toBe(true);
        }

        const limitedUseMints = host.observedBridgeOps.filter(
          (op) => op === 'appCheck.getLimitedUseToken',
        );
        expect(limitedUseMints).toHaveLength(2);
        const standardAppCheckMints = host.observedBridgeOps.filter(
          (op) => op === 'appCheck.getToken',
        );
        expect(standardAppCheckMints).toHaveLength(0);

        const boundaryReq = host.observedRequests.find((req) =>
          req.rawBody.includes('"tag":"int64-boundary-v2"'),
        );
        expect(boundaryReq).toBeDefined();
        const boundaryData = (
          JSON.parse(boundaryReq!.rawBody) as {
            data: { payload: Record<string, unknown> };
          }
        ).data.payload;
        expect(boundaryData.longZero).toEqual({ '@type': LONG, value: '0' });
        expect(boundaryData.longSmall).toEqual({ '@type': LONG, value: '42' });
        expect(boundaryData.safeMax).toEqual({ '@type': LONG, value: '9007199254740991' });
        expect(boundaryData.aboveSafe).toEqual({ '@type': LONG, value: '9007199254740992' });
        expect(boundaryData.odd).toEqual({ '@type': LONG, value: '9007199254740993' });
        expect(boundaryData.int64Max).toEqual({ '@type': LONG, value: '9223372036854775807' });
        expect(boundaryData.int64Min).toEqual({ '@type': LONG, value: '-9223372036854775808' });
        expect(boundaryData.intMax).toBe(2147483647);
        expect(boundaryData.shortMin).toBe(-32768);
        expect(boundaryData.byteMin).toBe(-128);
        expect(boundaryData.two63Double).toBe(9223372036854775808);
        expect(boundaryData.e20).toBe(1e20);
        expect(boundaryData.longArray).toEqual([
          { '@type': LONG, value: '-9223372036854775808' },
          { '@type': LONG, value: '0' },
          { '@type': LONG, value: '9007199254740993' },
          { '@type': LONG, value: '9223372036854775807' },
        ]);
        expect(boundaryData.floatArray).toEqual([-2.5, 0, 1.5]);
        expect(boundaryData.shortArray).toEqual([-32768, 0, 32767]);
        expect(boundaryData.byteArray).toEqual([-128, 0, 127]);
        expect(boundaryData.intArray).toEqual([-2147483648, 0, 2147483647]);
        expect(boundaryData.doubleArray).toEqual([-3.25, 0, 4.5]);
        expect(boundaryData.booleanArray).toEqual([true, false, true]);

        const servedCallables = new Set(
          host.servedRecords
            .filter((record) => record.kind === 'callable')
            .map((record) => record.exportName),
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
            (record) => record.exportName === 'itemsRawEnvelope' && record.kind === undefined,
          ),
        ).toBe(true);
      } finally {
        await host.close();
      }
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    180_000,
  );
});
