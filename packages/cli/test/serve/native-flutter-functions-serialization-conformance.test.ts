/**
 * Live-host conformance harness for the Flutter client SDK's
 * `functions-flutter` Callable Invocation & Wire Serialization slice.
 *
 * Boots an isolated `HostedRuntime`, WebSocket bridge, and real
 * `createFunctionsHttpGateway` + `spawnFunctionsChild` running
 * `firebase-functions` (v2 `onCall`, v1 `https.onCall`, grouped, regional,
 * streaming, and `onRequest` raw-envelope handlers), exercises the wire
 * contract directly, runs the Flutter live-host suites with `--machine`, and
 * verifies `functions_serializer.dart` compiled with `dart compile js` against
 * live host responses.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { functionsChildrenOf, killFunctionsChildren } from '../functions-http/children.js';
import {
  detectFlutterBinary,
  shouldSkipLiveFlutterRun,
  summarizeFlutterMachineOutput,
} from './native-flutter-crashlytics-live-host-fixture.js';
import {
  runDart2JsSerializerCheck,
  runFlutterSerializationMachineTest,
  SERIALIZATION_PROJECT_ID,
  startSerializationFunctionsHost,
} from './native-flutter-functions-serialization-fixture.js';

const LONG = 'type.googleapis.com/google.protobuf.Int64Value';
const ULONG = 'type.googleapis.com/google.protobuf.UInt64Value';

const DETECTED_FLUTTER = detectFlutterBinary();
const SKIPS_FLUTTER_SUBPROCESS = shouldSkipLiveFlutterRun(
  DETECTED_FLUTTER,
  process.env,
);

const LIVE_HOST_SUITES = [
  'test/live_host/functions_invocation_and_int64_live_host_test.dart',
  'test/live_host/functions_payload_validation_live_host_test.dart',
] as const;

const EXPECTED_MARKERS = [
  'PYRIC_FLUTTER_FUNCTIONS_NAMED_CALLABLE_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_NAME_GUARD_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_INT64_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_PAYLOAD_VALIDATION_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_TYPE_WRAPPER_VERIFIED=1',
] as const;

function fnUrl(baseOrigin: string, name: string, region = 'us-central1'): string {
  return `${baseOrigin}/${SERIALIZATION_PROJECT_ID}/${region}/${name}`;
}

function fnPath(name: string, region = 'us-central1'): string {
  return `/${SERIALIZATION_PROJECT_ID}/${region}/${name}`;
}

async function postCallable(
  baseOrigin: string,
  name: string,
  data: unknown,
  region = 'us-central1',
): Promise<Response> {
  return fetch(fnUrl(baseOrigin, name, region), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data }),
  });
}

afterAll(() => {
  killFunctionsChildren(process.pid);
});

describe('Flutter pyric_functions callable invocation and serialization live-host conformance', () => {
  test(
    'serves v2, v1, grouped, regional, 64-bit wrapper, and raw-envelope functions through FunctionsHttpGateway',
    async () => {
      const host = await startSerializationFunctionsHost();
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

        const rawWireRes = await postCallable(host.baseOrigin, 'itemsEchoV2', {
          mode: 'echo-raw-wire',
          payload: {
            big: { '@type': LONG, value: '9007199254740993' },
            ubig: { '@type': ULONG, value: '18446744073709551615' },
          },
        });
        expect(rawWireRes.status).toBe(200);
        const rawWireJson = (await rawWireRes.json()) as {
          result: {
            echoedFromRaw: Record<string, unknown>;
            serverDecoded: { big: number; ubig: number };
            rawBodyText: string;
          };
        };
        expect(rawWireJson.result.echoedFromRaw).toEqual({
          big: { '@type': LONG, value: '9007199254740993' },
          ubig: { '@type': ULONG, value: '18446744073709551615' },
        });
        expect(rawWireJson.result.serverDecoded.big).toBe(9007199254740992);
        expect(rawWireJson.result.rawBodyText).toContain('"9007199254740993"');

        const rejectedInbound: readonly unknown[] = [
          { '@type': 'type.googleapis.com/unknown.Item', value: '1' },
          { '@type': 123, value: '1' },
          { '@type': true, value: '1' },
          { '@type': [LONG], value: '1' },
          { '@type': { name: LONG }, value: '1' },
          { '@type': LONG, value: 'abc' },
        ];
        for (const payload of rejectedInbound) {
          const res = await postCallable(host.baseOrigin, 'itemsEchoV2', payload);
          expect(res.status, JSON.stringify(payload)).toBe(500);
          expect(await res.json()).toEqual({
            error: { message: 'INTERNAL', status: 'INTERNAL' },
          });
        }

        const nullTypeRes = await postCallable(host.baseOrigin, 'itemsEchoV2', {
          '@type': null,
          value: 'plain',
        });
        expect(nullTypeRes.status).toBe(200);
        const nullTypeJson = (await nullTypeRes.json()) as {
          result: { data: Record<string, unknown> };
        };
        expect(nullTypeJson.result.data).toEqual({ '@type': null, value: 'plain' });

        const matrixRes = await postCallable(host.baseOrigin, 'itemsEchoV2', {
          mode: 'return-int64-matrix',
        });
        expect(matrixRes.status).toBe(200);
        const matrixJson = (await matrixRes.json()) as {
          result: Record<string, unknown>;
        };
        expect(matrixJson.result.int64Max).toEqual({
          '@type': LONG,
          value: '9223372036854775807',
        });
        expect(matrixJson.result.uint64Max).toEqual({
          '@type': ULONG,
          value: '18446744073709551615',
        });

        for (const caseName of ['unknown-type', 'int-type', 'uint64-neg-zero']) {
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

        const overflowRes = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'overflow-pos-inf',
        });
        expect(overflowRes.status).toBe(200);
        expect(await overflowRes.text()).toBe('{"result":1e309}');

        const missingRes = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'missing-envelope',
        });
        expect(await missingRes.text()).toBe('{}');

        const noContentRes = await postCallable(host.baseOrigin, 'itemsRawEnvelope', {
          caseName: 'no-content-204',
        });
        expect(noContentRes.status).toBe(204);

        const gzipInit: RequestInit & { decompress?: boolean } = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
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

        const getRes = await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'));
        expect(getRes.status).toBe(400);

        const missingDataRes = await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(missingDataRes.status).toBe(400);

        const extraKeyRes = await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: null, extra: 1 }),
        });
        expect(extraKeyRes.status).toBe(400);

        const textPlainRes = await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({ data: null }),
        });
        expect(textPlainRes.status).toBe(400);

        const unauthConsume = await postCallable(host.baseOrigin, 'itemsConsumeV2', null);
        expect(unauthConsume.status).toBe(401);

        const unknownRes = await postCallable(host.baseOrigin, 'doesNotExist', null);
        expect(unknownRes.status).toBe(404);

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
        expect(rawRecords.length).toBe(6);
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

  test.skipIf(SKIPS_FLUTTER_SUBPROCESS)(
    'runs Flutter callable invocation, 64-bit serialization, and validation suites against live host',
    async () => {
      if (DETECTED_FLUTTER === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startSerializationFunctionsHost();
      try {
        const { exitCode, stdout, stderr } = await runFlutterSerializationMachineTest(
          DETECTED_FLUTTER,
          host.baseOrigin,
          host.bridgeUrl,
          LIVE_HOST_SUITES,
        );
        const combined = `${stdout}\n${stderr}`;
        expect(exitCode, combined).toBe(0);

        const summary = summarizeFlutterMachineOutput(stdout);
        expect(summary.failed, combined).toBe(0);
        expect(summary.skipped, combined).toBe(0);
        expect(summary.passed, combined).toBe(5);
        for (const marker of EXPECTED_MARKERS) {
          expect(stdout, `missing marker ${marker}`).toContain(marker);
        }

        expect(host.observedRequests.length).toBeGreaterThan(0);
        for (const req of host.observedRequests) {
          expect(req.method, req.pathname).toBe('POST');
          expect(req.contentType, req.pathname).toBe('application/json');
          expect(req.search, `${req.pathname}${req.search}`).toBe('');
          expect(req.contentLength, req.pathname).toBe(String(req.rawBodyByteLength));
          const parsed = JSON.parse(req.rawBody) as Record<string, unknown>;
          expect(Object.keys(parsed), req.rawBody).toEqual(['data']);
        }

        const countPath = (pathname: string): number =>
          host.observedRequests.filter((req) => req.pathname === pathname).length;

        expect(countPath(fnPath('neverCalledSentinel'))).toBe(0);
        expect(host.healthMethods.filter((method) => method === 'POST')).toEqual([]);
        expect(countPath(fnPath('items-echo'))).toBe(1);
        expect(countPath(fnPath('items_underscore_v2'))).toBe(1);
        expect(countPath(fnPath('regionalItemsV2', 'europe-west1'))).toBe(2);
        expect(countPath(fnPath('regionalItemsV1', 'europe-west1'))).toBe(1);
        expect(countPath(fnPath('itemsConsumeV2'))).toBe(2);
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

        const boundaryReq = host.observedRequests.find((req) =>
          req.rawBody.includes('"tag":"int64-boundary-v2"'),
        );
        expect(boundaryReq).toBeDefined();
        const boundaryData = (
          JSON.parse(boundaryReq!.rawBody) as {
            data: { payload: Record<string, unknown> };
          }
        ).data.payload;
        expect(boundaryData.safeMax).toBe(9007199254740991);
        expect(boundaryData.safeMin).toBe(-9007199254740991);
        expect(boundaryData.aboveSafe).toEqual({
          '@type': LONG,
          value: '9007199254740992',
        });
        expect(boundaryData.belowSafe).toEqual({
          '@type': LONG,
          value: '-9007199254740992',
        });
        expect(boundaryData.int64Max).toEqual({
          '@type': LONG,
          value: '9223372036854775807',
        });
        expect(boundaryData.int64Min).toEqual({
          '@type': LONG,
          value: '-9223372036854775808',
        });
        expect(boundaryData.bigZero).toEqual({ '@type': LONG, value: '0' });
        expect(boundaryData.bigAboveInt64).toEqual({
          '@type': ULONG,
          value: '9223372036854775808',
        });
        expect(boundaryData.bigMaxUint64).toEqual({
          '@type': ULONG,
          value: '18446744073709551615',
        });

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

  test.skipIf(SKIPS_FLUTTER_SUBPROCESS)(
    'verifies functions_serializer.dart compiled with dart2js against live host responses and wire',
    async () => {
      if (DETECTED_FLUTTER === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startSerializationFunctionsHost();
      try {
        const [matrixRes, posRes, negRes] = await Promise.all([
          postCallable(host.baseOrigin, 'itemsEchoV2', { mode: 'return-int64-matrix' }),
          postCallable(host.baseOrigin, 'itemsRawEnvelope', { caseName: 'overflow-pos-inf' }),
          postCallable(host.baseOrigin, 'itemsRawEnvelope', { caseName: 'overflow-neg-inf' }),
        ]);
        expect(matrixRes.status).toBe(200);
        expect(posRes.status).toBe(200);
        expect(negRes.status).toBe(200);

        const [liveMatrixJson, liveOverflowPosJson, liveOverflowNegJson] =
          await Promise.all([matrixRes.text(), posRes.text(), negRes.text()]);

        const jsResult = await runDart2JsSerializerCheck(DETECTED_FLUTTER, {
          liveMatrixJson,
          liveOverflowPosJson,
          liveOverflowNegJson,
        });
        expect(jsResult.failures).toEqual([]);

        const wireBody = JSON.stringify(jsResult.encodedWire);
        const echoRes = await fetch(fnUrl(host.baseOrigin, 'itemsEchoV2'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: wireBody,
        });
        expect(echoRes.status).toBe(200);
        const echoJson = (await echoRes.json()) as {
          result: {
            rawBodyText: string;
            echoedFromRaw: Record<string, unknown>;
          };
        };
        expect(echoJson.result.rawBodyText).toBe(wireBody);
        expect(echoJson.result.echoedFromRaw.minInt64).toEqual({
          '@type': LONG,
          value: '-9223372036854775808',
        });
        expect(echoJson.result.echoedFromRaw.maxExactJsInt64).toEqual({
          '@type': LONG,
          value: '9223372036854774784',
        });
        expect(echoJson.result.echoedFromRaw.e25).toBe(1e25);
        expect(echoJson.result.echoedFromRaw.maxFinite).toBe(Number.MAX_VALUE);
        expect(echoJson.result.echoedFromRaw.bigMaxUint64).toEqual({
          '@type': ULONG,
          value: '18446744073709551615',
        });
      } finally {
        await host.close();
      }
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    120_000,
  );
});
