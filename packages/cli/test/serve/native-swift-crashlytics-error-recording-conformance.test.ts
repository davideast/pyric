/**
 * Live-host conformance suite for `crashlytics-swift` Non-Fatal & Fatal Error Recording:
 * - `crashlytics-swift#fatal-exception-and-previous-execution-crash-flag`
 * - `crashlytics-swift#exception-model-and-stack-frames`
 * - `crashlytics-swift#record-nserror-underlying-causes-and-userinfo`
 */
import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { join } from 'node:path';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import { isLoopbackHostHeader } from '../../src/serve/guard-policy.js';
import {
  IOS_APP_ID,
  openAttachedSwiftSocket,
  PROJECT_ID,
  REPO_ROOT,
  startErrorRecordingLiveHost,
  SWIFT_CLIENT_DIR,
} from './native-swift-crashlytics-error-recording-fixture.ts';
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

const APP_FATAL_PRIMARY = 'swift-err-fatal-primary';
const APP_FATAL_SIBLING = 'swift-err-fatal-sibling';
const APP_FATAL_RACE = 'swift-err-fatal-race';
const APP_FATAL_DEFERRED = 'swift-err-fatal-deferred';
const APP_FATAL_DEFERRED_DELETE = 'swift-err-fatal-deferred-delete';
const APP_EXCEPTION_MODEL = 'swift-err-exception-model';
const APP_NSERROR = 'swift-err-nserror';
const APP_NSERROR_CYCLES = 'swift-err-nserror-cycles';
const APP_NSERROR_ORDER = 'swift-err-nserror-order';

const EXPECTED_MIXED_STACK = [
  '{ItemStore.swift - ItemStore.save():88}',
  '{ItemStore.swift - ItemStore.zero():0}',
  '{ItemStore.swift - ItemStore.maxLine():4294967295}',
  '{ItemStore.swift - ItemStore.negLine():4294967196}',
  '{[0x0 + 0] (null)}',
  '{[0x1040a2b0 + 0] (null)}',
  '{[0x7fff123456789abc + 0] (null)}',
  '{[0xffffffffffffffff + 0] (null)}',
  '{[0x0 + 0] _items_main}',
].join('\n');

const SAMPLE_DSYM_MAP = JSON.stringify({
  symbols: [
    { address: '0x1040a2b0', symbol: 'ItemCodec.encode()', file: 'ItemCodec.swift', line: 51 },
    {
      address: '0x7fff123456789abc',
      symbol: 'DocIndex.commit()',
      file: 'DocIndex.swift',
      line: 204,
    },
  ],
});

const SWIFT_TOOLCHAIN = probeSwiftLiveToolchain();

interface WireReport {
  name: string;
  message: string;
  stack: string | null;
  code: string | null;
  cause: string | null;
  fatal: boolean;
  sdkPlatform: string;
  attributes: Record<string, unknown>;
  customKeys: Record<string, unknown>;
  symbolicatedStack?: {
    symbolicated: boolean;
    resolvedCount: number;
    formattedStack: string;
  };
}

interface WireState {
  didCrashOnPreviousExecution: boolean;
  reports: WireReport[];
  unsentReports: WireReport[];
}

function recordErrorOpsFor(
  opsByAppId: ReadonlyMap<string, Array<Record<string, unknown>>>,
  appId: string,
): Array<Record<string, unknown>> {
  const ops = opsByAppId.get(appId) ?? [];
  return ops.filter((op) => op.method === 'crashlytics.recordError');
}

function assertOkState(res: { ok: boolean; value?: unknown }): WireState {
  expect(res.ok).toBe(true);
  if (!res.ok) {
    throw new Error('Expected crashlytics.getState to succeed');
  }
  return res.value as WireState;
}

