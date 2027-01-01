/**
 * Live-host conformance harness for the Flutter client SDK's
 * `functions-flutter` Structured Errors, Timeouts & Cancellation slice.
 *
 * Boots an isolated `HostedRuntime`, WebSocket bridge, and real
 * `createFunctionsHttpGateway` + `createFunctionsGuardPolicy` +
 * `spawnFunctionsChild` instance running `firebase-functions` (plus a
 * `reloading` gateway for real HTTP 503 responses), exercises the wire
 * contract directly, and runs the Flutter live-host suites with `--machine`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { functionsChildrenOf, isAlive, killFunctionsChildren } from '../functions-http/children.js';
import {
  detectFlutterBinary,
  shouldSkipLiveFlutterRun,
  summarizeFlutterMachineOutput,
} from './native-flutter-crashlytics-live-host-fixture.js';
import {
  ERRORS_PROJECT_ID,
  ERRORS_UNAVAILABLE_PROJECT_ID,
  runFlutterErrorsMachineTest,
  startErrorsFunctionsHost,
} from './native-flutter-functions-errors-fixture.js';

const DETECTED_FLUTTER = detectFlutterBinary();
const SKIPS_FLUTTER_SUBPROCESS = shouldSkipLiveFlutterRun(
  DETECTED_FLUTTER,
  process.env,
);

const LIVE_HOST_SUITES = [
  'test/live_host/functions_errors_live_host_test.dart',
  'test/live_host/functions_timeouts_and_dispose_live_host_test.dart',
] as const;

const EXPECTED_MARKERS = [
  'PYRIC_FLUTTER_FUNCTIONS_CANONICAL_ERRORS_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_HTTP_FALLBACKS_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_TIMEOUT_DEADLINE_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_DISPOSE_INFLIGHT_VERIFIED=1',
  'PYRIC_FLUTTER_FUNCTIONS_DISPOSE_HEADERS_AND_POST_VERIFIED=1',
] as const;

const CANONICAL_CODES: ReadonlyArray<readonly [string, string, number]> = [
  ['ok', 'OK', 200],
  ['cancelled', 'CANCELLED', 499],
  ['unknown', 'UNKNOWN', 500],
  ['invalid-argument', 'INVALID_ARGUMENT', 400],
  ['deadline-exceeded', 'DEADLINE_EXCEEDED', 504],
  ['not-found', 'NOT_FOUND', 404],
  ['already-exists', 'ALREADY_EXISTS', 409],
  ['permission-denied', 'PERMISSION_DENIED', 403],
  ['resource-exhausted', 'RESOURCE_EXHAUSTED', 429],
  ['failed-precondition', 'FAILED_PRECONDITION', 400],
  ['aborted', 'ABORTED', 409],
  ['out-of-range', 'OUT_OF_RANGE', 400],
  ['unimplemented', 'UNIMPLEMENTED', 501],
  ['internal', 'INTERNAL', 500],
  ['unavailable', 'UNAVAILABLE', 503],
  ['data-loss', 'DATA_LOSS', 500],
  ['unauthenticated', 'UNAUTHENTICATED', 401],
];

const EXPECTED_ABORTED_TAGS = [
  'timeout-pre-header',
  'timeout-mid-body-plain',
  'timeout-mid-body-gzip',
  'dispose-v2-a',
  'dispose-v2-b',
  'dispose-v1',
  'dispose-url',
  'dispose-shared-pre-header',
  'dispose-shared-mid-body',
  'dispose-shared-sse-pre-header',
  'dispose-shared-sse-mid-stream',
  'dispose-shared-sse-err-body',
  'dispose-register-with',
] as const;

interface ProbeEntry {
  readonly started: boolean;
  readonly flushed: boolean;
  readonly aborted: boolean;
  readonly finished: boolean;
}

type RawFetchInit = RequestInit & { decompress?: boolean };

function fnUrl(baseOrigin: string, name: string, region = 'us-central1'): string {
  return `${baseOrigin}/${ERRORS_PROJECT_ID}/${region}/${name}`;
}

async function postJson(
  url: string,
  data: unknown,
  init?: { signal?: AbortSignal; decompress?: boolean; redirect?: RequestRedirect },
): Promise<Response> {
  const fetchInit: RawFetchInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data }),
  };
  if (init?.signal !== undefined) {
    fetchInit.signal = init.signal;
  }
  if (init?.decompress !== undefined) {
    fetchInit.decompress = init.decompress;
  }
  if (init?.redirect !== undefined) {
    fetchInit.redirect = init.redirect;
  }
  return fetch(url, fetchInit);
}

async function waitForProbe(
  baseOrigin: string,
  tag: string,
  predicate: (entry: ProbeEntry) => boolean,
  timeoutMs = 3_000,
): Promise<ProbeEntry> {
  const deadline = Date.now() + timeoutMs;
  let last: ProbeEntry | null = null;
  while (Date.now() < deadline) {
    const res = await postJson(fnUrl(baseOrigin, 'itemsProbeState'), { tag });
    const body = (await res.json()) as { entry: ProbeEntry | null };
    last = body.entry;
    if (last !== null && predicate(last)) {
      return last;
    }
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 15));
  }
  throw new Error(`Timed out waiting for probe ${tag}; last=${JSON.stringify(last)}`);
}

afterAll(() => {
  killFunctionsChildren(process.pid);
});

describe('Flutter pyric_functions structured errors, timeouts, and cancellation live-host conformance', () => {
  test(
    'serves all 17 canonical HttpsError codes, unhandled INTERNAL, 404/502/503/504, 303, and abort propagation',
    async () => {
      const host = await startErrorsFunctionsHost();
      try {
        for (const exportName of ['itemsErrorV2', 'itemsErrorV1']) {
          for (const [code, canonical, expectedStatus] of CANONICAL_CODES) {
            const res = await postJson(fnUrl(host.baseOrigin, exportName), {
              mode: 'throw',
              code,
              message: `msg-${code}`,
              details: { id: 'items/item-1', code },
            });
            expect(res.status, `${exportName}:${code}`).toBe(expectedStatus);
            expect(await res.json(), `${exportName}:${code}`).toEqual({
              error: {
                status: canonical,
                message: `msg-${code}`,
                details: { id: 'items/item-1', code },
              },
            });
          }

          for (const mode of [
            'throw-sync-error',
            'throw-async-error',
            'throw-string',
            'throw-object',
            'throw-null',
            'throw-unknown-code',
          ]) {
            const res = await postJson(fnUrl(host.baseOrigin, exportName), { mode });
            expect(res.status, `${exportName}:${mode}`).toBe(500);
            const raw = await res.text();
            expect(raw.includes('internal-only-'), `${exportName}:${mode}`).toBe(false);
            expect(JSON.parse(raw)).toEqual({
              error: { status: 'INTERNAL', message: 'INTERNAL' },
            });
          }
        }

        const missingFn = await postJson(fnUrl(host.baseOrigin, 'missingItemFn'), null);
        expect(missingFn.status).toBe(404);
        expect(missingFn.headers.get('content-type')).toContain('text/plain');
        expect(await missingFn.text()).toContain('does not exist');

        const wrongRegion = await postJson(fnUrl(host.baseOrigin, 'regionalItemsV2'), null);
        expect(wrongRegion.status).toBe(404);

        const reloading = await postJson(
          `${host.baseOrigin}/${ERRORS_UNAVAILABLE_PROJECT_ID}/us-central1/itemsErrorV2`,
          null,
        );
        expect(reloading.status).toBe(503);
        expect(reloading.headers.get('retry-after')).toBe('1');
        expect(await reloading.text()).toContain('reloading');

        const dropped = await postJson(fnUrl(host.baseOrigin, 'itemsRawHttp'), {
          mode: 'drop-before-headers',
        });
        expect(dropped.status).toBe(502);

        const redirect303 = await postJson(
          fnUrl(host.baseOrigin, 'itemsRawHttp'),
          {
            mode: 'raw',
            status: 303,
            headers: {
              location: `/${ERRORS_PROJECT_ID}/us-central1/neverCalledSentinel`,
            },
          },
          { redirect: 'manual' },
        );
        expect(redirect303.status).toBe(303);

        const corruptGzip = await postJson(
          fnUrl(host.baseOrigin, 'itemsRawHttp'),
          {
            mode: 'raw',
            status: 503,
            headers: { 'content-encoding': 'gzip' },
            bytesHex: '01020304',
          },
          { decompress: false },
        );
        expect(corruptGzip.status).toBe(503);
        expect(corruptGzip.headers.get('content-encoding')).toBe('gzip');

        const serverTimeout = await postJson(fnUrl(host.baseOrigin, 'itemsShortTimeoutV2'), {
          mode: 'hold',
          tag: 'wire-server-timeout',
          ms: 5_000,
        });
        expect(serverTimeout.status).toBe(504);
        expect(await serverTimeout.text()).toContain('timeout (1 s)');
        const wireTelemetryAfterTimeout = await host.readTelemetry();
        expect(
          wireTelemetryAfterTimeout.servedRecords.some(
            (rec) =>
              rec.exportName === 'itemsShortTimeoutV2' &&
              rec.status === 504 &&
              rec.timedOut === true,
          ),
        ).toBe(true);

        // Client abort before headers propagates through the gateway to response.signal.
        const abortCtrl = new AbortController();
        const heldPromise = postJson(
          fnUrl(host.baseOrigin, 'itemsErrorV2'),
          { mode: 'hold', tag: 'wire-abort-pre', ms: 8_000 },
          { signal: abortCtrl.signal },
        ).catch(() => null);
        await waitForProbe(host.baseOrigin, 'wire-abort-pre', (e) => e.started);
        abortCtrl.abort();
        await heldPromise;
        const abortedPre = await waitForProbe(
          host.baseOrigin,
          'wire-abort-pre',
          (e) => e.aborted,
        );
        expect(abortedPre.finished).toBe(false);

        // Client abort mid-body propagates through the gateway to the child response.
        const midCtrl = new AbortController();
        const midRes = await postJson(
          fnUrl(host.baseOrigin, 'itemsRawHttp'),
          { mode: 'stall-mid-body', tag: 'wire-abort-mid', ms: 8_000 },
          { signal: midCtrl.signal },
        );
        expect(midRes.status).toBe(200);
        const reader = midRes.body!.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        midCtrl.abort();
        await reader.cancel().catch(() => {});
        const abortedMid = await waitForProbe(
          host.baseOrigin,
          'wire-abort-mid',
          (e) => e.aborted,
        );
        expect(abortedMid.finished).toBe(false);

        const wireTelemetry = await host.readTelemetry();
        expect(
          wireTelemetry.servedRecords.some((rec) => rec.exportName === 'neverCalledSentinel'),
        ).toBe(false);
      } finally {
        await host.close();
      }
      expect(isAlive(host.gatewayPid)).toBe(false);
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    90_000,
  );

  test.skipIf(SKIPS_FLUTTER_SUBPROCESS)(
    'runs Flutter structured errors, timeouts, and dispose cancellation suites against live host',
    async () => {
      if (DETECTED_FLUTTER === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startErrorsFunctionsHost();
      try {
        const { exitCode, stdout, stderr } = await runFlutterErrorsMachineTest(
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

        const telemetry = await host.readTelemetry();
        for (const req of telemetry.observedRequests) {
          expect(req.method, req.rawUrl).toBe('POST');
          expect(req.pathname.includes('neverCalledSentinel'), req.rawUrl).toBe(false);
        }
        expect(host.healthMethods.filter((m) => m === 'POST')).toEqual([]);
        expect(
          telemetry.servedRecords.some((rec) => rec.exportName === 'neverCalledSentinel'),
        ).toBe(false);

        // Verify every canonical HTTP status (including 499) was served on the wire.
        const v2Statuses = new Set(
          telemetry.servedRecords
            .filter((rec) => rec.exportName === 'itemsErrorV2' && rec.status !== null)
            .map((rec) => rec.status),
        );
        for (const [, , expectedStatus] of CANONICAL_CODES) {
          expect(v2Statuses.has(expectedStatus), `v2 status ${expectedStatus}`).toBe(true);
        }

        // Verify real gateway 504 timeout and reloading 503 were exercised.
        expect(
          telemetry.servedRecords.some(
            (rec) =>
              rec.exportName === 'itemsShortTimeoutV2' &&
              rec.status === 504 &&
              rec.timedOut === true,
          ),
        ).toBe(true);
        expect(
          telemetry.observedRequests.some(
            (req) =>
              req.pathname.startsWith(`/${ERRORS_UNAVAILABLE_PROJECT_ID}/`) &&
              req.statusCode === 503,
          ),
        ).toBe(true);

        // Verify every tagged timeout/dispose request closed early and aborted in the child.
        const probeRes = await postJson(fnUrl(host.baseOrigin, 'itemsProbeState'), {});
        const probeBody = (await probeRes.json()) as {
          entries: Record<string, ProbeEntry>;
        };
        for (const tag of EXPECTED_ABORTED_TAGS) {
          const entry = probeBody.entries[tag];
          expect(entry, `missing probe ${tag}`).toBeDefined();
          expect(entry!.started, `started ${tag}`).toBe(true);
          expect(entry!.aborted, `aborted ${tag}`).toBe(true);
          expect(entry!.finished, `finished ${tag}`).toBe(false);
          const observed = telemetry.observedRequests.find(
            (req) =>
              !req.pathname.endsWith('/itemsProbeState') &&
              req.rawBody.includes(`"tag":"${tag}"`),
          );
          expect(observed, `observed ${tag}`).toBeDefined();
          expect(observed!.closedBeforeFinish, `closedBeforeFinish ${tag}`).toBe(true);
        }

        // Only the two intentional withTimeout itemsConsumeV2 calls may mint limited-use tokens.
        const limitedUseMints = host.observedBridgeOps.filter(
          (op) => op === 'appCheck.getLimitedUseToken',
        );
        expect(limitedUseMints).toHaveLength(2);
      } finally {
        await host.close();
      }
      expect(isAlive(host.gatewayPid)).toBe(false);
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    180_000,
  );
});
