/**
 * Live-host conformance harness for the Kotlin client SDK's
 * `functions-kotlin` Instance Scoping, Emulator & URL Routing slice.
 *
 * Boots isolated `HostedRuntime`, WebSocket bridge, and real
 * `createFunctionsHttpGateway` + `hostingRewrites` +
 * `createFunctionsGuardPolicy` + `spawnFunctionsChild` instances running
 * `firebase-functions` (including a separate loopback Hosting listener, optional
 * IPv6 loopback listener, and a second isolated host/project), exercises the
 * wire contract directly, and runs the Kotlin live-host suites via Gradle.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { functionsChildrenOf, killFunctionsChildren } from '../functions-http/children.js';
import { startRoutingFunctionsHost } from './native-flutter-functions-routing-fixture.js';
import {
  assertExactJUnitXml,
  detectJavaMajor,
  isCompatibleGradleJdk,
  shouldSkipKotlinSerializationGradleRun,
} from './native-kotlin-functions-serialization-fixture.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const KT_CLIENT_DIR = join(REPO_ROOT, 'packages/kt-client');

const KOTLIN_ROUTING_PROJECT_ID = 'demo-kotlin-functions-rt';
const KOTLIN_ROUTING_SECONDARY_PROJECT_ID = 'demo-kotlin-functions-rt-b';

const INSTANCE_AND_EMULATOR_SUITE = 'dev.pyric.e2e.FunctionsLiveHostInstanceAndEmulatorTest';
const CLOUD_RUN_SUITE = 'dev.pyric.e2e.FunctionsLiveHostCloudRunTest';

const DETECTED_JAVA_MAJOR = detectJavaMajor();
const HAS_COMPATIBLE_JDK = isCompatibleGradleJdk(DETECTED_JAVA_MAJOR);
const SKIPS_GRADLE_RUN = shouldSkipKotlinSerializationGradleRun(
  process.env,
  DETECTED_JAVA_MAJOR,
);

interface EchoResult {
  readonly result: {
    readonly hostLabel: string;
    readonly exportName: string;
    readonly region: string;
    readonly rawRequest: {
      readonly url: string | null;
      readonly xForwardedHost: string | null;
      readonly xOriginalUrl: string | null;
    } | null;
  };
}

interface KotlinRoutingEnvInput {
  readonly primaryUrl: string;
  readonly primaryBridgeUrl: string;
  readonly hostingUrl: string;
  readonly ipv6Url: string | null;
  readonly ipv6BridgeUrl: string | null;
  readonly secondaryUrl: string;
  readonly secondaryBridgeUrl: string;
}

function buildKotlinRoutingEnv(input: KotlinRoutingEnvInput): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      childEnv[key] = value;
    }
  }
  delete childEnv.PYRIC_FUNCTIONS_BASE_URL;
  delete childEnv.PYRIC_LIVE_BRIDGE_URL;
  delete childEnv.PYRIC_BRIDGE_URL;
  delete childEnv.PYRIC_LIVE_PROJECT_ID;
  delete childEnv.PYRIC_REQUIRE_FUNCTIONS_LIVE;
  delete childEnv.PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL;
  delete childEnv.PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE;
  delete childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_URL;
  delete childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_BRIDGE_URL;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_URL = input.primaryUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_BRIDGE_URL = input.primaryBridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_HOSTING_URL = input.hostingUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_URL = input.secondaryUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_BRIDGE_URL = input.secondaryBridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_PROJECT_ID = KOTLIN_ROUTING_PROJECT_ID;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_PROJECT_ID = KOTLIN_ROUTING_SECONDARY_PROJECT_ID;
  childEnv.PYRIC_REQUIRE_FUNCTIONS_ROUTING_LIVE = '1';
  if (input.ipv6Url !== null) {
    childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_URL = input.ipv6Url;
  }
  if (input.ipv6BridgeUrl !== null) {
    childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_BRIDGE_URL = input.ipv6BridgeUrl;
  }
  return childEnv;
}

async function runKotlinRoutingGradleTests(
  envInput: KotlinRoutingEnvInput,
  testClasses: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const gradlew = resolve(KT_CLIENT_DIR, 'gradlew');
  const args = [gradlew, '-p', KT_CLIENT_DIR, ':cleanTest', ':test'];
  for (const testClass of testClasses) {
    args.push('--tests', testClass);
  }
  args.push('--stacktrace', '--no-daemon');

  const proc = Bun.spawn(args, {
    cwd: REPO_ROOT,
    env: buildKotlinRoutingEnv(envInput),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const killTimer = setTimeout(() => proc.kill(), 180_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killTimer);
    proc.kill();
  }
}

async function postJson(
  url: string,
  data: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers[key] = value;
    }
  }
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ data }),
  });
}

afterAll(() => {
  killFunctionsChildren(process.pid);
});

describe('native Kotlin Cloud Functions instance scoping, emulator, and routing live-host conformance', () => {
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
    'serves Cloud Run ?__pyric_run_service=1 slugs, Hosting rewrites, guard policy, IPv6, and secondary host isolation',
    async () => {
      const primary = await startRoutingFunctionsHost({
        projectId: KOTLIN_ROUTING_PROJECT_ID,
        hostLabel: 'primary',
        enableHostingListener: true,
        enableIpv6: true,
      });
      const secondary = await startRoutingFunctionsHost({
        projectId: KOTLIN_ROUTING_SECONDARY_PROJECT_ID,
        hostLabel: 'secondary',
        extraProjectIds: [KOTLIN_ROUTING_PROJECT_ID],
      });
      try {
        expect(primary.hostingOrigin).not.toBeNull();
        const hostingOrigin = primary.hostingOrigin!;

        const slugCases: ReadonlyArray<readonly [string, string, string]> = [
          ['us-central1', 'itemsechov2', 'itemsEchoV2'],
          ['us-central1', 'items-underscore-v2', 'items_underscore_v2'],
          ['us-central1', 'items-echo', 'items-echo'],
          ['europe-west1', 'regionalitemsv2', 'regionalItemsV2'],
          ['asia-northeast1', 'multiregionitemsv2', 'multiRegionItemsV2'],
        ];
        for (const [region, slug, expectedExport] of slugCases) {
          const res = await postJson(
            `${primary.baseOrigin}/${KOTLIN_ROUTING_PROJECT_ID}/${region}/${slug}?__pyric_run_service=1`,
            { id: 'items/item-1' },
          );
          expect(res.status, `${region}/${slug}`).toBe(200);
          const body = (await res.json()) as EchoResult;
          expect(body.result.hostLabel).toBe('primary');
          expect(body.result.exportName).toBe(expectedExport);
          expect(body.result.rawRequest?.url).toBe('/');
          expect(body.result.rawRequest?.xOriginalUrl).toBeNull();
        }

        for (const badPath of [
          `/${KOTLIN_ROUTING_PROJECT_ID}/-/itemsechov2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/regionalitemsv2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/europe-west1/itemsechov2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsrawhttp?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_SECONDARY_PROJECT_ID}/us-central1/itemsEchoV2`,
        ]) {
          const res = await postJson(`${primary.baseOrigin}${badPath}`, null);
          expect(res.status, badPath).toBe(404);
        }

        for (let i = 0; i < 2; i += 1) {
          const res = await postJson(
            `${primary.baseOrigin}/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/echoitem?__pyric_run_service=1`,
            { seq: i },
          );
          expect(res.status).toBe(200);
          const body = (await res.json()) as EchoResult;
          expect(body.result.exportName).toBe('echoItem');
        }
        const runWarnings = primary.warnings.filter((msg) =>
          msg.includes(
            "run.app service 'echoitem' matches multiple onCall exports (echoItem, EchoItem)",
          ),
        );
        expect(runWarnings).toHaveLength(1);

        const rewriteCases: ReadonlyArray<readonly [string, string, string]> = [
          [primary.baseOrigin, '/itemsEchoAlias', 'itemsEchoV2'],
          [hostingOrigin, '/api/itemsEcho', 'itemsEchoV2'],
          [hostingOrigin, '/api/euItems', 'regionalItemsV2'],
          [hostingOrigin, '/api/multiAsia', 'multiRegionItemsV2'],
          [hostingOrigin, '/rx/items', 'itemsEchoV2'],
        ];
        for (const [origin, path, expectedExport] of rewriteCases) {
          const res = await postJson(`${origin}${path}`, { doc: 'docs/doc-1' });
          expect(res.status, `${origin}${path}`).toBe(200);
          const body = (await res.json()) as EchoResult;
          expect(body.result.exportName).toBe(expectedExport);
          expect(body.result.rawRequest?.url).toBe(path);
          expect(body.result.rawRequest?.xOriginalUrl).toBe(path);
          expect(body.result.rawRequest?.xForwardedHost).toBe(new URL(origin).host);
        }

        const foreignHost = await postJson(
          `${primary.baseOrigin}/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsEchoV2`,
          null,
          { host: 'attacker.example.com' },
        );
        expect([401, 403]).toContain(foreignHost.status);

        if (primary.ipv6Origin !== null) {
          const ipv6Port = new URL(primary.ipv6Origin).port;
          const v6Res = await postJson(
            `${primary.ipv6Origin}/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsEchoV2`,
            { via: 'ipv6' },
          );
          expect(v6Res.status).toBe(200);
          const v6Expanded = await postJson(
            `${primary.ipv6Origin}/api/itemsEcho`,
            { via: 'ipv6-expanded' },
            { host: `[0:0:0:0:0:0:0:1]:${ipv6Port}` },
          );
          expect(v6Expanded.status).toBe(200);
        }

        for (const proj of [KOTLIN_ROUTING_SECONDARY_PROJECT_ID, KOTLIN_ROUTING_PROJECT_ID]) {
          const res = await postJson(
            `${secondary.baseOrigin}/${proj}/us-central1/itemsEchoV2`,
            { proj },
          );
          expect(res.status, proj).toBe(200);
          const body = (await res.json()) as EchoResult;
          expect(body.result.hostLabel).toBe('secondary');
        }

        expect(
          primary.servedRecords.some((rec) => rec.exportName === 'neverCalledSentinel'),
        ).toBe(false);
        expect(
          primary.servedRecords.some((rec) => rec.exportName === 'itemsRawHttp'),
        ).toBe(false);
      } finally {
        await Promise.all([primary.close(), secondary.close()]);
      }
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    90_000,
  );

  test.skipIf(SKIPS_GRADLE_RUN)(
    'runs Kotlin instance scoping, emulator, and Cloud Run routing suites against live hosts',
    async () => {
      if (!HAS_COMPATIBLE_JDK) {
        throw new Error(
          `PYRIC_REQUIRE_KOTLIN_LIVE=1 requires JDK 17..24 on PATH or JAVA_HOME (detected: ${String(DETECTED_JAVA_MAJOR)})`,
        );
      }

      const primary = await startRoutingFunctionsHost({
        projectId: KOTLIN_ROUTING_PROJECT_ID,
        hostLabel: 'primary',
        enableHostingListener: true,
        enableIpv6: true,
      });
      const secondary = await startRoutingFunctionsHost({
        projectId: KOTLIN_ROUTING_SECONDARY_PROJECT_ID,
        hostLabel: 'secondary',
        extraProjectIds: [KOTLIN_ROUTING_PROJECT_ID],
      });
      try {
        expect(primary.hostingOrigin).not.toBeNull();
        const { exitCode, stdout, stderr } = await runKotlinRoutingGradleTests(
          {
            primaryUrl: primary.baseOrigin,
            primaryBridgeUrl: primary.bridgeUrl,
            hostingUrl: primary.hostingOrigin!,
            ipv6Url: primary.ipv6Origin,
            ipv6BridgeUrl: primary.ipv6BridgeUrl,
            secondaryUrl: secondary.baseOrigin,
            secondaryBridgeUrl: secondary.bridgeUrl,
          },
          [INSTANCE_AND_EMULATOR_SUITE, CLOUD_RUN_SUITE],
        );
        const combined = `${stdout}\n${stderr}`;
        expect(exitCode, combined).toBe(0);

        assertExactJUnitXml(INSTANCE_AND_EMULATOR_SUITE, 3, [
          'PYRIC_KT_FUNCTIONS_INSTANCE_SCOPING_VERIFIED=1',
          'PYRIC_KT_FUNCTIONS_APP_ISOLATION_VERIFIED=1',
          'PYRIC_KT_FUNCTIONS_EMULATOR_VERIFIED=1',
        ]);
        assertExactJUnitXml(CLOUD_RUN_SUITE, 2, [
          'PYRIC_KT_FUNCTIONS_CLOUD_RUN_VERIFIED=1',
          'PYRIC_KT_FUNCTIONS_CLOUD_RUN_GUARD_VERIFIED=1',
        ]);

        const allRequests = [...primary.observedRequests, ...secondary.observedRequests];
        expect(allRequests.length).toBeGreaterThan(0);
        for (const req of allRequests) {
          expect(req.method, req.rawUrl).toBe('POST');
          expect(req.pathname.includes('/-/'), req.rawUrl).toBe(false);
          expect(req.pathname.includes('neverCalledSentinel'), req.rawUrl).toBe(false);
          expect(req.pathname.includes('nevercalledsentinel'), req.rawUrl).toBe(false);
        }
        expect(primary.healthMethods.filter((m) => m === 'POST')).toEqual([]);
        expect(secondary.healthMethods.filter((m) => m === 'POST')).toEqual([]);
        expect(
          primary.servedRecords.some((rec) => rec.exportName === 'neverCalledSentinel'),
        ).toBe(false);
        expect(
          secondary.servedRecords.some((rec) => rec.exportName === 'neverCalledSentinel'),
        ).toBe(false);
        expect(
          primary.servedRecords.some((rec) => rec.exportName === 'itemsRawHttp'),
        ).toBe(false);

        const primaryRawUrls = new Set(primary.observedRequests.map((req) => req.rawUrl));
        for (const expectedRunUrl of [
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsechov2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/items-underscore-v2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/items-echo?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/echoitem?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsstreamv2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsenforcedv2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsconsumev2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/europe-west1/regionalitemsv2?__pyric_run_service=1`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/asia-northeast1/multiregionitemsv2?__pyric_run_service=1`,
        ]) {
          expect(primaryRawUrls.has(expectedRunUrl), expectedRunUrl).toBe(true);
        }

        const hostingPaths = new Set(
          primary.observedRequests
            .filter((req) => req.listener === 'hosting')
            .map((req) => req.pathname),
        );
        for (const expectedPath of [
          '/api/itemsEcho',
          '/api/euItems',
          '/api/multiAsia',
          '/api/itemsStream',
          '/rx/items',
        ]) {
          expect(hostingPaths.has(expectedPath), expectedPath).toBe(true);
        }

        if (primary.ipv6Origin !== null) {
          const ipv6Port = new URL(primary.ipv6Origin).port;
          const ipv6Requests = primary.observedRequests.filter(
            (req) => req.listener === 'ipv6',
          );
          // 1 bridge-derived + 2 customDomain + 6 useEmulator/useFunctionsEmulator + 1 run.app.
          expect(ipv6Requests.length).toBe(10);
          expect(
            ipv6Requests.some((req) => req.hostHeader === `[::1]:${ipv6Port}`),
          ).toBe(true);
        }

        const secondaryRawUrls = new Set(secondary.observedRequests.map((req) => req.rawUrl));
        for (const expectedSecUrl of [
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsEchoV2`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsStreamV2`,
          `/${KOTLIN_ROUTING_SECONDARY_PROJECT_ID}/us-central1/itemsEchoV2`,
          `/${KOTLIN_ROUTING_PROJECT_ID}/us-central1/itemsechov2?__pyric_run_service=1`,
        ]) {
          expect(secondaryRawUrls.has(expectedSecUrl), expectedSecUrl).toBe(true);
        }

        const findByTag = (tag: string) =>
          primary.observedRequests.find((req) => req.rawBody.includes(`"tag":"${tag}"`));
        expect(findByTag('default-authed')?.hasAuthBearer).toBe(true);
        expect(findByTag('default-authed')?.hasAppCheck).toBe(true);
        expect(findByTag('secondary-no-bleed')?.hasAuthBearer).toBe(false);
        expect(findByTag('secondary-no-bleed')?.hasAppCheck).toBe(false);
        expect(findByTag('tertiary-appcheck-only')?.hasAuthBearer).toBe(false);
        expect(findByTag('tertiary-appcheck-only')?.hasAppCheck).toBe(true);
        expect(findByTag('secondary-own-auth')?.hasAuthBearer).toBe(true);
        expect(findByTag('secondary-own-auth')?.hasAppCheck).toBe(false);
        expect(findByTag('rotated-default-no-bleed')?.hasAuthBearer).toBe(false);
        expect(findByTag('rotated-default-no-bleed')?.hasAppCheck).toBe(false);
        expect(findByTag('legacy-over-loopback-cd')?.listener).toBe('primary');

        // Only the 3 intentional itemsConsumeV2 calls may mint limited-use App Check tokens.
        const limitedUseMints = primary.observedBridgeOps.filter(
          (op) => op === 'appCheck.getLimitedUseToken',
        );
        expect(limitedUseMints).toHaveLength(3);

        expect(
          primary.warnings.filter((msg) =>
            msg.includes("run.app service 'echoitem' matches multiple onCall exports"),
          ),
        ).toHaveLength(1);
      } finally {
        await Promise.all([primary.close(), secondary.close()]);
      }
      expect(functionsChildrenOf(process.pid)).toEqual([]);
    },
    180_000,
  );
});