describe('native Swift Crashlytics error-recording live-host conformance', () => {
  test('persists cleared deferred-fatal crash flags, symbolicates 64-bit Swift frames, and validates iOS error attributes over WebSocket', async () => {
    const host = await startErrorRecordingLiveHost();
    const backend = host.backend;
    let client: Awaited<ReturnType<typeof openAttachedSwiftSocket>> | undefined;
    try {
      client = await openAttachedSwiftSocket(host.bridgeUrl);

      const attrs = JSON.parse(
        JSON.stringify({
          scope: 'items/item-1',
          nanVal: 'nan',
          posInf: 'inf',
          negInf: '-inf',
          u64Max: '18446744073709551615',
          floatExact: 0.1,
          largePos: 1e20,
          largeNeg: -1e20,
          cleared: null,
          ['__proto__']: 'proto-v',
          constructor: 'ctor-v',
          toString: 'str-v',
        }),
      ) as Record<string, unknown>;

      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId: 'items-app',
            name: 'ItemException',
            message: 'write failed',
            stack: EXPECTED_MIXED_STACK,
            fatal: false,
            sdkPlatform: 'ios',
            attributes: attrs,
          })
        ).ok,
      ).toBe(true);
      expect(
        assertOkState(await client.sendOp({ method: 'crashlytics.getState', appId: 'items-app' }))
          .didCrashOnPreviousExecution,
      ).toBe(false);

      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId: 'items-app',
            name: 'FatalItemException',
            message: 'fatal crash',
            fatal: true,
            sdkPlatform: 'ios',
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId: 'items-app',
            name: 'ExceptionModel',
            message: '',
            fatal: false,
            sdkPlatform: 'ios',
          })
        ).ok,
      ).toBe(true);

      const symState = assertOkState(
        await client.sendOp({
          method: 'crashlytics.getState',
          appId: 'items-app',
          dsymMap: SAMPLE_DSYM_MAP,
        }),
      );
      expect(symState.didCrashOnPreviousExecution).toBe(true);
      expect(symState.reports).toHaveLength(3);
      const first = symState.reports[0]!;
      expect(first.sdkPlatform).toBe('ios');
      expect(first.symbolicatedStack?.symbolicated).toBe(true);
      expect(first.symbolicatedStack?.resolvedCount).toBe(2);
      expect(first.symbolicatedStack?.formattedStack).toContain(
        'at ItemCodec.encode() (ItemCodec.swift:51)',
      );
      expect(first.symbolicatedStack?.formattedStack).toContain(
        'at DocIndex.commit() (DocIndex.swift:204)',
      );
      expect(first.symbolicatedStack?.formattedStack).toContain(
        '{ItemStore.swift - ItemStore.negLine():4294967196}',
      );
      expect(Object.getPrototypeOf(first.attributes)).toBe(Object.prototype);
      expect(Object.hasOwn(first.attributes, '__proto__')).toBe(true);
      expect(first.attributes['__proto__']).toBe('proto-v');
      expect(Object.getOwnPropertyDescriptor(first.attributes, 'constructor')?.value).toBe('ctor-v');
      expect(Object.getOwnPropertyDescriptor(first.attributes, 'toString')?.value).toBe('str-v');
      expect(first.attributes.cleared).toBeNull();
      expect(first.attributes.largePos).toBe(1e20);
      expect(first.attributes.largeNeg).toBe(-1e20);

      const bare = symState.reports[2]!;
      expect(bare.stack).toBeNull();
      expect(bare.code).toBeNull();
      expect(bare.cause).toBeNull();
      expect(bare.attributes).toEqual({});

      // Deferred fatal -> deleteUnsentReports -> crashlytics.clear(scope: 'reports') must persist.
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.setCollectionEnabled',
            appId: 'docs-app',
            enabled: false,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId: 'docs-app',
            name: 'DeferredFatal',
            message: 'queued fatal',
            fatal: true,
            deferred: true,
            sdkPlatform: 'ios',
          })
        ).ok,
      ).toBe(true);
      expect(
        (await client.sendOp({ method: 'crashlytics.deleteUnsentReports', appId: 'docs-app' })).ok,
      ).toBe(true);
      const beforeClear = assertOkState(
        await client.sendOp({ method: 'crashlytics.getState', appId: 'docs-app' }),
      );
      expect(beforeClear.reports).toHaveLength(0);
      expect(beforeClear.unsentReports).toHaveLength(0);
      expect(beforeClear.didCrashOnPreviousExecution).toBe(true);

      const clearRes = await host.runMethod('crashlytics.clear', {
        appId: 'docs-app',
        scope: 'reports',
      });
      expect(clearRes.ok, clearRes.summary).toBe(true);
      expect((clearRes.data as { appIds: string[] }).appIds).toEqual(['docs-app']);

      // Inbound validation rejects non-boolean fatal and nested attribute objects.
      const badFatal = await client.sendOp({
        method: 'crashlytics.recordError',
        appId: 'items-app',
        message: 'bad-fatal',
        fatal: 'true',
      });
      expect(badFatal.ok).toBe(false);
      expect(badFatal.error?.code).toBe('invalid-argument');

      const badAttr = await client.sendOp({
        method: 'crashlytics.recordError',
        appId: 'items-app',
        message: 'bad-attr',
        attributes: { nested: { key: 'value' } },
      });
      expect(badAttr.ok).toBe(false);
      expect(badAttr.error?.code).toBe('invalid-argument');

      const closePromise = once(client.ws, 'close') as Promise<[number, Buffer]>;
      client.ws.send(
        '{"type":"worker-op","id":"bad-nan","op":{"method":"crashlytics.recordError","message":"x","attributes":{"n":NaN}}}',
      );
      const [closeCode] = await closePromise;
      expect(closeCode).toBe(1002);
    } finally {
      await client?.close();
      await host.close();
    }

    // Restart HostedRuntime over the same persistence backend to prove the cleared flag stayed false.
    const restarted = await startErrorRecordingLiveHost({ backend });
    let restartedClient: Awaited<ReturnType<typeof openAttachedSwiftSocket>> | undefined;
    try {
      restartedClient = await openAttachedSwiftSocket(restarted.bridgeUrl);
      const itemsState = assertOkState(
        await restartedClient.sendOp({ method: 'crashlytics.getState', appId: 'items-app' }),
      );
      const docsState = assertOkState(
        await restartedClient.sendOp({ method: 'crashlytics.getState', appId: 'docs-app' }),
      );
      expect(itemsState.didCrashOnPreviousExecution).toBe(true);
      expect(docsState.didCrashOnPreviousExecution).toBe(false);
    } finally {
      await restartedClient?.close();
      await restarted.close();
    }
  });

  test.skipIf(SWIFT_TOOLCHAIN.skip)(
    'runs CrashlyticsErrorRecordingLiveHostTests against live HostedRuntime and verifies wire frames, symbolication, and persistence',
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

      const host = await startErrorRecordingLiveHost();
      const backend = host.backend;
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `swift-crashlytics-err-verify-${Date.now()}`,
      );
      let inspector: Awaited<ReturnType<typeof openAttachedSwiftSocket>> | undefined;
      try {
        const childEnv: Record<string, string> = {
          ...baseEnv,
          PYRIC_LIVE_CRASHLYTICS_ERROR_RECORDING_URL: host.bridgeUrl,
          PYRIC_REQUIRE_CRASHLYTICS_ERROR_RECORDING_LIVE: '1',
          PYRIC_LIVE_PROJECT_ID: PROJECT_ID,
          PYRIC_LIVE_IOS_APP_ID: IOS_APP_ID,
        };
        delete childEnv.PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL;
        delete childEnv.PYRIC_REQUIRE_CRASHLYTICS_LIVE;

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
            'CrashlyticsErrorRecordingLiveHostTests',
          ],
          cwd: REPO_ROOT,
          env: childEnv,
          timeoutMs: SWIFT_TEST_TIMEOUT_MS,
        });
        const combined = `${testResult.stdout}\n${testResult.stderr}`;
        const testDetails = formatSubprocessFailure('test', 1, testResult);
        expect(testResult.timedOut, testDetails).toBe(false);
        expect(testResult.exitCode, testDetails).toBe(0);
        expect(combined, testDetails).not.toContain('with 0 tests');
        for (const marker of [
          'PYRIC_SWIFT_CRASHLYTICS_FATAL_LIFECYCLE_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_FATAL_RACE_AND_DEFERRED_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_EXCEPTION_MODEL_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_NSERROR_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_NSERROR_ORDER_VERIFIED=1',
        ]) {
          expect(combined, testDetails).toContain(marker);
        }

        expect(host.traffic.protocolErrorCloses).toEqual([]);
        expect(host.traffic.failedCrashlyticsOps).toEqual([]);
        expect(host.traffic.heldGetStateCount).toBe(2);
        expect(host.traffic.observedHostHeaders.length).toBeGreaterThan(0);
        for (const hostHeader of host.traffic.observedHostHeaders) {
          expect(isLoopbackHostHeader(hostHeader)).toBe(true);
        }

        // Every inbound Swift recordError op explicitly stamps sdkPlatform == 'ios'.
        let totalRecordOps = 0;
        for (const ops of host.traffic.opsByAppId.values()) {
          for (const op of ops) {
            if (op.method === 'crashlytics.recordError') {
              totalRecordOps += 1;
              expect(op.sdkPlatform).toBe('ios');
            }
          }
        }
        expect(totalRecordOps).toBeGreaterThanOrEqual(25);

        // Fatal lifecycle & disposed-instance isolation.
        const primaryFatalOps = recordErrorOpsFor(host.traffic.opsByAppId, APP_FATAL_PRIMARY);
        expect(primaryFatalOps.map((op) => op.fatal)).toEqual([
          false,
          false,
          true,
          true,
          false,
          false,
        ]);
        expect(recordErrorOpsFor(host.traffic.opsByAppId, APP_FATAL_SIBLING)).toEqual([]);

        // Held getState and deferred fatal ordering.
        expect(host.traffic.methodsByAppId.get(APP_FATAL_RACE)).toEqual([
          'crashlytics.getState',
          'crashlytics.recordError',
          'crashlytics.flush',
          'crashlytics.getState',
        ]);
        const deferredOps = recordErrorOpsFor(host.traffic.opsByAppId, APP_FATAL_DEFERRED);
        expect(deferredOps.map((op) => [op.fatal, op.deferred])).toEqual([
          [false, true],
          [true, true],
        ]);
        const deferredDeleteOps = recordErrorOpsFor(
          host.traffic.opsByAppId,
          APP_FATAL_DEFERRED_DELETE,
        );
        expect(deferredDeleteOps.map((op) => [op.fatal, op.deferred])).toEqual([[true, true]]);

        // ExceptionModel & StackFrame wire shapes.
        const modelOps = recordErrorOpsFor(host.traffic.opsByAppId, APP_EXCEPTION_MODEL);
        expect(modelOps).toHaveLength(3);
        expect(modelOps[0]?.fatal).toBe(false);
        expect(modelOps[0]?.stack).toBe(EXPECTED_MIXED_STACK);
        expect(Object.hasOwn(modelOps[0]!, 'deferred')).toBe(false);
        expect(modelOps[1]?.name).toBe('ExceptionModel');
        expect(modelOps[1]?.message).toBe('');
        expect(modelOps[1]?.fatal).toBe(false);
        for (const omitted of ['stack', 'code', 'cause', 'attributes', 'deferred']) {
          expect(Object.hasOwn(modelOps[1]!, omitted)).toBe(false);
        }
        expect(modelOps[2]?.fatal).toBe(true);

        // NSError wire shapes: omitted keys, normalized scalars, and prototype-named own keys.
        const nsErrorOps = recordErrorOpsFor(host.traffic.opsByAppId, APP_NSERROR);
        expect(nsErrorOps).toHaveLength(9);
        const richAttrs = nsErrorOps[0]?.attributes as Record<string, unknown>;
        expect(Object.hasOwn(richAttrs, 'NSUnderlyingError')).toBe(false);
        expect(Object.hasOwn(richAttrs, 'NSMultipleUnderlyingErrorsKey')).toBe(false);
        expect(richAttrs.scope).toBe('items/item-1');
        expect(richAttrs.errU64Max).toBe('18446744073709551615');
        expect(richAttrs.u64Max).toBe('18446744073709551615');
        expect(richAttrs.u64Boundary).toBe('9223372036854775808');
        expect(richAttrs.uintMax).toBe('18446744073709551615');
        expect(richAttrs.nsU64Max).toBe('18446744073709551615');
        expect(richAttrs.errFloat).toBe(0.1);
        expect(richAttrs.callFloat).toBe(0.1);
        expect(richAttrs.int8Val).toBe(42);
        expect(richAttrs.nsInt8Val).toBe(42);
        expect(richAttrs.nsZero).toBe(0);
        expect(richAttrs.nsOne).toBe(1);
        expect(richAttrs.nsTrue).toBe(true);
        expect(richAttrs.nsFalse).toBe(false);
        expect(richAttrs.dblNan).toBe('nan');
        expect(richAttrs.dblInf).toBe('inf');
        expect(richAttrs.dblNegInf).toBe('-inf');
        expect(richAttrs.fltNan).toBe('nan');
        expect(richAttrs.decNan).toBe('nan');
        expect(richAttrs.decVal).toBe(1.25);
        expect(richAttrs.clearedByNull).toBeNull();
        expect(richAttrs.boxedNil).toBeNull();
        expect(Object.getPrototypeOf(richAttrs)).toBe(Object.prototype);
        expect(Object.hasOwn(richAttrs, '__proto__')).toBe(true);
        expect(richAttrs['__proto__']).toBe('proto-v');
        expect(Object.getOwnPropertyDescriptor(richAttrs, 'constructor')?.value).toBe('ctor-v');
        expect(Object.getOwnPropertyDescriptor(richAttrs, 'toString')?.value).toBe('str-v');
        // Bare NSError (nil userInfo) and empty call-site userInfo omit cause and attributes.
        for (const bareIdx of [1, 2]) {
          expect(Object.hasOwn(nsErrorOps[bareIdx]!, 'cause')).toBe(false);
          expect(Object.hasOwn(nsErrorOps[bareIdx]!, 'attributes')).toBe(false);
        }

        const cycleOps = recordErrorOpsFor(host.traffic.opsByAppId, APP_NSERROR_CYCLES);
        expect(cycleOps).toHaveLength(8);
        const circularCount = cycleOps.filter(
          (op) => typeof op.cause === 'string' && op.cause.includes('[CIRCULAR REFERENCE: '),
        ).length;
        expect(circularCount).toBe(5);

        // FIFO order and verified RS256 App Check tokens under a suspending AppCheckProvider.
        expect(host.traffic.methodsByAppId.get(APP_NSERROR_ORDER)).toEqual([
          'crashlytics.setCustomKeys',
          'crashlytics.log',
          'crashlytics.recordError',
          'crashlytics.recordError',
          'crashlytics.flush',
          'crashlytics.getState',
        ]);
        const adminAppCheck = getAppCheck(adminApp);
        const orderOps = host.traffic.opsByAppId.get(APP_NSERROR_ORDER) ?? [];
        for (const op of orderOps) {
          const token = op.appCheckToken;
          expect(typeof token).toBe('string');
          const verified = await adminAppCheck.verifyToken(String(token));
          expect(verified.appId).toBe(IOS_APP_ID);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
        }

        // Verify real Swift-recorded raw addresses symbolicate and fatalOnly inspect filters cleanly.
        inspector = await openAttachedSwiftSocket(host.bridgeUrl);
        const symState = assertOkState(
          await inspector.sendOp({
            method: 'crashlytics.getState',
            appId: APP_EXCEPTION_MODEL,
            dsymMap: SAMPLE_DSYM_MAP,
          }),
        );
        expect(symState.reports[0]?.symbolicatedStack?.resolvedCount).toBe(2);
        expect(symState.reports[0]?.symbolicatedStack?.formattedStack).toContain(
          'at ItemCodec.encode() (ItemCodec.swift:51)',
        );
        expect(symState.reports[0]?.symbolicatedStack?.formattedStack).toContain(
          'at DocIndex.commit() (DocIndex.swift:204)',
        );

        const inspectRes = await host.runMethod('crashlytics.inspect', {
          appId: APP_EXCEPTION_MODEL,
          fatalOnly: true,
          platform: 'ios',
        });
        expect(inspectRes.ok, inspectRes.summary).toBe(true);
        const inspectData = inspectRes.data as {
          didCrashOnPreviousExecution: boolean;
          reports: Array<{ name: string; fatal: boolean }>;
        };
        expect(inspectData.didCrashOnPreviousExecution).toBe(true);
        expect(inspectData.reports.map((r) => r.name)).toEqual(['FatalFrameException']);
      } finally {
        await inspector?.close();
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }

      // Restart HostedRuntime on the same backend to verify Swift-driven crash-flag persistence.
      const restarted = await startErrorRecordingLiveHost({ backend });
      let restartedClient: Awaited<ReturnType<typeof openAttachedSwiftSocket>> | undefined;
      try {
        restartedClient = await openAttachedSwiftSocket(restarted.bridgeUrl);
        const raceState = assertOkState(
          await restartedClient.sendOp({ method: 'crashlytics.getState', appId: APP_FATAL_RACE }),
        );
        const clearedState = assertOkState(
          await restartedClient.sendOp({
            method: 'crashlytics.getState',
            appId: APP_FATAL_DEFERRED_DELETE,
          }),
        );
        expect(raceState.didCrashOnPreviousExecution).toBe(true);
        expect(clearedState.didCrashOnPreviousExecution).toBe(false);
      } finally {
        await restartedClient?.close();
        await restarted.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
